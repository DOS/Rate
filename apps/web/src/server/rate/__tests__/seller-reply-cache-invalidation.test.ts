import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { POST as postReviewReply } from '@/app/api/v1/rate/business/reviews/[reviewId]/reply/route';
import {
  replyToBusinessReview,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '../businesses';
import {
  RATE_CACHE_TAGS,
  masterReviewsCacheTag,
  merchantCacheTag,
  productCacheTag,
} from '../cache-tags';

const REVIEW_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const BUSINESS_ID = '33333333-3333-4333-8333-333333333333';
const PRODUCT_ID = '44444444-4444-4444-8444-444444444444';
const MASTER_PRODUCT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SIBLING_MASTER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ITEM_ID = '55555555-5555-4555-8555-555555555555';
const MERCHANT_ID = '66666666-6666-4666-8666-666666666666';

interface MockReplyDbOptions {
  readonly reviewRow?: Record<string, unknown> | null;
  readonly productRow?: Record<string, unknown> | null;
  readonly masterProductRow?: Record<string, unknown> | null;
  readonly siblingMasterRows?: readonly Record<string, unknown>[];
  readonly itemRow?: Record<string, unknown> | null;
  readonly membershipRow?: Record<string, unknown> | null;
  readonly businessRow?: Record<string, unknown> | null;
  readonly listingsRows?: readonly Record<string, unknown>[];
  readonly claimRows?: readonly Record<string, unknown>[];
  readonly updateError?: { code?: string; message: string } | null;
}

function makeReplyClient(options: MockReplyDbOptions): BusinessesClient {
  return {
    schema() {
      return {
        from(table: string) {
          let isUpdate = false;
          let updatePayload: Record<string, unknown> | null = null;
          let eqCol = '';
          let orFilter: string | null = null;
          const filterListings = (
            rows: readonly Record<string, unknown>[]
          ): readonly Record<string, unknown>[] => {
            if (!orFilter) return rows;
            const clauses = orFilter.split(',').filter(Boolean);
            return rows.filter((row) =>
              clauses.some((clause) => {
                const [col, op, ...rest] = clause.split('.');
                if (op !== 'eq' || !col) return false;
                return String(row[col] ?? '') === rest.join('.');
              })
            );
          };
          const builder: Record<string, unknown> = {
            select() {
              return builder;
            },
            update(payload: Record<string, unknown>) {
              isUpdate = true;
              updatePayload = payload;
              return builder;
            },
            eq(col: string) {
              eqCol = col;
              return builder;
            },
            or(expr: string) {
              orFilter = expr;
              return builder;
            },
            limit(n?: number) {
              if (table === 'business_listings') {
                const matched = filterListings(options.listingsRows ?? []);
                return Promise.resolve({
                  data: typeof n === 'number' ? matched.slice(0, n) : matched,
                  error: null,
                });
              }
              if (table === 'business_claims') {
                return Promise.resolve({
                  data: options.claimRows ?? [],
                  error: null,
                });
              }
              if (table === 'master_products' && eqCol === 'item_id') {
                return Promise.resolve({
                  data: options.siblingMasterRows ?? [],
                  error: null,
                });
              }
              return Promise.resolve({ data: [], error: null });
            },
            maybeSingle() {
              if (table === 'reviews') {
                return Promise.resolve({
                  data: options.reviewRow ?? null,
                  error: null,
                });
              }
              if (table === 'products') {
                return Promise.resolve({
                  data: options.productRow ?? null,
                  error: null,
                });
              }
              if (table === 'master_products') {
                return Promise.resolve({
                  data: options.masterProductRow ?? null,
                  error: null,
                });
              }
              if (table === 'items') {
                return Promise.resolve({
                  data: options.itemRow ?? null,
                  error: null,
                });
              }
              if (table === 'business_members') {
                return Promise.resolve({
                  data: options.membershipRow ?? null,
                  error: null,
                });
              }
              if (table === 'businesses') {
                return Promise.resolve({
                  data: options.businessRow ?? null,
                  error: null,
                });
              }
              return Promise.resolve({ data: null, error: null });
            },
            single() {
              if (table === 'reviews' && isUpdate) {
                if (options.updateError) {
                  return Promise.resolve({
                    data: null,
                    error: options.updateError,
                  });
                }
                return Promise.resolve({
                  data: {
                    id: REVIEW_ID,
                    seller_reply: updatePayload?.seller_reply ?? '',
                    seller_reply_at:
                      updatePayload?.seller_reply_at ??
                      '2026-12-22T12:00:00.000Z',
                  },
                  error: null,
                });
              }
              return Promise.resolve({ data: null, error: null });
            },
            then(
              resolve: (value: { data: unknown; error: null }) => unknown,
              reject?: (reason: unknown) => unknown
            ) {
              if (table === 'business_listings') {
                return Promise.resolve({
                  data: options.listingsRows ?? [],
                  error: null,
                }).then(resolve, reject);
              }
              if (table === 'master_products' && eqCol === 'item_id') {
                return Promise.resolve({
                  data: options.siblingMasterRows ?? [],
                  error: null,
                }).then(resolve, reject);
              }
              return Promise.resolve({ data: [], error: null }).then(
                resolve,
                reject
              );
            },
          };
          return builder;
        },
      };
    },
  } as unknown as BusinessesClient;
}

afterEach(() => {
  resetBusinessesTestOverrides();
});

describe('seller reply cache invalidation (DOS/Rate#4616)', () => {
  it('revalidates merchant, master review, and product/item slug tags with max profile on listing-backed reply', async () => {
    const invalidated: Array<{
      tag: string;
      profile: string | { expire?: number };
    }> = [];
    setBusinessesTestOverrides({
      revalidateTag: (tag, profile) => {
        invalidated.push({ tag, profile });
      },
    });

    const client = makeReplyClient({
      // Listing-backed review: item_id is null on reviews, derived from products.
      reviewRow: {
        id: REVIEW_ID,
        item_id: null,
        product_id: PRODUCT_ID,
      },
      productRow: {
        item_id: ITEM_ID,
        merchant_id: MERCHANT_ID,
        cluster_id: MASTER_PRODUCT_ID,
      },
      masterProductRow: {
        slug: 'iphone-16-pro-256gb',
        item_id: ITEM_ID,
      },
      itemRow: {
        slug: 'iphone-16-pro',
      },
      siblingMasterRows: [
        { id: MASTER_PRODUCT_ID, slug: 'iphone-16-pro-256gb' },
        { id: SIBLING_MASTER_ID, slug: 'iphone-16-pro-512gb' },
      ],
      membershipRow: {
        role: 'owner',
        status: 'active',
      },
      businessRow: {
        verification_status: 'verified',
      },
      listingsRows: [
        {
          item_id: ITEM_ID,
          master_product_id: MASTER_PRODUCT_ID,
          merchant_id: MERCHANT_ID,
        },
      ],
    });

    const res = await replyToBusinessReview(client, USER_ID, REVIEW_ID, {
      business_id: BUSINESS_ID,
      seller_reply: 'Thank you for your feedback! We have updated our service.',
    });

    assert.equal(res.ok, true);
    const invalidatedTags = new Set(invalidated.map((entry) => entry.tag));
    assert.deepEqual(
      invalidatedTags,
      new Set([
        merchantCacheTag(MERCHANT_ID),
        masterReviewsCacheTag(MASTER_PRODUCT_ID),
        productCacheTag('iphone-16-pro-256gb'),
        productCacheTag('iphone-16-pro'),
        masterReviewsCacheTag(SIBLING_MASTER_ID),
        productCacheTag('iphone-16-pro-512gb'),
      ])
    );
    assert.equal(
      invalidatedTags.has(RATE_CACHE_TAGS.REVIEWS),
      false,
      'must not flush the global reviews catalog tag'
    );
    assert.equal(
      invalidatedTags.has(masterReviewsCacheTag(PRODUCT_ID)),
      false,
      'must key masterReviewsCacheTag on cluster_id rather than listing product_id'
    );
    for (const entry of invalidated) {
      assert.equal(entry.profile, 'max');
    }
  });

  it('revalidates item and sibling master tags without a merchant tag on item-direct reply', async () => {
    const invalidated: Array<{
      tag: string;
      profile: string | { expire?: number };
    }> = [];
    setBusinessesTestOverrides({
      revalidateTag: (tag, profile) => {
        invalidated.push({ tag, profile });
      },
    });

    const client = makeReplyClient({
      reviewRow: {
        id: REVIEW_ID,
        item_id: ITEM_ID,
        product_id: null,
      },
      itemRow: {
        slug: 'iphone-16-pro',
      },
      siblingMasterRows: [
        { id: MASTER_PRODUCT_ID, slug: 'iphone-16-pro-256gb' },
      ],
      claimRows: [{ id: '77777777-7777-4777-8777-777777777777' }],
    });

    const res = await replyToBusinessReview(client, USER_ID, REVIEW_ID, {
      seller_reply: 'Thank you for sharing your experience with our team.',
    });

    assert.equal(res.ok, true);
    assert.deepEqual(
      new Set(invalidated.map((entry) => entry.tag)),
      new Set([
        productCacheTag('iphone-16-pro'),
        masterReviewsCacheTag(MASTER_PRODUCT_ID),
        productCacheTag('iphone-16-pro-256gb'),
      ])
    );
    assert.equal(
      invalidated.some((entry) => entry.tag.startsWith('rate:merchant:')),
      false
    );
  });

  it('ignores revalidateTag errors outside Next.js request context and still succeeds', async () => {
    const attempted: string[] = [];
    setBusinessesTestOverrides({
      revalidateTag: (tag) => {
        attempted.push(tag);
        throw new Error(
          'Invariant: static generation store missing in revalidateTag'
        );
      },
    });

    const client = makeReplyClient({
      reviewRow: {
        id: REVIEW_ID,
        item_id: null,
        product_id: PRODUCT_ID,
      },
      productRow: {
        item_id: ITEM_ID,
        merchant_id: MERCHANT_ID,
        cluster_id: MASTER_PRODUCT_ID,
      },
      masterProductRow: {
        slug: 'iphone-16-pro-256gb',
        item_id: ITEM_ID,
      },
      itemRow: {
        slug: 'iphone-16-pro',
      },
      claimRows: [{ id: '77777777-7777-4777-8777-777777777777' }],
    });

    const res = await replyToBusinessReview(client, USER_ID, REVIEW_ID, {
      seller_reply: 'We appreciate your review and have resolved the issue.',
    });

    assert.equal(res.ok, true);
    assert.ok(attempted.includes(merchantCacheTag(MERCHANT_ID)));
    assert.ok(attempted.includes(masterReviewsCacheTag(MASTER_PRODUCT_ID)));
    assert.ok(attempted.includes(productCacheTag('iphone-16-pro-256gb')));
  });

  it('does not revalidate any cache tags on unauthorized or failed replies', async () => {
    const invalidated: string[] = [];
    setBusinessesTestOverrides({
      revalidateTag: (tag) => {
        invalidated.push(tag);
      },
    });

    // 1. Unauthorized (403 REVIEW_REPLY_FORBIDDEN)
    const unauthorizedClient = makeReplyClient({
      reviewRow: {
        id: REVIEW_ID,
        item_id: null,
        product_id: PRODUCT_ID,
      },
      productRow: {
        item_id: ITEM_ID,
        merchant_id: MERCHANT_ID,
        cluster_id: MASTER_PRODUCT_ID,
      },
      claimRows: [],
    });
    const forbiddenRes = await replyToBusinessReview(
      unauthorizedClient,
      USER_ID,
      REVIEW_ID,
      {
        seller_reply: 'Unauthorized seller reply attempt.',
      }
    );
    assert.equal(forbiddenRes.ok, false);
    if (!forbiddenRes.ok) {
      assert.equal(forbiddenRes.status, 403);
    }
    assert.equal(invalidated.length, 0);

    // 2. Unverified business (403 BUSINESS_NOT_VERIFIED)
    const unverifiedClient = makeReplyClient({
      reviewRow: {
        id: REVIEW_ID,
        item_id: null,
        product_id: PRODUCT_ID,
      },
      productRow: {
        item_id: ITEM_ID,
        merchant_id: MERCHANT_ID,
        cluster_id: MASTER_PRODUCT_ID,
      },
      membershipRow: { role: 'owner', status: 'active' },
      businessRow: { verification_status: 'pending' },
    });
    const unverifiedRes = await replyToBusinessReview(
      unverifiedClient,
      USER_ID,
      REVIEW_ID,
      {
        business_id: BUSINESS_ID,
        seller_reply: 'Pending business reply attempt.',
      }
    );
    assert.equal(unverifiedRes.ok, false);
    if (!unverifiedRes.ok) {
      assert.equal(unverifiedRes.status, 403);
    }
    assert.equal(invalidated.length, 0);

    // 3. Review not found (404)
    const missingReviewClient = makeReplyClient({
      reviewRow: null,
    });
    const notFoundRes = await replyToBusinessReview(
      missingReviewClient,
      USER_ID,
      REVIEW_ID,
      {
        seller_reply: 'Reply to missing review.',
      }
    );
    assert.equal(notFoundRes.ok, false);
    if (!notFoundRes.ok) {
      assert.equal(notFoundRes.status, 404);
    }
    assert.equal(invalidated.length, 0);

    // 4. DB update failure (500)
    const dbFailureClient = makeReplyClient({
      reviewRow: {
        id: REVIEW_ID,
        item_id: null,
        product_id: PRODUCT_ID,
      },
      productRow: {
        item_id: ITEM_ID,
        merchant_id: MERCHANT_ID,
        cluster_id: MASTER_PRODUCT_ID,
      },
      claimRows: [{ id: '77777777-7777-4777-8777-777777777777' }],
      updateError: { message: 'database write failed' },
    });
    const failedRes = await replyToBusinessReview(
      dbFailureClient,
      USER_ID,
      REVIEW_ID,
      {
        seller_reply: 'Valid reply text but database write fails.',
      }
    );
    assert.equal(failedRes.ok, false);
    if (!failedRes.ok) {
      assert.equal(failedRes.status, 500);
    }
    assert.equal(invalidated.length, 0);
  });

  it('POST /api/v1/rate/business/reviews/[reviewId]/reply revalidates surgical tags on 200 and never fails if revalidateTag throws', async () => {
    const invalidated: Array<{
      tag: string;
      profile: string | { expire?: number };
    }> = [];
    const client = makeReplyClient({
      reviewRow: {
        id: REVIEW_ID,
        item_id: null,
        product_id: PRODUCT_ID,
      },
      productRow: {
        item_id: ITEM_ID,
        merchant_id: MERCHANT_ID,
        cluster_id: MASTER_PRODUCT_ID,
      },
      masterProductRow: {
        slug: 'iphone-16-pro-256gb',
        item_id: ITEM_ID,
      },
      itemRow: {
        slug: 'iphone-16-pro',
      },
      membershipRow: { role: 'owner', status: 'active' },
      businessRow: { verification_status: 'verified' },
      listingsRows: [
        {
          item_id: ITEM_ID,
          master_product_id: MASTER_PRODUCT_ID,
          merchant_id: MERCHANT_ID,
        },
      ],
    });

    setBusinessesTestOverrides({
      adminClient: client,
      authenticate: async () => ({
        ok: true,
        userId: USER_ID,
        email: 'owner@example.com',
        user: { id: USER_ID, email: 'owner@example.com' } as never,
        rateClient: client as never,
      }),
      revalidateTag: (tag, profile) => {
        invalidated.push({ tag, profile });
        throw new Error('outside request context');
      },
    });

    const req = new NextRequest(
      `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://rate.vn',
        },
        body: JSON.stringify({
          business_id: BUSINESS_ID,
          seller_reply: 'Official response via HTTP route handler.',
        }),
      }
    );

    const response = await postReviewReply(req, {
      params: Promise.resolve({ reviewId: REVIEW_ID }),
    });

    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      data?: { review?: { seller_reply?: string } };
    };
    assert.equal(body.ok, true);
    assert.equal(
      body.data?.review?.seller_reply,
      'Official response via HTTP route handler.'
    );
    assert.deepEqual(
      new Set(invalidated.map((entry) => entry.tag)),
      new Set([
        merchantCacheTag(MERCHANT_ID),
        masterReviewsCacheTag(MASTER_PRODUCT_ID),
        productCacheTag('iphone-16-pro-256gb'),
        productCacheTag('iphone-16-pro'),
      ])
    );
    for (const entry of invalidated) {
      assert.equal(entry.profile, 'max');
    }
  });
});
