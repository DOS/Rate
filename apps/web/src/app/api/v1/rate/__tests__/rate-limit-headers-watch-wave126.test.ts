/**
 * Wave 126 regression tests (DOS/Rate#5081):
 * 1. Verifies exact `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`,
 *    `RateLimit-Policy`, and `Retry-After` header parity on both allowed and 429
 *    responses across all 9 write/claim routes:
 *    - POST/PATCH /api/v1/rate/business (15 / 600s)
 *    - POST/PATCH /api/v1/rate/business/listings (30 / 600s)
 *    - POST /api/v1/rate/business/reviews/[reviewId]/reply (30 / 600s)
 *    - POST /api/v1/rate/requests (10 / 600s; GET stays 120 / 60s)
 *    - POST /api/v1/rate/requests/[id]/watch (30 / 60s)
 *    - POST /api/v1/rate/requests/my-watches (60 / 60s)
 *    - POST/PATCH /api/v1/rate/places/[id]/claim (POST: 10 / 600s, PATCH: 15 / 600s)
 *    - POST /api/v1/rate/reviewers/[slug]/claim (5 / 600s)
 *    - POST /api/v1/rate/merchants/[id]/bait-report (10 / 86400s)
 * 2. Verifies `POST /api/v1/rate/requests/[id]/watch` guards `request.body`,
 *    `request.bodyUsed`, `body.getReader()`, and reader acquisition failures
 *    with structured HTTP 400 responses, while keeping mid-read transport
 *    throws propagating to sanitized HTTP 500 (matching `readBoundedJsonBody`
 *    and DOS/Rate#4083).
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import {
  BUSINESS_LISTING_MUTATION_RATE_LIMIT,
  BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
  BUSINESS_MUTATION_RATE_LIMIT,
  BUSINESS_MUTATION_WINDOW_SECONDS,
  BUSINESS_REVIEW_REPLY_RATE_LIMIT,
  BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
  resetBusinessesRateLimitersForTests,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import {
  PLACE_CLAIM_CREATE_RATE_LIMIT,
  PLACE_CLAIM_CREATE_WINDOW_SECONDS,
  PLACE_CLAIM_VERIFY_RATE_LIMIT,
  PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
  resetPlaceClaimsRateLimitersForTests,
  resetPlaceClaimsTestOverrides,
  setPlaceClaimsTestOverrides,
  type PlaceClaimsAdminClient,
} from '@/server/rate/place-claims';
import {
  REVIEW_REQUEST_CREATE_RATE_LIMIT,
  REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
  REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT,
  REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS,
  REVIEW_REQUEST_WATCH_RATE_LIMIT,
  REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
  resetReviewRequestsRateLimitersForTests,
  resetReviewRequestsTestOverrides,
  setReviewRequestsTestOverrides,
  type ReviewRequestsSchemaClient,
} from '@/server/rate/review-requests';
import {
  EXPERT_CLAIM_RATE_LIMIT,
  EXPERT_CLAIM_WINDOW_SECONDS,
  resetReviewerProfilesRateLimitersForTests,
  resetReviewerProfilesTestOverrides,
  setReviewerProfilesTestOverrides,
} from '@/server/rate/reviewer-profiles';
import type { AuthenticatedRateRequest } from '@/server/rate/request-auth';
import * as businessRoute from '../business/route';
import * as businessListingsRoute from '../business/listings/route';
import * as businessReplyRoute from '../business/reviews/[reviewId]/reply/route';
import * as baitReportRoute from '../merchants/[id]/bait-report/route';
import * as placeClaimRoute from '../places/[id]/claim/route';
import * as requestsRoute from '../requests/route';
import * as requestWatchRoute from '../requests/[id]/watch/route';
import * as myWatchesRoute from '../requests/my-watches/route';
import * as reviewerClaimRoute from '../reviewers/[slug]/claim/route';

process.env.NEXT_PUBLIC_SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'anon-test-key';

const USER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PLACE_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';
const REVIEW_ID = '33333333-3333-4333-8333-333333333333';
const REQUEST_ID = '44444444-4444-4444-8444-444444444444';
const MERCHANT_ID = '55555555-5555-4555-8555-555555555555';
const BUSINESS_ID = '66666666-6666-4666-8666-666666666666';
const LISTING_ID = '77777777-7777-4777-8777-777777777777';
const PROFILE_ID = '88888888-8888-4888-8888-888888888888';

function makeAuthOk(userId = USER_ID): AuthenticatedRateRequest {
  return {
    ok: true,
    userId,
    email: 'owner@example.com',
    user: {
      id: userId,
      email: 'owner@example.com',
      app_metadata: {},
      user_metadata: { display_name: 'Owner Tester' },
      aud: 'authenticated',
      is_anonymous: false,
      email_confirmed_at: '2025-01-01T00:00:00.000Z',
      created_at: '2025-01-01T00:00:00.000Z',
    } as unknown as AuthenticatedRateRequest['user'],
    rateClient: {} as AuthenticatedRateRequest['rateClient'],
  };
}

function assertPrivateNoStore(res: Response, label: string): void {
  const cc = (res.headers.get('cache-control') ?? '').toLowerCase();
  assert.ok(
    cc.includes('private') && cc.includes('no-store'),
    `${label}: expected Cache-Control private, no-store, got "${cc}"`
  );
}

function assertAllowedRateLimitHeaders(
  res: Response,
  expectedLimit: number,
  expectedRemaining: number,
  expectedWindowSeconds: number,
  label: string
): void {
  assert.equal(
    res.headers.get('ratelimit-limit'),
    String(expectedLimit),
    `${label}: RateLimit-Limit mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-remaining'),
    String(expectedRemaining),
    `${label}: RateLimit-Remaining mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-reset'),
    String(expectedWindowSeconds),
    `${label}: RateLimit-Reset mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    `${expectedLimit};w=${expectedWindowSeconds}`,
    `${label}: RateLimit-Policy mismatch`
  );
  const exposed = (
    res.headers.get('access-control-expose-headers') ?? ''
  ).toLowerCase();
  assert.ok(
    exposed.includes('ratelimit-limit'),
    `${label}: Access-Control-Expose-Headers must expose RateLimit-Limit`
  );
}

function assertThrottledRateLimitHeaders(
  res: Response,
  expectedLimit: number,
  expectedResetSeconds: number,
  label: string,
  expectedPolicy: string | null = null
): void {
  assert.equal(res.status, 429, `${label}: expected HTTP 429`);
  assertPrivateNoStore(res, label);
  assert.equal(
    res.headers.get('ratelimit-limit'),
    String(expectedLimit),
    `${label}: 429 RateLimit-Limit mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-remaining'),
    '0',
    `${label}: 429 RateLimit-Remaining must be 0`
  );
  assert.equal(
    res.headers.get('ratelimit-reset'),
    String(expectedResetSeconds),
    `${label}: 429 RateLimit-Reset mismatch`
  );
  assert.equal(
    res.headers.get('retry-after'),
    String(expectedResetSeconds),
    `${label}: 429 Retry-After mismatch`
  );
  assert.equal(
    res.headers.get('ratelimit-policy'),
    expectedPolicy,
    expectedPolicy === null
      ? `${label}: 429 must not leak default RateLimit-Policy`
      : `${label}: 429 RateLimit-Policy mismatch`
  );
  const exposed = (
    res.headers.get('access-control-expose-headers') ?? ''
  ).toLowerCase();
  assert.ok(
    exposed.includes('retry-after') && exposed.includes('ratelimit-limit'),
    `${label}: 429 Access-Control-Expose-Headers must expose Retry-After and RateLimit-Limit`
  );
  if (expectedPolicy !== null) {
    assert.ok(
      exposed.includes('ratelimit-policy'),
      `${label}: 429 Access-Control-Expose-Headers must expose RateLimit-Policy`
    );
  }
}

function makeSimpleReviewRequestsClient(): ReviewRequestsSchemaClient {
  let reqSeq = 0;
  let watching = false;
  let watcherCount = 1;
  const createdRequests = new Map<string, Record<string, unknown>>();
  createdRequests.set(REQUEST_ID, {
    id: REQUEST_ID,
    requester_profile_id: PROFILE_ID,
    item_id: null,
    requested_title: 'Test Request',
    source_url: null,
    category_slug: 'smartphones',
    question_note: null,
    bounty_rate: 0,
    watcher_count: 1,
    status: 'open',
    fulfilled_review_id: null,
    created_at: '2026-01-01T00:00:00.000Z',
  });

  const makeBuilder = (table: string) => {
    let mode: 'select' | 'insert' | 'delete' = 'select';
    let payload: Record<string, unknown> = {};
    const resolveResult = () => {
      if (table === 'reviewer_profile_bindings') {
        return { data: { profile_id: PROFILE_ID }, error: null, status: 200 };
      }
      if (table === 'review_requests') {
        if (mode === 'insert') {
          reqSeq += 1;
          const id = `99999999-9999-4999-8999-${String(reqSeq).padStart(12, '0')}`;
          const row = {
            id,
            requester_profile_id: PROFILE_ID,
            item_id: null,
            requested_title: String(payload.requested_title ?? 'Item'),
            source_url: null,
            category_slug: null,
            question_note: null,
            bounty_rate: 0,
            watcher_count: 1,
            status: 'open',
            fulfilled_review_id: null,
            created_at: '2026-01-01T00:00:00.000Z',
          };
          createdRequests.set(id, row);
          return { data: row, error: null, status: 201 };
        }
        return {
          data: {
            id: REQUEST_ID,
            status: 'open',
            watcher_count: watcherCount,
          },
          error: null,
          status: 200,
        };
      }
      if (table === 'review_request_watchers') {
        if (mode === 'insert') {
          watching = true;
          watcherCount = 2;
          return { data: { request_id: REQUEST_ID }, error: null, status: 201 };
        }
        if (mode === 'delete') {
          watching = false;
          watcherCount = 1;
          return { data: null, error: null, status: 200 };
        }
        return {
          data: watching ? [{ request_id: REQUEST_ID }] : [],
          error: null,
          status: 200,
        };
      }
      return { data: [], error: null, status: 200 };
    };

    const builder = {
      select() {
        return builder;
      },
      insert(values: Record<string, unknown>) {
        mode = 'insert';
        payload = values;
        return builder;
      },
      delete() {
        mode = 'delete';
        return builder;
      },
      eq() {
        return builder;
      },
      gt() {
        return builder;
      },
      in() {
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      async maybeSingle() {
        const res = resolveResult();
        if (table === 'review_request_watchers' && mode === 'select') {
          return {
            data: watching ? { request_id: REQUEST_ID } : null,
            error: null,
            status: 200,
          };
        }
        return res;
      },
      async single() {
        return resolveResult();
      },
      then<T1 = unknown, T2 = never>(
        onfulfilled?: ((value: unknown) => T1 | PromiseLike<T1>) | null,
        onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null
      ) {
        return Promise.resolve(resolveResult()).then(onfulfilled, onrejected);
      },
    };
    return builder;
  };

  return {
    from(table: string) {
      return makeBuilder(table);
    },
  } as unknown as ReviewRequestsSchemaClient;
}

function makeSimpleBusinessClient(
  listingStatus: 'draft' | 'approved' = 'approved'
): BusinessesClient {
  const now = '2026-01-01T00:00:00.000Z';
  const businessRow = {
    id: BUSINESS_ID,
    slug: 'acme-vn',
    name: 'Acme VN',
    legal_name: null,
    primary_type: 'brand',
    business_roles: ['brand'],
    country_code: 'VN',
    website_url: 'https://acme.vn',
    primary_domain: 'acme.vn',
    additional_domains: [],
    contact_email: 'hello@acme.vn',
    contact_phone: null,
    tax_id: null,
    logo_url: null,
    description: 'Verified brand',
    verification_status: 'verified',
    domain_verified_at: now,
    verified_at: now,
    created_at: now,
    updated_at: now,
  };
  const listingRow = {
    id: LISTING_ID,
    business_id: BUSINESS_ID,
    item_id: ITEM_ID,
    master_product_id: null,
    merchant_id: null,
    claim_id: null,
    listing_kind: 'product',
    relationship_role: 'brand_owner',
    title: 'Acme Phone',
    category_slug: 'smartphones',
    summary: 'Flagship smartphone',
    website_url: 'https://acme.vn/phone',
    address: null,
    province: null,
    price_vnd: 10_000_000,
    status: listingStatus,
    moderation_note: null,
    reviewed_at: now,
    created_at: now,
    updated_at: now,
  };
  const reviewRow = {
    id: REVIEW_ID,
    item_id: ITEM_ID,
    product_id: null,
    master_product_id: null,
    merchant_id: null,
    seller_reply: 'Thank you for your feedback!',
    seller_reply_at: now,
  };

  const makeTable = (table: string) => {
    let op: 'select' | 'insert' | 'update' | 'delete' = 'select';
    const resolveMany = () => {
      if (table === 'business_members') {
        return {
          data: [
            {
              business_id: BUSINESS_ID,
              user_id: USER_ID,
              role: 'owner',
              status: 'active',
            },
          ],
          error: null,
          status: 200,
        };
      }
      if (table === 'business_listings') {
        return { data: [listingRow], error: null, status: 200 };
      }
      if (table === 'businesses') {
        return { data: [businessRow], error: null, status: 200 };
      }
      return { data: [], error: null, status: 200 };
    };
    const resolveSingle = () => {
      if (table === 'business_members') {
        return {
          data: {
            business_id: BUSINESS_ID,
            user_id: USER_ID,
            role: 'owner',
            status: 'active',
          },
          error: null,
          status: 200,
        };
      }
      if (table === 'businesses') {
        if (op === 'select') {
          return { data: businessRow, error: null, status: 200 };
        }
        return {
          data: businessRow,
          error: null,
          status: op === 'insert' ? 201 : 200,
        };
      }
      if (table === 'business_listings') {
        return {
          data: listingRow,
          error: null,
          status: op === 'insert' ? 201 : 200,
        };
      }
      if (table === 'reviews') {
        return { data: reviewRow, error: null, status: 200 };
      }
      return { data: null, error: null, status: 200 };
    };

    const q = {
      select() {
        return q;
      },
      insert() {
        op = 'insert';
        return q;
      },
      update() {
        op = 'update';
        return q;
      },
      delete() {
        op = 'delete';
        return q;
      },
      eq() {
        return q;
      },
      neq() {
        return q;
      },
      in() {
        return q;
      },
      is() {
        return q;
      },
      or() {
        return q;
      },
      order() {
        return q;
      },
      limit() {
        return q;
      },
      range() {
        return q;
      },
      async maybeSingle() {
        if (table === 'businesses' && op === 'select') {
          return { data: businessRow, error: null, status: 200 };
        }
        return resolveSingle();
      },
      async single() {
        return resolveSingle();
      },
      then<T1 = unknown, T2 = never>(
        onfulfilled?: ((value: unknown) => T1 | PromiseLike<T1>) | null,
        onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null
      ) {
        return Promise.resolve(resolveMany()).then(onfulfilled, onrejected);
      },
    };
    return q;
  };

  return {
    schema() {
      return {
        from(table: string) {
          return makeTable(table);
        },
      };
    },
  } as unknown as BusinessesClient;
}

describe('Wave 126 RateLimit-Limit header parity across all 9 write/claim routes (DOS/Rate#5081)', () => {
  beforeEach(() => {
    resetBusinessesTestOverrides();
    resetBusinessesRateLimitersForTests();
    resetReviewRequestsTestOverrides();
    resetReviewRequestsRateLimitersForTests();
    resetPlaceClaimsTestOverrides();
    resetPlaceClaimsRateLimitersForTests();
    resetReviewerProfilesTestOverrides();
    resetReviewerProfilesRateLimitersForTests();
  });

  afterEach(() => {
    resetBusinessesTestOverrides();
    resetBusinessesRateLimitersForTests();
    resetReviewRequestsTestOverrides();
    resetReviewRequestsRateLimitersForTests();
    resetPlaceClaimsTestOverrides();
    resetPlaceClaimsRateLimitersForTests();
    resetReviewerProfilesTestOverrides();
    resetReviewerProfilesRateLimitersForTests();
  });

  it('1. POST & PATCH /api/v1/rate/business align RateLimit-Limit to 15/600s on allowed and 429', async () => {
    setBusinessesTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: makeSimpleBusinessClient(),
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      // First PATCH succeeds (200) with RateLimit-Limit: 15, Remaining: 14
      const patchOk = await businessRoute.PATCH(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            business_id: BUSINESS_ID,
            name: 'Acme VN Updated',
          }),
        })
      );
      assert.equal(patchOk.status, 200);
      assertAllowedRateLimitHeaders(
        patchOk,
        BUSINESS_MUTATION_RATE_LIMIT,
        BUSINESS_MUTATION_RATE_LIMIT - 1,
        BUSINESS_MUTATION_WINDOW_SECONDS,
        'business PATCH 200'
      );

      // Consume remaining 14 quota via POST (invalid body still consumes quota and emits aligned headers)
      for (let i = 2; i <= BUSINESS_MUTATION_RATE_LIMIT; i += 1) {
        const res = await businessRoute.POST(
          new NextRequest('https://rate.vn/api/v1/rate/business', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          })
        );
        assert.equal(res.status, 400);
        assertAllowedRateLimitHeaders(
          res,
          BUSINESS_MUTATION_RATE_LIMIT,
          BUSINESS_MUTATION_RATE_LIMIT - i,
          BUSINESS_MUTATION_WINDOW_SECONDS,
          `business POST allowed #${i}`
        );
      }

      // 16th call triggers 429 on both POST and PATCH with RateLimit-Limit: 15
      const throttledPost = await businessRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Acme' }),
        })
      );
      assertThrottledRateLimitHeaders(
        throttledPost,
        BUSINESS_MUTATION_RATE_LIMIT,
        BUSINESS_MUTATION_WINDOW_SECONDS,
        'business POST 429',
        `${BUSINESS_MUTATION_RATE_LIMIT};w=${BUSINESS_MUTATION_WINDOW_SECONDS}`
      );

      const throttledPatch = await businessRoute.PATCH(
        new NextRequest('https://rate.vn/api/v1/rate/business', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ business_id: BUSINESS_ID, name: 'Acme' }),
        })
      );
      assertThrottledRateLimitHeaders(
        throttledPatch,
        BUSINESS_MUTATION_RATE_LIMIT,
        BUSINESS_MUTATION_WINDOW_SECONDS,
        'business PATCH 429',
        `${BUSINESS_MUTATION_RATE_LIMIT};w=${BUSINESS_MUTATION_WINDOW_SECONDS}`
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it('2. POST & PATCH /api/v1/rate/business/listings align RateLimit-Limit to 30/600s on allowed and 429', async () => {
    setBusinessesTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: makeSimpleBusinessClient('draft'),
      revalidateTag: () => {},
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      const firstPost = await businessListingsRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            business_id: BUSINESS_ID,
            listing_kind: 'product',
            relationship_role: 'brand_owner',
            title: 'Acme Phone',
            category_slug: 'smartphones',
          }),
        })
      );
      assert.equal(firstPost.status, 201);
      assertAllowedRateLimitHeaders(
        firstPost,
        BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        BUSINESS_LISTING_MUTATION_RATE_LIMIT - 1,
        BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
        'business listings POST 201'
      );

      for (let i = 2; i <= BUSINESS_LISTING_MUTATION_RATE_LIMIT; i += 1) {
        const res = await businessListingsRoute.PATCH(
          new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              listing_id: LISTING_ID,
              title: `Acme Phone ${i}`,
            }),
          })
        );
        assert.equal(res.status, 200);
        assertAllowedRateLimitHeaders(
          res,
          BUSINESS_LISTING_MUTATION_RATE_LIMIT,
          BUSINESS_LISTING_MUTATION_RATE_LIMIT - i,
          BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
          `business listings PATCH 200 #${i}`
        );
      }

      const throttledPost = await businessListingsRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      );
      assertThrottledRateLimitHeaders(
        throttledPost,
        BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
        'business listings POST 429',
        `${BUSINESS_LISTING_MUTATION_RATE_LIMIT};w=${BUSINESS_LISTING_MUTATION_WINDOW_SECONDS}`
      );

      const throttledPatch = await businessListingsRoute.PATCH(
        new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
      );
      assertThrottledRateLimitHeaders(
        throttledPatch,
        BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
        'business listings PATCH 429',
        `${BUSINESS_LISTING_MUTATION_RATE_LIMIT};w=${BUSINESS_LISTING_MUTATION_WINDOW_SECONDS}`
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it('3. POST /api/v1/rate/business/reviews/[reviewId]/reply aligns RateLimit-Limit to 30/600s on allowed and 429', async () => {
    setBusinessesTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: makeSimpleBusinessClient('approved'),
      revalidateTag: () => {},
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 1; i <= BUSINESS_REVIEW_REPLY_RATE_LIMIT; i += 1) {
        const res = await businessReplyRoute.POST(
          new NextRequest(
            `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                business_id: BUSINESS_ID,
                seller_reply: 'Thank you for sharing your review with us!',
              }),
            }
          ),
          { params: Promise.resolve({ reviewId: REVIEW_ID }) }
        );
        assert.equal(res.status, 200);
        assertAllowedRateLimitHeaders(
          res,
          BUSINESS_REVIEW_REPLY_RATE_LIMIT,
          BUSINESS_REVIEW_REPLY_RATE_LIMIT - i,
          BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
          `business review reply POST 200 #${i}`
        );
      }

      const throttled = await businessReplyRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              business_id: BUSINESS_ID,
              seller_reply: 'One reply too many',
            }),
          }
        ),
        { params: Promise.resolve({ reviewId: REVIEW_ID }) }
      );
      assertThrottledRateLimitHeaders(
        throttled,
        BUSINESS_REVIEW_REPLY_RATE_LIMIT,
        BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
        'business review reply POST 429',
        `${BUSINESS_REVIEW_REPLY_RATE_LIMIT};w=${BUSINESS_REVIEW_REPLY_WINDOW_SECONDS}`
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it('4. POST /api/v1/rate/requests aligns RateLimit-Limit to 10/600s on 201 and 429 while GET stays 120', async () => {
    const client = makeSimpleReviewRequestsClient();
    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: client,
      readClient: client,
    });

    const getRes = await requestsRoute.GET(
      new NextRequest('https://rate.vn/api/v1/rate/requests')
    );
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('ratelimit-limit'), '120');

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 1; i <= REVIEW_REQUEST_CREATE_RATE_LIMIT; i += 1) {
        const res = await requestsRoute.POST(
          new NextRequest('https://rate.vn/api/v1/rate/requests', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ requested_title: `Review target ${i}` }),
          })
        );
        assert.equal(res.status, 201);
        assertAllowedRateLimitHeaders(
          res,
          REVIEW_REQUEST_CREATE_RATE_LIMIT,
          REVIEW_REQUEST_CREATE_RATE_LIMIT - i,
          REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
          `requests POST 201 #${i}`
        );
      }

      const throttled = await requestsRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/requests', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requested_title: 'Excess request' }),
        })
      );
      assertThrottledRateLimitHeaders(
        throttled,
        REVIEW_REQUEST_CREATE_RATE_LIMIT,
        REVIEW_REQUEST_CREATE_WINDOW_SECONDS,
        'requests POST 429',
        `${REVIEW_REQUEST_CREATE_RATE_LIMIT};w=${REVIEW_REQUEST_CREATE_WINDOW_SECONDS}`
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it('5. POST /api/v1/rate/requests/[id]/watch aligns RateLimit-Limit to 30/60s on 200 and 429', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: makeSimpleReviewRequestsClient(),
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 1; i <= REVIEW_REQUEST_WATCH_RATE_LIMIT; i += 1) {
        const res = await requestWatchRoute.POST(
          new NextRequest(
            `https://rate.vn/api/v1/rate/requests/${REQUEST_ID}/watch`,
            { method: 'POST' }
          ),
          { params: Promise.resolve({ id: REQUEST_ID }) }
        );
        assert.equal(res.status, 200);
        assertAllowedRateLimitHeaders(
          res,
          REVIEW_REQUEST_WATCH_RATE_LIMIT,
          REVIEW_REQUEST_WATCH_RATE_LIMIT - i,
          REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
          `requests watch POST 200 #${i}`
        );
      }

      const throttled = await requestWatchRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/requests/${REQUEST_ID}/watch`,
          { method: 'POST' }
        ),
        { params: Promise.resolve({ id: REQUEST_ID }) }
      );
      assertThrottledRateLimitHeaders(
        throttled,
        REVIEW_REQUEST_WATCH_RATE_LIMIT,
        REVIEW_REQUEST_WATCH_WINDOW_SECONDS,
        'requests watch POST 429',
        `${REVIEW_REQUEST_WATCH_RATE_LIMIT};w=${REVIEW_REQUEST_WATCH_WINDOW_SECONDS}`
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it('6. POST /api/v1/rate/requests/my-watches aligns RateLimit-Limit to 60/60s on 200 and 429', async () => {
    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: makeSimpleReviewRequestsClient(),
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 1; i <= REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT; i += 1) {
        const res = await myWatchesRoute.POST(
          new NextRequest('https://rate.vn/api/v1/rate/requests/my-watches', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [REQUEST_ID] }),
          })
        );
        assert.equal(res.status, 200);
        assertAllowedRateLimitHeaders(
          res,
          REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT,
          REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT - i,
          REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS,
          `requests my-watches POST 200 #${i}`
        );
      }

      const throttled = await myWatchesRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/requests/my-watches', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: [REQUEST_ID] }),
        })
      );
      assertThrottledRateLimitHeaders(
        throttled,
        REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT,
        REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS,
        'requests my-watches POST 429',
        `${REVIEW_REQUEST_MY_WATCHES_RATE_LIMIT};w=${REVIEW_REQUEST_MY_WATCHES_WINDOW_SECONDS}`
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it('7. POST (10/600s) & PATCH (15/600s) /api/v1/rate/places/[id]/claim align RateLimit-Limit on allowed and 429', async () => {
    const placeClaimStub = {
      schema() {
        return {
          from(table: string) {
            let op: 'select' | 'insert' | 'update' = 'select';
            const q = {
              select() {
                return q;
              },
              insert() {
                op = 'insert';
                return q;
              },
              update() {
                op = 'update';
                return q;
              },
              eq() {
                return q;
              },
              in() {
                return q;
              },
              order() {
                return q;
              },
              limit() {
                return q;
              },
              async maybeSingle() {
                if (table === 'master_products') {
                  return {
                    data: { id: PLACE_ID, item_id: ITEM_ID },
                    error: null,
                    status: 200,
                  };
                }
                if (table === 'place_details') {
                  return {
                    data: { master_id: PLACE_ID, website: 'https://acme.vn' },
                    error: null,
                    status: 200,
                  };
                }
                if (table === 'business_claims') {
                  if (op === 'insert') {
                    return {
                      data: {
                        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
                        item_id: ITEM_ID,
                        merchant_id: null,
                        claimant_user_id: USER_ID,
                        business_email: 'owner@acme.vn',
                        verification_method: 'manual_docs',
                        status: 'pending',
                        verified_at: null,
                        revoked_at: null,
                        reviewed_by: null,
                        metadata: null,
                        created_at: '2026-01-01T00:00:00.000Z',
                        updated_at: '2026-01-01T00:00:00.000Z',
                      },
                      error: null,
                      status: 201,
                    };
                  }
                  return { data: null, error: null, status: 200 };
                }
                return { data: null, error: null, status: 200 };
              },
              async single() {
                return q.maybeSingle();
              },
              then<T1 = unknown, T2 = never>(
                onfulfilled?: ((value: unknown) => T1 | PromiseLike<T1>) | null,
                onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null
              ) {
                return Promise.resolve({
                  data: [],
                  error: null,
                  status: 200,
                }).then(onfulfilled, onrejected);
              },
            };
            return q;
          },
        };
      },
    } as unknown as PlaceClaimsAdminClient;

    setPlaceClaimsTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: placeClaimStub,
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 1; i <= PLACE_CLAIM_CREATE_RATE_LIMIT; i += 1) {
        const res = await placeClaimRoute.POST(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                verification_method: 'manual_docs',
                business_email: 'owner@acme.vn',
              }),
            }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(res.status, 201);
        assertAllowedRateLimitHeaders(
          res,
          PLACE_CLAIM_CREATE_RATE_LIMIT,
          PLACE_CLAIM_CREATE_RATE_LIMIT - i,
          PLACE_CLAIM_CREATE_WINDOW_SECONDS,
          `places claim POST 201 #${i}`
        );
      }

      const throttledPost = await placeClaimRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              verification_method: 'manual_docs',
              business_email: 'owner@acme.vn',
            }),
          }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      assertThrottledRateLimitHeaders(
        throttledPost,
        PLACE_CLAIM_CREATE_RATE_LIMIT,
        PLACE_CLAIM_CREATE_WINDOW_SECONDS,
        'places claim POST 429',
        `${PLACE_CLAIM_CREATE_RATE_LIMIT};w=${PLACE_CLAIM_CREATE_WINDOW_SECONDS}`
      );

      for (let i = 1; i <= PLACE_CLAIM_VERIFY_RATE_LIMIT; i += 1) {
        const res = await placeClaimRoute.PATCH(
          new NextRequest(
            `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
            { method: 'PATCH' }
          ),
          { params: Promise.resolve({ id: PLACE_ID }) }
        );
        assert.equal(res.status, 404);
        assertAllowedRateLimitHeaders(
          res,
          PLACE_CLAIM_VERIFY_RATE_LIMIT,
          PLACE_CLAIM_VERIFY_RATE_LIMIT - i,
          PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
          `places claim PATCH allowed #${i}`
        );
      }

      const throttledPatch = await placeClaimRoute.PATCH(
        new NextRequest(
          `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
          { method: 'PATCH' }
        ),
        { params: Promise.resolve({ id: PLACE_ID }) }
      );
      assertThrottledRateLimitHeaders(
        throttledPatch,
        PLACE_CLAIM_VERIFY_RATE_LIMIT,
        PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
        'places claim PATCH 429',
        `${PLACE_CLAIM_VERIFY_RATE_LIMIT};w=${PLACE_CLAIM_VERIFY_WINDOW_SECONDS}`
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it('8. POST /api/v1/rate/reviewers/[slug]/claim aligns RateLimit-Limit to 5/600s on allowed and 429', async () => {
    const expertSourceRow = {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      slug: 'rtings',
      name: 'RTINGS',
      domain: 'rtings.com',
      source_kind: 'lab_benchmark',
      is_active: true,
    };
    const expertStub = {
      from(table: string) {
        const q = {
          select() {
            return q;
          },
          insert() {
            return q;
          },
          eq() {
            return q;
          },
          in() {
            return q;
          },
          order() {
            return q;
          },
          limit() {
            return q;
          },
          range() {
            return q;
          },
          async maybeSingle() {
            if (table === 'expert_sources') {
              return {
                data: expertSourceRow,
                error: null,
                status: 200,
              };
            }
            if (table === 'reviewer_profiles') {
              return { data: null, error: null, status: 200 };
            }
            return { data: null, error: null, status: 200 };
          },
          async single() {
            return {
              data: {
                id: 'claim-1',
                claimant_user_id: USER_ID,
                profile_slug: 'rtings',
                expert_source_id: expertSourceRow.id,
                method: 'email_domain',
                verification_target: 'editor@rtings.com',
                note: null,
                status: 'pending',
                created_at: '2026-01-01T00:00:00.000Z',
              },
              error: null,
              status: 201,
            };
          },
          then<T1 = unknown, T2 = never>(
            onfulfilled?: ((value: unknown) => T1 | PromiseLike<T1>) | null,
            onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null
          ) {
            const data = table === 'expert_sources' ? [expertSourceRow] : [];
            return Promise.resolve({
              data,
              error: null,
              status: 200,
            }).then(onfulfilled, onrejected);
          },
        };
        return q;
      },
    };

    setReviewerProfilesTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: expertStub,
      publicClient: expertStub,
      claimEnabled: true,
    });

    const originalNow = Date.now;
    const pinnedNow = originalNow();
    Date.now = () => pinnedNow;
    try {
      for (let i = 1; i <= EXPERT_CLAIM_RATE_LIMIT; i += 1) {
        const res = await reviewerClaimRoute.POST(
          new NextRequest(
            'https://rate.vn/api/v1/rate/reviewers/rtings/claim',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                method: 'email_domain',
                contactEmail: 'editor@rtings.com',
              }),
            }
          ),
          { params: Promise.resolve({ slug: 'rtings' }) }
        );
        assert.equal(res.status, 200);
        assertAllowedRateLimitHeaders(
          res,
          EXPERT_CLAIM_RATE_LIMIT,
          EXPERT_CLAIM_RATE_LIMIT - i,
          EXPERT_CLAIM_WINDOW_SECONDS,
          `reviewers claim POST 200 #${i}`
        );
      }

      const throttled = await reviewerClaimRoute.POST(
        new NextRequest('https://rate.vn/api/v1/rate/reviewers/rtings/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            method: 'email_domain',
            contactEmail: 'editor@rtings.com',
          }),
        }),
        { params: Promise.resolve({ slug: 'rtings' }) }
      );
      assertThrottledRateLimitHeaders(
        throttled,
        EXPERT_CLAIM_RATE_LIMIT,
        EXPERT_CLAIM_WINDOW_SECONDS,
        'reviewers claim POST 429',
        `${EXPERT_CLAIM_RATE_LIMIT};w=${EXPERT_CLAIM_WINDOW_SECONDS}`
      );
    } finally {
      Date.now = originalNow;
    }
  });

  it('9. POST /api/v1/rate/merchants/[id]/bait-report aligns RateLimit-Limit to 10/86400s on 200 and DB 54000 429', async () => {
    const originalFetch = globalThis.fetch;
    let simulateRateLimit54000 = false;

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/auth/v1/user')) {
        return new Response(
          JSON.stringify({
            id: USER_ID,
            email: 'buyer@example.com',
            is_anonymous: false,
            email_confirmed_at: '2025-01-01T00:00:00.000Z',
            created_at: '2025-01-01T00:00:00.000Z',
            aud: 'authenticated',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/rest/v1/merchant_bait_reports')) {
        if (method === 'GET') {
          return new Response(JSON.stringify(null), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (simulateRateLimit54000) {
          return new Response(
            JSON.stringify({
              code: '54000',
              message: 'daily merchant bait report limit exceeded',
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({
            id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
            merchant_id: MERCHANT_ID,
            product_id: null,
            reason: 'messaged_out_of_stock',
            listed_price_vnd: 5_000_000,
            quoted_price_vnd: null,
            status: 'active',
            updated_at: '2026-01-01T00:00:00.000Z',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof globalThis.fetch;

    try {
      const okRes = await baitReportRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/merchants/${MERCHANT_ID}/bait-report`,
          {
            method: 'POST',
            headers: {
              Origin: 'https://rate.vn',
              Authorization: 'Bearer test-valid-token',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              reason: 'messaged_out_of_stock',
              listedPriceVnd: 5_000_000,
            }),
          }
        ),
        { params: Promise.resolve({ id: MERCHANT_ID }) }
      );
      assert.equal(okRes.status, 200);
      assertPrivateNoStore(okRes, 'bait-report POST 200');
      assertAllowedRateLimitHeaders(
        okRes,
        10,
        10,
        86_400,
        'bait-report POST 200'
      );

      simulateRateLimit54000 = true;
      const throttledRes = await baitReportRoute.POST(
        new NextRequest(
          `https://rate.vn/api/v1/rate/merchants/${MERCHANT_ID}/bait-report`,
          {
            method: 'POST',
            headers: {
              Origin: 'https://rate.vn',
              Authorization: 'Bearer test-valid-token',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              reason: 'messaged_out_of_stock',
              listedPriceVnd: 5_000_000,
            }),
          }
        ),
        { params: Promise.resolve({ id: MERCHANT_ID }) }
      );
      assertThrottledRateLimitHeaders(
        throttledRes,
        10,
        86_400,
        'bait-report POST 429',
        '10;w=86400'
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('10. Real unauthenticated 401 responses on business, listings, reply, and place-claim routes preserve endpoint caps instead of leaking 120;w=60', async () => {
    const cases: Array<{
      label: string;
      expectedLimit: number;
      expectedWindow: number;
      run: () => Promise<Response>;
    }> = [
      {
        label: 'business POST 401',
        expectedLimit: BUSINESS_MUTATION_RATE_LIMIT,
        expectedWindow: BUSINESS_MUTATION_WINDOW_SECONDS,
        run: () =>
          businessRoute.POST(
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'POST',
              headers: { Origin: 'https://rate.vn' },
            })
          ),
      },
      {
        label: 'business PATCH 401',
        expectedLimit: BUSINESS_MUTATION_RATE_LIMIT,
        expectedWindow: BUSINESS_MUTATION_WINDOW_SECONDS,
        run: () =>
          businessRoute.PATCH(
            new NextRequest('https://rate.vn/api/v1/rate/business', {
              method: 'PATCH',
              headers: { Origin: 'https://rate.vn' },
            })
          ),
      },
      {
        label: 'business listings POST 401',
        expectedLimit: BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        expectedWindow: BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
        run: () =>
          businessListingsRoute.POST(
            new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
              method: 'POST',
              headers: { Origin: 'https://rate.vn' },
            })
          ),
      },
      {
        label: 'business listings PATCH 401',
        expectedLimit: BUSINESS_LISTING_MUTATION_RATE_LIMIT,
        expectedWindow: BUSINESS_LISTING_MUTATION_WINDOW_SECONDS,
        run: () =>
          businessListingsRoute.PATCH(
            new NextRequest('https://rate.vn/api/v1/rate/business/listings', {
              method: 'PATCH',
              headers: { Origin: 'https://rate.vn' },
            })
          ),
      },
      {
        label: 'business review reply POST 401',
        expectedLimit: BUSINESS_REVIEW_REPLY_RATE_LIMIT,
        expectedWindow: BUSINESS_REVIEW_REPLY_WINDOW_SECONDS,
        run: () =>
          businessReplyRoute.POST(
            new NextRequest(
              `https://rate.vn/api/v1/rate/business/reviews/${REVIEW_ID}/reply`,
              {
                method: 'POST',
                headers: { Origin: 'https://rate.vn' },
              }
            ),
            { params: Promise.resolve({ reviewId: REVIEW_ID }) }
          ),
      },
      {
        label: 'places claim POST 401',
        expectedLimit: PLACE_CLAIM_CREATE_RATE_LIMIT,
        expectedWindow: PLACE_CLAIM_CREATE_WINDOW_SECONDS,
        run: () =>
          placeClaimRoute.POST(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
              {
                method: 'POST',
                headers: { Origin: 'https://rate.vn' },
              }
            ),
            { params: Promise.resolve({ id: PLACE_ID }) }
          ),
      },
      {
        label: 'places claim PATCH 401',
        expectedLimit: PLACE_CLAIM_VERIFY_RATE_LIMIT,
        expectedWindow: PLACE_CLAIM_VERIFY_WINDOW_SECONDS,
        run: () =>
          placeClaimRoute.PATCH(
            new NextRequest(
              `https://rate.vn/api/v1/rate/places/${PLACE_ID}/claim`,
              {
                method: 'PATCH',
                headers: { Origin: 'https://rate.vn' },
              }
            ),
            { params: Promise.resolve({ id: PLACE_ID }) }
          ),
      },
    ];

    for (const c of cases) {
      const res = await c.run();
      assert.equal(res.status, 401, `${c.label}: expected HTTP 401`);
      assertPrivateNoStore(res, c.label);
      assertAllowedRateLimitHeaders(
        res,
        c.expectedLimit,
        c.expectedLimit,
        c.expectedWindow,
        c.label
      );
    }
  });
});

describe('Wave 126 watch body reader stream acquisition & transport guards (DOS/Rate#5081)', () => {
  beforeEach(() => {
    resetReviewRequestsTestOverrides();
    resetReviewRequestsRateLimitersForTests();
    setReviewRequestsTestOverrides({
      authenticate: async () => makeAuthOk(),
      adminClient: makeSimpleReviewRequestsClient(),
    });
  });

  afterEach(() => {
    resetReviewRequestsTestOverrides();
    resetReviewRequestsRateLimitersForTests();
  });

  it('returns structured HTTP 400 with RateLimit-Limit: 30 on locked ReadableStream (getReader throws TypeError)', async () => {
    const req = new NextRequest(
      `https://rate.vn/api/v1/rate/requests/${REQUEST_ID}/watch`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ watch: false }),
      }
    );
    const heldReader = req.body!.getReader();
    try {
      const res = await requestWatchRoute.POST(req, {
        params: Promise.resolve({ id: REQUEST_ID }),
      });
      assert.equal(res.status, 400);
      assertPrivateNoStore(res, 'watch locked stream 400');
      assert.equal(res.headers.get('ratelimit-limit'), '30');
      const json = (await res.json()) as { ok: boolean; error: string };
      assert.equal(json.ok, false);
      assert.equal(json.error, 'Invalid request body.');
    } finally {
      heldReader.releaseLock();
      await req.body?.cancel().catch(() => {});
    }
  });

  it('returns structured HTTP 400 on already-disturbed Request (bodyUsed === true) instead of treating it as empty toggle', async () => {
    const req = new NextRequest(
      `https://rate.vn/api/v1/rate/requests/${REQUEST_ID}/watch`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ watch: false }),
      }
    );
    // Consume the request body first so req.bodyUsed becomes true.
    assert.equal(await req.text(), '{"watch":false}');
    assert.equal(req.bodyUsed, true);

    const res = await requestWatchRoute.POST(req, {
      params: Promise.resolve({ id: REQUEST_ID }),
    });
    assert.equal(res.status, 400);
    assertPrivateNoStore(res, 'watch disturbed stream 400');
    assert.equal(res.headers.get('ratelimit-limit'), '30');
    const json = (await res.json()) as { ok: boolean; error: string };
    assert.equal(json.ok, false);
  });

  it('returns structured HTTP 400 when request.body getter, bodyUsed getter, getReader(), or malformed reader fails', async () => {
    let malformedCancelCalled = false;
    let malformedReleaseCalled = false;

    const badRequests: Array<{ label: string; req: NextRequest }> = [
      {
        label: 'throwing request.body getter',
        req: {
          headers: new Headers(),
          bodyUsed: false,
          get body() {
            throw new TypeError('body getter boom');
          },
        } as unknown as NextRequest,
      },
      {
        label: 'throwing request.bodyUsed getter',
        req: {
          headers: new Headers(),
          get bodyUsed() {
            throw new TypeError('bodyUsed getter boom');
          },
          body: null,
        } as unknown as NextRequest,
      },
      {
        label: 'throwing headers.get(content-length)',
        req: {
          headers: {
            get() {
              throw new TypeError('headers.get boom');
            },
          },
          bodyUsed: false,
          body: null,
        } as unknown as NextRequest,
      },
      {
        label: 'non-callable body.getReader',
        req: {
          headers: new Headers(),
          bodyUsed: false,
          body: { getReader: 'not-a-function' },
        } as unknown as NextRequest,
      },
      {
        label: 'throwing body.getReader()',
        req: {
          headers: new Headers(),
          bodyUsed: false,
          body: {
            getReader() {
              throw new TypeError('ReadableStream is locked');
            },
          },
        } as unknown as NextRequest,
      },
      {
        label: 'malformed reader without read()',
        req: {
          headers: new Headers(),
          bodyUsed: false,
          body: {
            getReader() {
              return {
                cancel() {
                  malformedCancelCalled = true;
                  return Promise.resolve();
                },
                releaseLock() {
                  malformedReleaseCalled = true;
                },
              };
            },
          },
        } as unknown as NextRequest,
      },
      {
        label: 'throwing reader.read getter',
        req: {
          headers: new Headers(),
          bodyUsed: false,
          body: {
            getReader() {
              return {
                get read() {
                  throw new TypeError('read getter boom');
                },
                cancel() {
                  malformedCancelCalled = true;
                  return Promise.resolve();
                },
                releaseLock() {
                  malformedReleaseCalled = true;
                },
              };
            },
          },
        } as unknown as NextRequest,
      },
      {
        label: 'null body without callable text()',
        req: {
          headers: {
            get() {
              return undefined as unknown as string | null;
            },
          },
          bodyUsed: false,
          body: null,
          text: undefined,
        } as unknown as NextRequest,
      },
    ];

    for (const { label, req } of badRequests) {
      const res = await requestWatchRoute.POST(req, {
        params: Promise.resolve({ id: REQUEST_ID }),
      });
      assert.equal(res.status, 400, `${label}: expected HTTP 400`);
      assertPrivateNoStore(res, label);
      assert.equal(
        res.headers.get('ratelimit-limit'),
        '30',
        `${label}: expected RateLimit-Limit: 30`
      );
      const json = (await res.json()) as { ok: boolean; error: string };
      assert.equal(json.ok, false, `${label}: expected ok=false`);
    }

    assert.equal(
      malformedCancelCalled,
      true,
      'malformed reader cancel() should be invoked best-effort'
    );
    assert.equal(
      malformedReleaseCalled,
      true,
      'malformed reader releaseLock() should be invoked best-effort'
    );
  });

  it('propagates mid-read reader.read() and fallback request.text() transport errors to sanitized HTTP 500 (Option A / #4083 parity)', async () => {
    let cancelCalled = false;
    const midReadThrowReq = {
      headers: new Headers({ 'Content-Type': 'application/json' }),
      bodyUsed: false,
      body: {
        getReader() {
          return {
            async read() {
              throw new Error('ECONNRESET internal-secret-stream-failure');
            },
            async cancel() {
              cancelCalled = true;
            },
          };
        },
      },
    } as unknown as NextRequest;

    const streamRes = await requestWatchRoute.POST(midReadThrowReq, {
      params: Promise.resolve({ id: REQUEST_ID }),
    });
    assert.equal(streamRes.status, 500);
    assertPrivateNoStore(streamRes, 'watch mid-read transport error 500');
    assert.equal(streamRes.headers.get('ratelimit-limit'), '30');
    const streamText = await streamRes.text();
    assert.equal(streamText.includes('internal-secret-stream-failure'), false);
    assert.deepEqual(JSON.parse(streamText), {
      ok: false,
      error: 'Internal server error',
      code: 'INTERNAL_ERROR',
    });
    assert.equal(cancelCalled, true);

    const textThrowReq = {
      headers: new Headers(),
      bodyUsed: false,
      body: null,
      async text() {
        throw new Error('ECONNRESET internal-secret-text-failure');
      },
    } as unknown as NextRequest;

    const textRes = await requestWatchRoute.POST(textThrowReq, {
      params: Promise.resolve({ id: REQUEST_ID }),
    });
    assert.equal(textRes.status, 500);
    assertPrivateNoStore(textRes, 'watch text() transport error 500');
    assert.equal(textRes.headers.get('ratelimit-limit'), '30');
    const textBody = await textRes.text();
    assert.equal(textBody.includes('internal-secret-text-failure'), false);
    assert.deepEqual(JSON.parse(textBody), {
      ok: false,
      error: 'Internal server error',
      code: 'INTERNAL_ERROR',
    });
  });
});
