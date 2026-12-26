import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NextRequest } from 'next/server';
import type { ReviewItem } from '@/lib/rate-domain-core';
import {
  isReviewModerationNotConfiguredResponse,
  parseAdminReviewsMutationResponse,
  parseAdminReviewsQueueResponse,
} from '@/components/admin/ReviewModerationConsole';
import {
  handleAdminReviewsGet,
  handleAdminReviewsPatch,
} from '../admin-reviews-handler';
import {
  autoModerateCommunityReview,
  communityModerationPostgrestFailureStatus,
  isSchemaUnavailableModerationEnvelopeFailure,
  validateCommunityModerationPostgrestEnvelope,
} from '../community-review-moderation';
import { buildRateOpenApiSpec } from '../openapi';
import type { PlacePhotosAdminClient } from '../place-photos';

const REVIEW_ID = '11111111-1111-4111-8111-111111111111';
const MASTER_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');
const reviewConsolePath = join(
  webSrcDir,
  'components/admin/ReviewModerationConsole.tsx'
);

function makeCleanReview(overrides?: Partial<ReviewItem>): ReviewItem {
  return {
    id: REVIEW_ID,
    author_name: 'Minh Quan',
    rating_star: 5,
    rating_exact: 4.8,
    comment:
      'Dung duoc 3 tuan, pin ben, man hinh sang dep, loa nghe ro va khong bi nong may khi xem video.',
    variation: '256GB Black',
    created_at: '2026-12-26T00:00:00.000Z',
    is_verified_buyer: false,
    reviewer_type: 'user',
    upvotes: 0,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 0,
    criteria_ratings: { battery: 5, screen: 4.5 },
    verdict: 'unanalyzed',
    flag_category: 'authentic',
    include_in_rating: false,
    reason: null,
    signals: null,
    fake_probability: 0,
    ...overrides,
  };
}

