import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { NextRequest } from 'next/server';
import {
  PUBLIC_REJECTION_REASONS,
  handleAdminReviewsGet,
  handleAdminReviewsPatch,
} from '../admin-reviews-handler';
import {
  COMMUNITY_MODERATION_ADMIN_VERSION,
  COMMUNITY_MODERATION_DETECTOR,
} from '../community-review-moderation';
import type { PlacePhotosAdminClient } from '../place-photos';

const REVIEW_ID = '11111111-1111-4111-8111-111111111111';
const MASTER_ID = '22222222-2222-4222-8222-222222222222';

function makeAdminClient(options: {
  reviews?: unknown[];
  reviewsError?: { code: string; message: string } | null;
  rpcData?: unknown;
  rpcError?: { code: string; message: string } | null;
  onRpc?: (fn: string, args: Record<string, unknown>) => void;
}): PlacePhotosAdminClient {
  const rateSchema = {
    from(table: string) {
      if (table === 'reviews') {
        const result = Promise.resolve({
          data: options.reviews ?? [],
          error: options.reviewsError ?? null,
        });
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          order: () => chain,
          limit: () => chain,
          then: result.then.bind(result),
        };
        return chain;
      }
      if (table === 'master_products') {
        return {
          select() {
            return {
              in() {
                return Promise.resolve({
                  data: [
                    {
                      id: MASTER_ID,
                      name: 'Sony WH-1000XM5',
                      slug: 'sony-wh-1000xm5',
                    },
                  ],
                  error: null,
                });
              },
              eq() {
                return {
                  async maybeSingle() {
                    return {
                      data: { slug: 'sony-wh-1000xm5', item_id: null },
                      error: null,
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
              return Promise.resolve({ data: [], error: null });
            },
            eq() {
              return {
                async maybeSingle() {
                  return { data: null, error: null };
                },
              };
            },
          };
        },
      };
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      options.onRpc?.(fn, args);
      return {
        data: options.rpcData ?? null,
        error: options.rpcError ?? null,
      };
    },
  };

  return {
    schema(name: string) {
      assert.equal(name, 'rate');
      return rateSchema;
    },
  } as unknown as PlacePhotosAdminClient;
}

describe('admin/reviews handler', () => {
  test('GET rejects unconfigured or unauthorized secret', async () => {
    const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews');

    const unconfigured = await handleAdminReviewsGet(req, {
      verifySecret: () => ({ configured: false, authorized: false }),
    });
    assert.equal(unconfigured.status, 503);

    const unauthorized = await handleAdminReviewsGet(req, {
      verifySecret: () => ({ configured: true, authorized: false }),
    });
    assert.equal(unauthorized.status, 401);
  });

  test('GET returns 503 with private no-store when admin client or schema is unavailable', async () => {
    const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews');

    const noClientRes = await handleAdminReviewsGet(req, {
      verifySecret: () => ({ configured: true, authorized: true }),
      adminClient: null,
    });
    assert.equal(noClientRes.status, 503);
    assert.equal(noClientRes.headers.get('cache-control'), 'private, no-store');
    const noClientBody = (await noClientRes.json()) as {
      ok: boolean;
      code: string;
    };
    assert.equal(noClientBody.ok, false);
    assert.equal(noClientBody.code, 'MODERATION_UNAVAILABLE');

    const schemaErrClient = makeAdminClient({
      reviewsError: {
        code: 'PGRST205',
        message: 'Could not find the table in schema cache',
      },
    });
    const schemaErrRes = await handleAdminReviewsGet(req, {
      verifySecret: () => ({ configured: true, authorized: true }),
      adminClient: schemaErrClient,
    });
    assert.equal(schemaErrRes.status, 503);
    assert.equal(
      schemaErrRes.headers.get('cache-control'),
      'private, no-store'
    );
    const schemaErrBody = (await schemaErrRes.json()) as {
      ok: boolean;
      code: string;
    };
    assert.equal(schemaErrBody.ok, false);
    assert.equal(schemaErrBody.code, 'SCHEMA_UNAVAILABLE');
  });

  test('GET returns pending community reviews with flag metadata and target summary', async () => {
    const req = new NextRequest(
      'https://rate.vn/api/v1/rate/admin/reviews?status=pending'
    );
    const adminClient = makeAdminClient({
      reviews: [
        {
          id: REVIEW_ID,
          product_id: '33333333-3333-4333-8333-333333333333',
          item_id: null,
          author_name: 'Lan Anh',
          rating_star: 5,
          rating_exact: 4.8,
          comment: 'Am thanh rat tot, chong on cuc dinh.',
          verdict: 'Dang mua trong tam gia',
          variation: 'Black 2026',
          created_at: '2026-12-23T01:00:00Z',
          edited_at: null,
          helpfulness_weight: 0,
          products: { cluster_id: MASTER_ID, item_id: null },
          review_points: [
            {
              criterion_key: null,
              kind: 'pro',
              body: 'Chong on tot',
              method: 'writer',
            },
            {
              criterion_key: 'battery',
              kind: 'con',
              body: 'Sac hoi cham',
              method: 'writer',
            },
          ],
          review_flags: {
            generation: 1,
            input_hash: 'abc123hash',
            verdict: 'unanalyzed',
            flag_category: null,
            include_in_rating: false,
            reason: null,
            signals: {},
            detector: 'rate-community-guard',
            detector_version: 'v3',
            analyzed_at: '2026-12-23T01:00:00Z',
          },
        },
      ],
    });

    const res = await handleAdminReviewsGet(req, {
      verifySecret: () => ({ configured: true, authorized: true }),
      adminClient,
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      data: {
        reviews: Array<{
          id: string;
          generation: number;
          input_hash: string;
          variation: string | null;
          writer_pros: string[];
          writer_criterion_points: Record<
            string,
            { pros: string[]; cons: string[] }
          >;
          target_title: string | null;
          target_slug: string | null;
        }>;
      };
    };
    assert.equal(body.ok, true);
    assert.equal(body.data.reviews.length, 1);
    assert.equal(body.data.reviews[0]?.id, REVIEW_ID);
    assert.equal(body.data.reviews[0]?.generation, 1);
    assert.equal(body.data.reviews[0]?.input_hash, 'abc123hash');
    assert.equal(body.data.reviews[0]?.variation, 'Black 2026');
    assert.deepEqual(body.data.reviews[0]?.writer_pros, ['Chong on tot']);
    assert.deepEqual(body.data.reviews[0]?.writer_criterion_points, {
      battery: { pros: [], cons: ['Sac hoi cham'] },
    });
    assert.equal(body.data.reviews[0]?.target_title, 'Sony WH-1000XM5');
    assert.equal(body.data.reviews[0]?.target_slug, 'sony-wh-1000xm5');
  });

  test('PATCH approves review, commits verdict, and revalidates cache', async () => {
    let capturedArgs: Record<string, unknown> | null = null;
    const flushedTags: string[] = [];

    const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewId: REVIEW_ID,
        action: 'approve',
        generation: 1,
        inputHash: 'abc123hash',
        reason: 'INTERNAL MODERATOR NOTE - MUST NOT LEAK',
      }),
    });

    const adminClient = makeAdminClient({
      rpcData: [
        {
          applied: true,
          review_id: REVIEW_ID,
          master_product_id: MASTER_ID,
          item_id: null,
          verdict: 'authentic',
          flag_category: null,
          include_in_rating: true,
          reason: null,
          helpfulness_weight: 1.0,
        },
      ],
      onRpc(_fn, args) {
        capturedArgs = args;
      },
    });

    const res = await handleAdminReviewsPatch(req, {
      verifySecret: () => ({ configured: true, authorized: true }),
      adminClient,
      revalidate: (tag) => {
        flushedTags.push(tag);
      },
    });

    assert.equal(res.status, 200);
    assert.ok(capturedArgs);
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_verdict,
      'authentic'
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_include_in_rating,
      true
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_flag_category,
      null
    );
    assert.equal((capturedArgs as Record<string, unknown>).p_reason, null);
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_detector,
      COMMUNITY_MODERATION_DETECTOR
    );
    assert.equal(
      (capturedArgs as Record<string, unknown>).p_detector_version,
      COMMUNITY_MODERATION_ADMIN_VERSION
    );
    assert.ok(flushedTags.length > 0);
  });

  test('PATCH rejects review with fixed public Vietnamese reason and ignores free-text reason', async () => {
    let capturedArgs: Record<string, unknown> | null = null;
    const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewId: REVIEW_ID,
        action: 'reject',
        generation: 1,
        inputHash: 'abc123hash',
        flagCategory: 'low_value_coin_spam',
        reason: 'INTERNAL MODERATOR NOTE - DO NOT PUBLISH',
      }),
    });

    const adminClient = makeAdminClient({
      rpcData: [
        {
          applied: true,
          review_id: REVIEW_ID,
          master_product_id: MASTER_ID,
          item_id: null,
          verdict: 'fake',
          flag_category: 'low_value_coin_spam',
          include_in_rating: false,
          reason: PUBLIC_REJECTION_REASONS.low_value_coin_spam,
          helpfulness_weight: 0,
        },
      ],
      onRpc(_fn, args) {
        capturedArgs = args;
      },
    });

    const res = await handleAdminReviewsPatch(req, {
      verifySecret: () => ({ configured: true, authorized: true }),
      adminClient,
      revalidate: () => {},
    });

    assert.equal(res.status, 200);
    assert.ok(capturedArgs);
    const args = capturedArgs as Record<string, unknown>;
    assert.equal(args.p_verdict, 'fake');
    assert.equal(args.p_include_in_rating, false);
    assert.equal(args.p_flag_category, 'low_value_coin_spam');
    assert.equal(args.p_reason, PUBLIC_REJECTION_REASONS.low_value_coin_spam);
    assert.notEqual(args.p_reason, 'INTERNAL MODERATOR NOTE - DO NOT PUBLISH');
  });

  test('PATCH returns 409 Conflict when generation or inputHash is stale', async () => {
    const flushedTags: string[] = [];
    const req = new NextRequest('https://rate.vn/api/v1/rate/admin/reviews', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewId: REVIEW_ID,
        action: 'approve',
        generation: 1,
        inputHash: 'stale-hash',
      }),
    });

    const adminClient = makeAdminClient({
      rpcData: [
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
    });

    const res = await handleAdminReviewsPatch(req, {
      verifySecret: () => ({ configured: true, authorized: true }),
      adminClient,
      revalidate: (tag) => {
        flushedTags.push(tag);
      },
    });

    assert.equal(res.status, 409);
    const body = (await res.json()) as { ok: boolean; code: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'STALE_MODERATION_STATE');
    assert.equal(flushedTags.length, 0);
  });

  test('PATCH validates UUID, action, generation, and inputHash', async () => {
    const verifySecret = () => ({ configured: true, authorized: true });
    const badIdReq = new NextRequest(
      'https://rate.vn/api/v1/rate/admin/reviews',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId: 'not-a-uuid',
          action: 'approve',
          generation: 1,
          inputHash: 'abc',
        }),
      }
    );
    assert.equal(
      (await handleAdminReviewsPatch(badIdReq, { verifySecret })).status,
      400
    );

    const badGenReq = new NextRequest(
      'https://rate.vn/api/v1/rate/admin/reviews',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reviewId: REVIEW_ID,
          action: 'approve',
          generation: 0,
          inputHash: 'abc',
        }),
      }
    );
    assert.equal(
      (await handleAdminReviewsPatch(badGenReq, { verifySecret })).status,
      400
    );
  });
});