function makeRawEnvelopeAdminClient(options: {
  reviewsResponse?: () => Promise<unknown>;
  rpcResponse?: () => Promise<unknown>;
  reviewFlagsResponse?: () => Promise<unknown>;
  storedReviewResponse?: () => Promise<unknown>;
  reviewPointsResponse?: () => Promise<unknown>;
  masterProductsResponse?: () => Promise<unknown>;
  rejectionsResponse?: (attempt: number) => Promise<unknown>;
  deletedSubmissionsResponse?: () => Promise<unknown>;
  onRpc?: () => void;
}): PlacePhotosAdminClient {
  let rejectionCalls = 0;
  const rateSchema = {
    from(table: string) {
      if (table === 'reviews') {
        const makeResult = () =>
          options.reviewsResponse
            ? options.reviewsResponse()
            : Promise.resolve({ data: [], error: null, status: 200 });
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          order: () => chain,
          limit: () => chain,
          maybeSingle: () =>
            options.storedReviewResponse
              ? options.storedReviewResponse()
              : Promise.resolve({
                  data: {
                    author_name: 'Minh Quan',
                    rating_star: 5,
                    rating_exact: 4.8,
                    comment:
                      'Dung duoc 3 tuan, pin ben, man hinh sang dep, loa nghe ro va khong bi nong may khi xem video.',
                    verdict: null,
                    variation: '256GB Black',
                  },
                  error: null,
                  status: 200,
                }),
          then(
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown
          ) {
            return makeResult().then(onFulfilled, onRejected);
          },
        };
        return chain;
      }
      if (table === 'review_flags') {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle() {
                    return options.reviewFlagsResponse
                      ? options.reviewFlagsResponse()
                      : Promise.resolve({
                          data: {
                            generation: 1,
                            input_hash: 'hash-1',
                            verdict: 'unanalyzed',
                            flag_category: null,
                            include_in_rating: false,
                            reason: null,
                          },
                          error: null,
                          status: 200,
                        });
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'review_points') {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return options.reviewPointsResponse
                      ? options.reviewPointsResponse()
                      : Promise.resolve({ data: [], error: null, status: 200 });
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'master_products') {
        return {
          select() {
            return {
              in() {
                return Promise.resolve({ data: [], error: null, status: 200 });
              },
              eq() {
                return {
                  maybeSingle() {
                    return options.masterProductsResponse
                      ? options.masterProductsResponse()
                      : Promise.resolve({
                          data: { item_id: null },
                          error: null,
                          status: 200,
                        });
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'review_moderation_rejections') {
        return {
          select() {
            return {
              in() {
                return {
                  is() {
                    return {
                      or() {
                        return {
                          limit() {
                            rejectionCalls += 1;
                            return options.rejectionsResponse
                              ? options.rejectionsResponse(rejectionCalls)
                              : Promise.resolve({
                                  data: [],
                                  error: null,
                                  status: 200,
                                });
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'review_deleted_submissions') {
        return {
          select() {
            return {
              eq() {
                return {
                  gt() {
                    return {
                      limit() {
                        return options.deletedSubmissionsResponse
                          ? options.deletedSubmissionsResponse()
                          : Promise.resolve({
                              data: [],
                              error: null,
                              status: 200,
                            });
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      return {
        select() {
          return {
            in() {
              return Promise.resolve({ data: [], error: null, status: 200 });
            },
            eq() {
              return {
                maybeSingle() {
                  return Promise.resolve({
                    data: null,
                    error: null,
                    status: 200,
                  });
                },
              };
            },
          };
        },
      };
    },
    rpc() {
      options.onRpc?.();
      return options.rpcResponse
        ? options.rpcResponse()
        : Promise.resolve({
            data: [
              {
                applied: true,
                review_id: REVIEW_ID,
                master_product_id: MASTER_ID,
                item_id: null,
                verdict: 'authentic',
                flag_category: null,
                include_in_rating: true,
                reason: null,
                helpfulness_weight: 1,
              },
            ],
            error: null,
            status: 200,
          });
    },
  };

  return {
    schema(name: string) {
      assert.equal(name, 'rate');
      return rateSchema;
    },
  } as unknown as PlacePhotosAdminClient;
}

describe('validateCommunityModerationPostgrestEnvelope', () => {
  test('rejects non-object, array, empty, throwing getter, and revoked proxy envelopes', () => {
    const throwingEnvelope = {};
    Object.defineProperty(throwingEnvelope, 'data', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const revocable = Proxy.revocable({ data: [], error: null }, {});
    revocable.revoke();

    for (const bad of [
      null,
      undefined,
      '<html>503</html>',
      42,
      [],
      {},
      throwingEnvelope,
      revocable.proxy,
    ]) {
      const res = validateCommunityModerationPostgrestEnvelope(bad, {
        expectArray: true,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.malformed, true);
        assert.equal(communityModerationPostgrestFailureStatus(res), 503);
        assert.equal(isSchemaUnavailableModerationEnvelopeFailure(res), false);
      }
    }
  });

  test('rejects status 0, 204, 429, and 5xx even with error: null or schema-looking errors', () => {
    for (const status of [0, 204, 429, 500, 502, 503, 504]) {
      for (const expectArray of [true, false, 'rpc_row'] as const) {
        const errorless = validateCommunityModerationPostgrestEnvelope(
          { status, data: expectArray === true ? [] : null, error: null },
          { expectArray: expectArray as never }
        );
        assert.equal(errorless.ok, false, `status ${status} must fail`);
        if (!errorless.ok) {
          assert.equal(errorless.status, status);
          assert.equal(
            communityModerationPostgrestFailureStatus(errorless),
            503
          );
          assert.equal(
            isSchemaUnavailableModerationEnvelopeFailure(errorless, {
              includeMissingRpc: true,
            }),
            false
          );
        }

        const maskedSchema = validateCommunityModerationPostgrestEnvelope(
          {
            status,
            data: null,
            error: { code: 'PGRST205', message: 'table missing' },
          },
          { expectArray: expectArray as never }
        );
        assert.equal(maskedSchema.ok, false);
        if (!maskedSchema.ok) {
          assert.equal(
            isSchemaUnavailableModerationEnvelopeFailure(maskedSchema, {
              includeMissingRpc: true,
            }),
            false
          );
          assert.equal(
            communityModerationPostgrestFailureStatus(maskedSchema),
            503
          );
        }
      }
    }
  });

  test('rejects invalid HTTP statuses, error-less 4xx, and mismatched data shapes', () => {
    for (const badStatus of [NaN, -1, 99, 600, '503x', true, null]) {
      const res = validateCommunityModerationPostgrestEnvelope(
        { status: badStatus, data: [], error: null },
        { expectArray: true }
      );
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.malformed, true);
        assert.equal(communityModerationPostgrestFailureStatus(res), 503);
      }
    }

    const errorless404 = validateCommunityModerationPostgrestEnvelope(
      { status: 404, data: [], error: null },
      { expectArray: true }
    );
    assert.equal(errorless404.ok, false);
    if (!errorless404.ok) {
      assert.equal(
        isSchemaUnavailableModerationEnvelopeFailure(errorless404),
        false
      );
    }

    const nonArrayList = validateCommunityModerationPostgrestEnvelope(
      { status: 200, data: { bad: true }, error: null },
      { expectArray: true }
    );
    assert.equal(nonArrayList.ok, false);
    if (!nonArrayList.ok) {
      assert.equal(nonArrayList.malformed, true);
    }

    const arraySingle = validateCommunityModerationPostgrestEnvelope(
      { status: 200, data: [{ id: '1' }], error: null },
      { expectArray: false }
    );
    assert.equal(arraySingle.ok, false);
    if (!arraySingle.ok) {
      assert.equal(arraySingle.malformed, true);
    }

    const nullRpc = validateCommunityModerationPostgrestEnvelope(
      { status: 200, data: null, error: null },
      { expectArray: 'rpc_row' }
    );
    assert.equal(nullRpc.ok, false);
    if (!nullRpc.ok) {
      assert.equal(nullRpc.malformed, true);
    }
  });
});

describe('admin/reviews handler PostgREST outage hardening', () => {
  const authorizedSecret = () => ({ configured: true, authorized: true });

  test('GET returns 503 QUERY_FAILED on PostgREST 0, 204, 429, 5xx, and malformed envelopes instead of 200 empty list', async () => {
    const outagePayloads: readonly unknown[] = [
      { status: 0, data: null, error: null },
      { status: 204, data: [], error: null },
      { status: 429, data: null, error: null },
      { status: 500, data: null, error: null },
      { status: 502, data: [], error: null },
      { status: 503, data: null, error: null },
      { status: 504, data: null, error: null },
      {
        status: 503,
        data: null,
        error: { code: 'PGRST205', message: 'proxy masked' },
      },
      {
        data: null,
        error: { code: 'PGRST002', message: 'schema cache retry' },
      },
      {
        status: 200,
        data: '<html>503 Service Unavailable</html>',
        error: null,
      },
      { status: 200, data: null, error: null },
      null,
      {},
    ];

    for (const payload of outagePayloads) {
      const req = new NextRequest(
        'https://rate.vn/api/v1/rate/admin/reviews?status=pending'
      );
      const adminClient = makeRawEnvelopeAdminClient({
        reviewsResponse: async () => payload,
      });
      const res = await handleAdminReviewsGet(req, {
        verifySecret: authorizedSecret,
        adminClient,
      });
      assert.equal(res.status, 503, `expected 503 for ${String(payload)}`);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'QUERY_FAILED');
    }
  });

  test('GET returns 503 QUERY_FAILED when PostgREST query rejects with a transport error', async () => {
    const req = new NextRequest(
      'https://rate.vn/api/v1/rate/admin/reviews?status=pending'
    );
    const adminClient = makeRawEnvelopeAdminClient({
      reviewsResponse: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const res = await handleAdminReviewsGet(req, {
      verifySecret: authorizedSecret,
      adminClient,
    });
    assert.equal(res.status, 503);
    const body = (await res.json()) as { ok: boolean; code: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'QUERY_FAILED');
  });

  test('PATCH returns 503 UPDATE_FAILED on PostgREST 0, 204, 429, 5xx, empty/malformed RPC envelopes instead of false 409', async () => {
    const outagePayloads: readonly unknown[] = [
      { status: 0, data: null, error: null },
      { status: 204, data: null, error: null },
      { status: 429, data: null, error: null },
      { status: 500, data: null, error: null },
      { status: 502, data: null, error: null },
      { status: 503, data: null, error: null },
      { status: 504, data: null, error: null },
      {
        status: 503,
        data: null,
        error: { code: 'PGRST202', message: 'proxy masked' },
      },
      {
        data: null,
        error: { code: 'PGRST002', message: 'schema cache retry' },
      },
      { status: 200, data: null, error: null },
      { status: 200, data: [], error: null },
      { status: 200, data: [{ unexpected: true }], error: null },
      { status: 200, data: '<html>502 Bad Gateway</html>', error: null },
      null,
      {},
    ];

    for (const payload of outagePayloads) {
      const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId: REVIEW_ID,
          action: 'approve',
          generation: 1,
          inputHash: 'abc123',
        }),
      });
      const adminClient = makeRawEnvelopeAdminClient({
        rpcResponse: async () => payload,
      });
      const res = await handleAdminReviewsPatch(req, {
        verifySecret: authorizedSecret,
        adminClient,
      });
      assert.equal(
        res.status,
        503,
        `expected 503 (never 409) for ${String(payload)}`
      );
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'UPDATE_FAILED');
    }
  });

  test('PATCH returns 503 UPDATE_FAILED when RPC rejects with transport error, and still returns 409 on explicit applied=false', async () => {
    const transportReq = new NextRequest(
      'https://rate.vn/api/v1/rate/admin/reviews',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId: REVIEW_ID,
          action: 'approve',
          generation: 1,
          inputHash: 'abc123',
        }),
      }
    );
    const transportRes = await handleAdminReviewsPatch(transportReq, {
      verifySecret: authorizedSecret,
      adminClient: makeRawEnvelopeAdminClient({
        rpcResponse: async () => {
          throw new TypeError('fetch failed');
        },
      }),
    });
    assert.equal(transportRes.status, 503);
    assert.equal(
      ((await transportRes.json()) as { code: string }).code,
      'UPDATE_FAILED'
    );

    const staleReq = new NextRequest(
      'https://rate.vn/api/v1/rate/admin/reviews',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId: REVIEW_ID,
          action: 'approve',
          generation: 1,
          inputHash: 'stale-hash',
        }),
      }
    );
    const staleRes = await handleAdminReviewsPatch(staleReq, {
      verifySecret: authorizedSecret,
      adminClient: makeRawEnvelopeAdminClient({
        rpcResponse: async () => ({
          status: 200,
          data: [
            {
              applied: false,
              review_id: REVIEW_ID,
              master_product_id: MASTER_ID,
              item_id: null,
              verdict: 'unanalyzed',
              flag_category: null,
              include_in_rating: false,
              reason: null,
              helpfulness_weight: 0,
            },
          ],
          error: null,
        }),
      }),
    });
    assert.equal(staleRes.status, 409);
    assert.equal(
      ((await staleRes.json()) as { code: string }).code,
      'STALE_MODERATION_STATE'
    );
  });
});

describe('autoModerateCommunityReview PostgREST envelope hardening', () => {
  test('fails safe as skipped on HTTP 204/503/malformed review_flags or review_points envelopes', async () => {
    let rpcCalled = false;
    const flagOutage = await autoModerateCommunityReview(
      {
        reviewId: REVIEW_ID,
        review: makeCleanReview(),
        userId: USER_ID,
        masterProductId: MASTER_ID,
      },
      {
        adminClient: makeRawEnvelopeAdminClient({
          reviewFlagsResponse: async () => ({
            status: 204,
            data: null,
            error: null,
          }),
          onRpc: () => {
            rpcCalled = true;
          },
        }),
        retryDelayMs: 0,
      }
    );
    assert.equal(flagOutage.decision, 'skipped');
    assert.equal(flagOutage.applied, false);
    assert.equal(rpcCalled, false);

    const pointsOutage = await autoModerateCommunityReview(
      {
        reviewId: REVIEW_ID,
        review: makeCleanReview(),
        userId: USER_ID,
        masterProductId: MASTER_ID,
      },
      {
        adminClient: makeRawEnvelopeAdminClient({
          reviewPointsResponse: async () => ({
            status: 503,
            data: null,
            error: null,
          }),
          onRpc: () => {
            rpcCalled = true;
          },
        }),
        retryDelayMs: 0,
      }
    );
    assert.equal(pointsOutage.decision, 'skipped');
    assert.equal(pointsOutage.applied, false);
    assert.equal(rpcCalled, false);
  });

  test('fails closed on auto-approval when moderation_rejections or deleted_submissions returns HTTP 204/503 with error: null', async () => {
    let rpcCalled = false;
    let rejectionAttempts = 0;

    const rejectionOutage = await autoModerateCommunityReview(
      {
        reviewId: REVIEW_ID,
        review: makeCleanReview(),
        userId: USER_ID,
        masterProductId: MASTER_ID,
      },
      {
        adminClient: makeRawEnvelopeAdminClient({
          rejectionsResponse: async (attempt) => {
            rejectionAttempts = attempt;
            return { status: 204, data: [], error: null };
          },
          onRpc: () => {
            rpcCalled = true;
          },
        }),
        retryDelayMs: 0,
      }
    );
    assert.equal(rejectionAttempts, 2);
    assert.equal(rejectionOutage.decision, 'queue');
    assert.equal(rejectionOutage.applied, false);
    assert.equal(rpcCalled, false);

    const deletedOutage = await autoModerateCommunityReview(
      {
        reviewId: REVIEW_ID,
        review: makeCleanReview(),
        userId: USER_ID,
        masterProductId: MASTER_ID,
      },
      {
        adminClient: makeRawEnvelopeAdminClient({
          deletedSubmissionsResponse: async () => ({
            status: 503,
            data: null,
            error: null,
          }),
          onRpc: () => {
            rpcCalled = true;
          },
        }),
        retryDelayMs: 0,
      }
    );
    assert.equal(deletedOutage.decision, 'queue');
    assert.equal(deletedOutage.applied, false);
    assert.equal(rpcCalled, false);
  });

  test('treats HTTP 204/503 or empty RPC payload in autoModerateCommunityReview as skipped without revalidating', async () => {
    let revalidated = false;
    for (const payload of [
      { status: 204, data: null, error: null },
      { status: 503, data: null, error: null },
      { status: 200, data: [], error: null },
    ]) {
      const result = await autoModerateCommunityReview(
        {
          reviewId: REVIEW_ID,
          review: makeCleanReview(),
          userId: USER_ID,
          masterProductId: MASTER_ID,
        },
        {
          adminClient: makeRawEnvelopeAdminClient({
            rpcResponse: async () => payload,
          }),
          revalidate: () => {
            revalidated = true;
          },
          retryDelayMs: 0,
        }
      );
      assert.equal(result.decision, 'skipped');
      assert.equal(result.applied, false);
      assert.equal(result.revalidated, false);
      assert.equal(revalidated, false);
    }
  });
});

describe('ReviewModerationConsole transient 503 vs MODERATION_NOT_CONFIGURED handling', () => {
  const messages = {
    unauthorizedError: 'Invalid or expired moderation secret.',
    notConfiguredError:
      'Moderation secret is not configured on the server (503).',
    staleNotice: 'Review changed concurrently.',
    genericError: 'Could not complete review moderation right now.',
  } as const;

  test('only 401 and 503 MODERATION_NOT_CONFIGURED trigger auth_locked across GET and PATCH', async () => {
    assert.equal(
      isReviewModerationNotConfiguredResponse(503, 'MODERATION_NOT_CONFIGURED'),
      true
    );
    assert.equal(
      isReviewModerationNotConfiguredResponse(503, 'QUERY_FAILED'),
      false
    );
    assert.equal(
      isReviewModerationNotConfiguredResponse(503, 'schema_unavailable'),
      false
    );
    assert.equal(
      isReviewModerationNotConfiguredResponse(503, undefined),
      false
    );

    // GET: transient 503 codes and non-JSON proxy 503 stay unlocked as queue_error
    for (const response of [
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Could not load review moderation queue',
          code: 'QUERY_FAILED',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Review moderation schema is not available yet',
          code: 'SCHEMA_UNAVAILABLE',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      new Response('<html>503 Service Unavailable</html>', {
        status: 503,
        headers: { 'Content-Type': 'text/html' },
      }),
    ]) {
      const outcome = await parseAdminReviewsQueueResponse(response, messages);
      assert.equal(outcome.kind, 'queue_error');
    }

    // GET: 401 and 503 MODERATION_NOT_CONFIGURED trigger auth_locked
    const get401 = await parseAdminReviewsQueueResponse(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Unauthorized',
          code: 'UNAUTHORIZED',
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      ),
      messages
    );
    assert.deepEqual(get401, {
      kind: 'auth_locked',
      error: messages.unauthorizedError,
    });

    const get503NotConfigured = await parseAdminReviewsQueueResponse(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Moderation secret is not configured',
          code: 'MODERATION_NOT_CONFIGURED',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      messages
    );
    assert.deepEqual(get503NotConfigured, {
      kind: 'auth_locked',
      error: messages.notConfiguredError,
    });

    // PATCH: transient 503 stays unlocked as retryable error; 409 is stale; 401 / 503 MODERATION_NOT_CONFIGURED lock
    for (const response of [
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Could not moderate review',
          code: 'UPDATE_FAILED',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      new Response(
        JSON.stringify({
          ok: false,
          error: 'RPC unavailable',
          code: 'schema_unavailable',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      new Response('503 Bad Gateway', {
        status: 503,
        headers: { 'Content-Type': 'text/plain' },
      }),
    ]) {
      const outcome = await parseAdminReviewsMutationResponse(
        response,
        messages
      );
      assert.equal(outcome.kind, 'error');
    }

    const patch409 = await parseAdminReviewsMutationResponse(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Stale',
          code: 'STALE_MODERATION_STATE',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      ),
      messages
    );
    assert.deepEqual(patch409, {
      kind: 'stale',
      message: messages.staleNotice,
    });

    const patch503NotConfigured = await parseAdminReviewsMutationResponse(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Moderation secret is not configured',
          code: 'MODERATION_NOT_CONFIGURED',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      ),
      messages
    );
    assert.deepEqual(patch503NotConfigured, {
      kind: 'auth_locked',
      error: messages.notConfiguredError,
    });

    const patch401 = await parseAdminReviewsMutationResponse(
      new Response(
        JSON.stringify({
          ok: false,
          error: 'Unauthorized',
          code: 'UNAUTHORIZED',
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      ),
      messages
    );
    assert.deepEqual(patch401, {
      kind: 'auth_locked',
      error: messages.unauthorizedError,
    });
  });

  test('ReviewModerationConsole.tsx source hygiene guards', () => {
    const src = readFileSync(reviewConsolePath, 'utf8');
    assert.doesNotMatch(
      src,
      /\bif\s*\(\s*res\.status\s*===\s*503\s*\)/,
      'ReviewModerationConsole.tsx must never lock on bare res.status === 503'
    );
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]|&[mn]dash;/i,
      'ReviewModerationConsole.tsx must contain zero em-dashes or en-dashes'
    );
    const fetchMatches = [...src.matchAll(/\bfetch\s*\(/g)];
    assert.equal(fetchMatches.length, 2);
    for (const match of fetchMatches) {
      const slice = src.slice(match.index ?? 0, (match.index ?? 0) + 320);
      assert.match(slice, /redirect:\s*'error'/);
      assert.match(slice, /cache:\s*'no-store'/);
    }
  });
});

describe('OpenAPI 503 outage docs for place-claims and admin reviews', () => {
  test('documents 503 transient outage responses across place-claims and admin reviews endpoints', () => {
    const spec = buildRateOpenApiSpec('https://rate.vn');
    const claimPath = spec.paths['/api/v1/rate/places/{id}/claim'];
    const adminClaimsPath = spec.paths['/api/v1/rate/admin/place-claims'];
    const adminReviewsPath = spec.paths['/api/v1/rate/admin/reviews'];

    const claimGet503 = claimPath?.get?.responses['503']?.description ?? '';
    assert.match(claimGet503, /QUERY_FAILED/);
    assert.doesNotMatch(claimGet503, /[\u2013\u2014]/);

    const claimPost503 = claimPath?.post?.responses['503']?.description ?? '';
    assert.match(claimPost503, /schema_unavailable/);
    assert.match(claimPost503, /QUERY_FAILED/);
    assert.doesNotMatch(claimPost503, /[\u2013\u2014]/);

    const claimPatch503 = claimPath?.patch?.responses['503']?.description ?? '';
    assert.match(claimPatch503, /schema_unavailable/);
    assert.match(claimPatch503, /QUERY_FAILED/);
    assert.doesNotMatch(claimPatch503, /[\u2013\u2014]/);

    const adminClaimsGet503 =
      adminClaimsPath?.get?.responses['503']?.description ?? '';
    assert.match(adminClaimsGet503, /MODERATION_NOT_CONFIGURED/);
    assert.match(adminClaimsGet503, /QUERY_FAILED/);
    assert.doesNotMatch(adminClaimsGet503, /[\u2013\u2014]/);

    const adminClaimsPatch503 =
      adminClaimsPath?.patch?.responses['503']?.description ?? '';
    assert.match(adminClaimsPatch503, /MODERATION_NOT_CONFIGURED/);
    assert.match(adminClaimsPatch503, /schema_unavailable/);
    assert.match(adminClaimsPatch503, /QUERY_FAILED/);
    assert.doesNotMatch(adminClaimsPatch503, /[\u2013\u2014]/);

    const adminReviewsGet503 =
      adminReviewsPath?.get?.responses['503']?.description ?? '';
    assert.match(adminReviewsGet503, /MODERATION_NOT_CONFIGURED/);
    assert.match(adminReviewsGet503, /QUERY_FAILED/);
    assert.doesNotMatch(adminReviewsGet503, /[\u2013\u2014]/);

    const adminReviewsPatch503 =
      adminReviewsPath?.patch?.responses['503']?.description ?? '';
    assert.match(adminReviewsPatch503, /MODERATION_NOT_CONFIGURED/);
    assert.match(adminReviewsPatch503, /schema_unavailable/);
    assert.match(adminReviewsPatch503, /UPDATE_FAILED/);
    assert.doesNotMatch(adminReviewsPatch503, /[\u2013\u2014]/);
  });
});
