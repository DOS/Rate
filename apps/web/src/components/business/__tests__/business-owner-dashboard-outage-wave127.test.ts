import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  BusinessWorkspaceRecoveryCard,
  executeBusinessListingsFetch,
  parseBusinessMutationResponse,
  readJsonPayloadSafely,
  resolveBusinessWorkspaceResponse,
  resolveBusinessWorkspaceStateTransition,
  type BusinessDashboardAuthState,
  type BusinessWorkspaceApiPayload,
} from '../BusinessOwnerDashboard';
import type {
  OwnerBusinessListing,
  OwnerBusinessReviewItem,
  OwnerBusinessSummary,
  OwnerLegacyClaim,
} from '@/lib/business-directory';

const here = dirname(fileURLToPath(import.meta.url));
const dashboardPath = join(here, '..', 'BusinessOwnerDashboard.tsx');

const SAMPLE_BUSINESS: OwnerBusinessSummary = {
  id: '11111111-1111-4111-8111-111111115093',
  slug: 'cellphones-com-vn',
  name: 'CellphoneS Vietnam',
  legal_name: 'Cong ty TNHH Dieu Phuc',
  primary_type: 'seller',
  business_roles: ['seller', 'service_provider'],
  country_code: 'VN',
  website_url: 'https://cellphones.com.vn',
  primary_domain: 'cellphones.com.vn',
  additional_domains: [],
  logo_url: null,
  description: 'Authorized electronics retailer.',
  contact_email: 'support@cellphones.com.vn',
  contact_phone: '18002097',
  tax_id: '0316172372',
  verification_status: 'verified',
  domain_verified_at: '2026-12-01T00:00:00.000Z',
  verified_at: '2026-12-01T00:00:00.000Z',
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-01T00:00:00.000Z',
  member_role: 'owner',
  listing_counts: {
    total: 3,
    draft: 1,
    pending_review: 0,
    approved: 2,
    rejected: 0,
    archived: 0,
  },
};

const SAMPLE_CLAIM: OwnerLegacyClaim = {
  id: '22222222-2222-4222-8222-222222225093',
  item_id: '33333333-3333-4333-8333-333333335093',
  merchant_id: null,
  item_slug: 'cellphones-hcm',
  item_name: 'CellphoneS HCM',
  item_category_slug: 'electronics-stores',
  public_href: '/electronics-stores/cellphones-hcm',
  business_id: SAMPLE_BUSINESS.id,
  business_email: 'owner@cellphones.com.vn',
  verification_method: 'email_domain',
  status: 'verified',
  created_at: '2026-12-01T00:00:00.000Z',
  verified_at: '2026-12-01T00:00:00.000Z',
};

const SAMPLE_REVIEW: OwnerBusinessReviewItem = {
  id: '44444444-4444-4444-8444-444444445093',
  business_id: SAMPLE_BUSINESS.id,
  listing_id: '55555555-5555-4555-8555-555555555093',
  item_id: SAMPLE_CLAIM.item_id,
  item_name: SAMPLE_CLAIM.item_name,
  public_href: SAMPLE_CLAIM.public_href,
  author_name: 'Minh Anh',
  rating_star: 5,
  comment: 'Fast warranty turnaround.',
  seller_reply: null,
  seller_reply_at: null,
  created_at: '2026-12-10T00:00:00.000Z',
};

const SAMPLE_LISTING_A: OwnerBusinessListing = {
  id: '55555555-5555-4555-8555-555555555093',
  business_id: SAMPLE_BUSINESS.id,
  item_id: SAMPLE_CLAIM.item_id,
  master_product_id: null,
  merchant_id: null,
  claim_id: null,
  listing_kind: 'product',
  relationship_role: 'seller',
  title: 'iPhone 16 Pro Max 256GB',
  category_slug: 'smartphones',
  summary: 'Official VN/A stock.',
  website_url: 'https://cellphones.com.vn/iphone-16-pro-max',
  address: null,
  province: 'Ho Chi Minh City',
  price_vnd: 33990000,
  status: 'approved',
  moderation_note: null,
  reviewed_at: '2026-12-02T00:00:00.000Z',
  item_slug: 'iphone-16-pro-max-256gb',
  item_name: 'iPhone 16 Pro Max 256GB',
  item_entity_type: 'product',
  item_category_slug: 'smartphones',
  item_thumbnail: null,
  average_rating: 4.8,
  user_rating_weighted: 4.8,
  authentic_review_count: 12,
  total_reviews: 12,
  min_price: 33990000,
  public_href: '/smartphones/iphone-16-pro-max-256gb',
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:00.000Z',
};

const SAMPLE_LISTING_B: OwnerBusinessListing = {
  ...SAMPLE_LISTING_A,
  id: '66666666-6666-4666-8666-666666665093',
  business_id: '77777777-7777-4777-8777-777777775093',
  title: 'Galaxy S26 Ultra 512GB',
  status: 'draft',
};

function createTrackedMockResponse(options: {
  readonly status: number;
  readonly ok: boolean;
  readonly contentType?: string | null;
  readonly jsonValue?: unknown;
  readonly jsonError?: Error;
}) {
  let cancelCalls = 0;
  let jsonCalls = 0;
  const response = {
    status: options.status,
    ok: options.ok,
    headers: {
      get(name: string) {
        if (name.toLowerCase() === 'content-type') {
          return options.contentType ?? null;
        }
        return null;
      },
    },
    body: {
      cancel() {
        cancelCalls += 1;
        return Promise.resolve();
      },
    },
    async json() {
      jsonCalls += 1;
      if (options.jsonError) {
        throw options.jsonError;
      }
      return options.jsonValue;
    },
  } as unknown as Response;

  return {
    response,
    getCancelCalls: () => cancelCalls,
    getJsonCalls: () => jsonCalls,
  };
}

describe('BusinessOwnerDashboard outage, 401, and listing fetch hardening (DOS/Rate#5093)', () => {
  it('preserves resolveBusinessWorkspaceResponse contract for 401, truncation, 503, error, and reviews_degraded', () => {
    assert.deepEqual(resolveBusinessWorkspaceResponse(401, false, null), {
      kind: 'unauthenticated',
    });
    assert.deepEqual(
      resolveBusinessWorkspaceResponse(503, false, {
        ok: false,
        code: 'BUSINESS_LISTINGS_TRUNCATED',
      }),
      { kind: 'listings_truncated' }
    );
    assert.deepEqual(
      resolveBusinessWorkspaceResponse(503, false, {
        ok: false,
        code: 'WORKSPACE_MEMBERSHIPS_TRUNCATED',
      }),
      { kind: 'memberships_truncated' }
    );
    assert.deepEqual(resolveBusinessWorkspaceResponse(503, false, null), {
      kind: 'schema_unavailable',
    });
    assert.deepEqual(resolveBusinessWorkspaceResponse(500, false, null), {
      kind: 'error',
      status: 500,
      payload: null,
    });
    assert.deepEqual(resolveBusinessWorkspaceResponse(200, true, null), {
      kind: 'error',
      status: 200,
      payload: null,
    });

    const payload: BusinessWorkspaceApiPayload = {
      ok: true,
      data: {
        businesses: [SAMPLE_BUSINESS],
        legacy_claims: [SAMPLE_CLAIM],
        reviews: [SAMPLE_REVIEW],
        reviews_degraded: true,
      },
    };
    const okOutcome = resolveBusinessWorkspaceResponse(200, true, payload);
    assert.equal(okOutcome.kind, 'authenticated');
    if (okOutcome.kind === 'authenticated') {
      assert.equal(okOutcome.businesses.length, 1);
      assert.equal(okOutcome.legacyClaims.length, 1);
      assert.equal(okOutcome.reviews.length, 1);
      assert.equal(okOutcome.reviewsDegraded, true);
    }
  });

  it('transitions initial-load errors and network throws to retryable load_error instead of false empty authenticated onboarding', () => {
    const serverErrorOutcome = resolveBusinessWorkspaceResponse(500, false, {
      ok: false,
      error: 'Database timeout',
      code: 'INTERNAL_ERROR',
    });
    const malformedJsonOutcome = resolveBusinessWorkspaceResponse(
      200,
      true,
      null
    );

    for (const initialState of [
      'loading',
      'load_error',
      'schema_unavailable',
    ] as readonly BusinessDashboardAuthState[]) {
      const serverErrTransition = resolveBusinessWorkspaceStateTransition(
        initialState,
        {
          kind: 'response',
          outcome: serverErrorOutcome,
          errorMessage: 'Database timeout',
        }
      );
      assert.equal(serverErrTransition.nextAuthState, 'load_error');
      assert.equal(serverErrTransition.preserveWorkspaceData, false);
      if (serverErrTransition.nextAuthState === 'load_error') {
        assert.equal(serverErrTransition.loadErrorMessage, 'Database timeout');
        assert.equal(serverErrTransition.reviewsDegraded, false);
      }

      const malformedTransition = resolveBusinessWorkspaceStateTransition(
        initialState,
        {
          kind: 'response',
          outcome: malformedJsonOutcome,
          errorMessage: 'Could not complete the request.',
        }
      );
      assert.equal(malformedTransition.nextAuthState, 'load_error');
      assert.equal(malformedTransition.preserveWorkspaceData, false);

      const networkTransition = resolveBusinessWorkspaceStateTransition(
        initialState,
        {
          kind: 'network_error',
          errorMessage: 'Could not complete the request.',
        }
      );
      assert.equal(networkTransition.nextAuthState, 'load_error');
      assert.equal(networkTransition.preserveWorkspaceData, false);
    }

    const initial503 = resolveBusinessWorkspaceStateTransition('loading', {
      kind: 'response',
      outcome: resolveBusinessWorkspaceResponse(503, false, null),
      errorMessage: 'Business Portal is being synced',
    });
    assert.equal(initial503.nextAuthState, 'schema_unavailable');
    assert.equal(initial503.preserveWorkspaceData, false);
  });

  it('preserves authenticated workspace state on transient 503, 5xx, malformed JSON, and network refresh outages while locking out 401', () => {
    const refresh503 = resolveBusinessWorkspaceStateTransition(
      'authenticated',
      {
        kind: 'response',
        outcome: resolveBusinessWorkspaceResponse(503, false, null),
        errorMessage: 'Service temporarily unavailable',
      }
    );
    assert.equal(refresh503.nextAuthState, 'authenticated');
    assert.equal(refresh503.preserveWorkspaceData, true);
    if (
      refresh503.nextAuthState === 'authenticated' &&
      refresh503.preserveWorkspaceData
    ) {
      assert.deepEqual(refresh503.notice, {
        kind: 'error',
        message: 'Service temporarily unavailable',
        retryAction: 'workspace',
      });
    }

    const refresh500 = resolveBusinessWorkspaceStateTransition(
      'authenticated',
      {
        kind: 'response',
        outcome: resolveBusinessWorkspaceResponse(502, false, null),
        errorMessage: 'Upstream gateway error',
      }
    );
    assert.equal(refresh500.nextAuthState, 'authenticated');
    assert.equal(refresh500.preserveWorkspaceData, true);

    const refreshMalformedJson = resolveBusinessWorkspaceStateTransition(
      'authenticated',
      {
        kind: 'response',
        outcome: resolveBusinessWorkspaceResponse(200, true, null),
        errorMessage: 'Malformed JSON response',
      }
    );
    assert.equal(refreshMalformedJson.nextAuthState, 'authenticated');
    assert.equal(refreshMalformedJson.preserveWorkspaceData, true);

    const refreshNetwork = resolveBusinessWorkspaceStateTransition(
      'authenticated',
      {
        kind: 'network_error',
        errorMessage: 'Network offline',
      }
    );
    assert.equal(refreshNetwork.nextAuthState, 'authenticated');
    assert.equal(refreshNetwork.preserveWorkspaceData, true);
    if (
      refreshNetwork.nextAuthState === 'authenticated' &&
      refreshNetwork.preserveWorkspaceData
    ) {
      assert.equal(refreshNetwork.notice.kind, 'error');
      assert.equal(refreshNetwork.notice.retryAction, 'workspace');
    }

    const refresh401 = resolveBusinessWorkspaceStateTransition(
      'authenticated',
      {
        kind: 'response',
        outcome: resolveBusinessWorkspaceResponse(401, false, null),
        errorMessage: 'Unauthorized',
      }
    );
    assert.equal(refresh401.nextAuthState, 'unauthenticated');
    assert.equal(refresh401.preserveWorkspaceData, false);

    const recoverySuccess = resolveBusinessWorkspaceStateTransition(
      'load_error',
      {
        kind: 'response',
        outcome: resolveBusinessWorkspaceResponse(200, true, {
          ok: true,
          data: {
            businesses: [SAMPLE_BUSINESS],
            legacy_claims: [SAMPLE_CLAIM],
            reviews: [SAMPLE_REVIEW],
            reviews_degraded: false,
          },
        }),
        errorMessage: 'unused',
      }
    );
    assert.equal(recoverySuccess.nextAuthState, 'authenticated');
    assert.equal(recoverySuccess.preserveWorkspaceData, false);
    if (
      recoverySuccess.nextAuthState === 'authenticated' &&
      !recoverySuccess.preserveWorkspaceData
    ) {
      assert.equal(recoverySuccess.businesses[0]?.id, SAMPLE_BUSINESS.id);
      assert.equal(recoverySuccess.legacyClaims[0]?.id, SAMPLE_CLAIM.id);
      assert.equal(recoverySuccess.reviews[0]?.id, SAMPLE_REVIEW.id);
      assert.equal(recoverySuccess.clearErrorNotice, true);
    }
  });

  it('renders localized Refresh and Retry buttons on both schema_unavailable and load_error cards across vi and en without hex colors or Unicode dashes', () => {
    const expectations: ReadonlyArray<{
      readonly locale: 'vi' | 'en';
      readonly schemaTitle: string;
      readonly schemaBtn: string;
      readonly loadErrorTitle: string;
      readonly loadErrorBtn: string;
    }> = [
      {
        locale: 'vi',
        schemaTitle: 'Dịch vụ Cổng Doanh nghiệp đang được đồng bộ',
        schemaBtn: 'Làm mới',
        loadErrorTitle: 'Không thể tải không gian làm việc doanh nghiệp',
        loadErrorBtn: 'Thử lại',
      },
      {
        locale: 'en',
        schemaTitle: 'Business Portal is being synced',
        schemaBtn: 'Refresh',
        loadErrorTitle: 'Could not load your business workspace',
        loadErrorBtn: 'Try again',
      },
    ];

    for (const item of expectations) {
      const schemaHtml = renderToStaticMarkup(
        React.createElement(BusinessWorkspaceRecoveryCard, {
          locale: item.locale,
          kind: 'schema_unavailable',
          onRetry: () => {},
        })
      );
      assert.match(
        schemaHtml,
        /data-testid="business-schema-unavailable-card"/
      );
      assert.match(
        schemaHtml,
        /data-testid="business-schema-unavailable-retry-btn"/
      );
      assert.match(schemaHtml, /role="alert"/);
      assert.ok(schemaHtml.includes(item.schemaTitle));
      assert.ok(schemaHtml.includes(item.schemaBtn));
      assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(schemaHtml), false);
      assert.doesNotMatch(schemaHtml, /#[0-9a-f]{3,8}/i);

      const loadErrorHtml = renderToStaticMarkup(
        React.createElement(BusinessWorkspaceRecoveryCard, {
          locale: item.locale,
          kind: 'load_error',
          detailMessage: null,
          onRetry: () => {},
        })
      );
      assert.match(loadErrorHtml, /data-testid="business-load-error-card"/);
      assert.match(
        loadErrorHtml,
        /data-testid="business-load-error-retry-btn"/
      );
      assert.match(loadErrorHtml, /role="alert"/);
      assert.ok(loadErrorHtml.includes(item.loadErrorTitle));
      assert.ok(loadErrorHtml.includes(item.loadErrorBtn));
      assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(loadErrorHtml), false);
      assert.doesNotMatch(loadErrorHtml, /#[0-9a-f]{3,8}/i);

      const customDetailHtml = renderToStaticMarkup(
        React.createElement(BusinessWorkspaceRecoveryCard, {
          locale: item.locale,
          kind: 'load_error',
          detailMessage: 'Upstream query timed out',
          onRetry: () => {},
        })
      );
      assert.ok(customDetailHtml.includes('Upstream query timed out'));
    }
  });

  it('cancels unread response bodies for non-JSON and malformed payloads in readJsonPayloadSafely', async () => {
    const htmlRes = createTrackedMockResponse({
      status: 502,
      ok: false,
      contentType: 'text/html; charset=utf-8',
      jsonValue: { ok: false },
    });
    assert.equal(await readJsonPayloadSafely(htmlRes.response), null);
    assert.equal(htmlRes.getJsonCalls(), 0);
    assert.equal(htmlRes.getCancelCalls(), 1);

    const brokenJsonRes = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonError: new SyntaxError('Unexpected end of JSON input'),
    });
    assert.equal(await readJsonPayloadSafely(brokenJsonRes.response), null);
    assert.equal(brokenJsonRes.getJsonCalls(), 1);
    assert.equal(brokenJsonRes.getCancelCalls(), 1);

    const arrayJsonRes = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: ['not-an-object'],
    });
    assert.equal(await readJsonPayloadSafely(arrayJsonRes.response), null);
    assert.equal(arrayJsonRes.getJsonCalls(), 1);

    const validJsonRes = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json; charset=utf-8',
      jsonValue: { ok: true, data: { listings: [] } },
    });
    assert.deepEqual(await readJsonPayloadSafely(validJsonRes.response), {
      ok: true,
      data: { listings: [] },
    });
    assert.equal(validJsonRes.getCancelCalls(), 0);
  });

  it('cancels stale listing fetches via AbortController and sequence guard, preserves listings on !res.ok, and cleans up unread bodies', async () => {
    let activeSeq = 0;
    const controllers: AbortController[] = [];
    const seenInits: Array<{
      url: string;
      redirect: RequestRedirect | undefined;
      cache: RequestCache | undefined;
      signal: AbortSignal | null | undefined;
    }> = [];

    let resolveFirstFetch!: (value: Response) => void;
    const firstMock = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: { ok: true, data: { listings: [SAMPLE_LISTING_A] } },
    });
    const secondMock = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: { ok: true, data: { listings: [SAMPLE_LISTING_B] } },
    });

    const raceFetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : String(input);
      seenInits.push({
        url,
        redirect: init?.redirect,
        cache: init?.cache,
        signal: init?.signal,
      });
      if (seenInits.length === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstFetch = resolve;
        });
      }
      return Promise.resolve(secondMock.response);
    }) as typeof fetch;

    const controller1 = new AbortController();
    controllers.push(controller1);
    const seq1 = (activeSeq += 1);
    const firstPromise = executeBusinessListingsFetch({
      businessId: SAMPLE_BUSINESS.id,
      statusFilter: 'approved',
      controller: controller1,
      isStale: () => activeSeq !== seq1,
      fetchFn: raceFetch,
    });

    // Simulate rapid switch to business B before business A settles
    controller1.abort();
    const controller2 = new AbortController();
    controllers.push(controller2);
    const seq2 = (activeSeq += 1);
    const secondOutcome = await executeBusinessListingsFetch({
      businessId: SAMPLE_LISTING_B.business_id,
      statusFilter: 'draft',
      controller: controller2,
      isStale: () => activeSeq !== seq2,
      fetchFn: raceFetch,
    });

    // Late resolution of business A must be discarded and its body cancelled
    resolveFirstFetch(firstMock.response);
    const firstOutcome = await firstPromise;

    assert.equal(firstOutcome.kind, 'stale');
    assert.equal(firstMock.getCancelCalls(), 1);
    assert.equal(firstMock.getJsonCalls(), 0);

    assert.equal(secondOutcome.kind, 'ok');
    if (secondOutcome.kind === 'ok') {
      assert.deepEqual(secondOutcome.listings, [SAMPLE_LISTING_B]);
    }

    assert.equal(seenInits.length, 2);
    for (const init of seenInits) {
      assert.equal(init.redirect, 'error');
      assert.equal(init.cache, 'no-store');
      assert.ok(init.signal instanceof AbortSignal);
    }
    assert.ok(seenInits[0]!.url.includes('status=approved'));
    assert.ok(seenInits[1]!.url.includes('status=draft'));

    // Aborted rejection returns stale rather than error
    const abortController = new AbortController();
    abortController.abort();
    const abortedOutcome = await executeBusinessListingsFetch({
      businessId: SAMPLE_BUSINESS.id,
      statusFilter: 'all',
      controller: abortController,
      isStale: () => false,
      fetchFn: (async () => {
        throw new DOMException('Aborted', 'AbortError');
      }) as typeof fetch,
    });
    assert.equal(abortedOutcome.kind, 'stale');

    // Transient 503 HTML response cancels unread body and preserves listings
    const outageHtml = createTrackedMockResponse({
      status: 503,
      ok: false,
      contentType: 'text/html',
    });
    const outageOutcome = await executeBusinessListingsFetch({
      businessId: SAMPLE_BUSINESS.id,
      statusFilter: 'all',
      controller: new AbortController(),
      isStale: () => false,
      fetchFn: (async () => outageHtml.response) as typeof fetch,
    });
    assert.equal(outageOutcome.kind, 'error');
    if (outageOutcome.kind === 'error') {
      assert.equal(outageOutcome.status, 503);
      assert.equal(outageOutcome.preserveListings, true);
    }
    assert.equal(outageHtml.getJsonCalls(), 0);
    assert.ok(outageHtml.getCancelCalls() >= 1);

    // 401 response cancels unread body without parsing JSON
    const unauthMock = createTrackedMockResponse({
      status: 401,
      ok: false,
      contentType: 'application/json',
      jsonValue: { ok: false, error: 'Unauthorized' },
    });
    const unauthOutcome = await executeBusinessListingsFetch({
      businessId: SAMPLE_BUSINESS.id,
      statusFilter: 'all',
      controller: new AbortController(),
      isStale: () => false,
      fetchFn: (async () => unauthMock.response) as typeof fetch,
    });
    assert.equal(unauthOutcome.kind, 'unauthenticated');
    assert.equal(unauthMock.getJsonCalls(), 0);
    assert.equal(unauthMock.getCancelCalls(), 1);
  });

  it('handles 401, non-JSON errors, JSON errors, and success payloads in parseBusinessMutationResponse', async () => {
    const unauthMock = createTrackedMockResponse({
      status: 401,
      ok: false,
      contentType: 'application/json',
      jsonValue: { ok: false, error: 'Session expired' },
    });
    const unauthOutcome = await parseBusinessMutationResponse(
      unauthMock.response
    );
    assert.deepEqual(unauthOutcome, { kind: 'unauthenticated' });
    assert.equal(unauthMock.getJsonCalls(), 0);
    assert.equal(unauthMock.getCancelCalls(), 1);

    const nonJson502 = createTrackedMockResponse({
      status: 502,
      ok: false,
      contentType: 'text/plain',
    });
    const nonJsonOutcome = await parseBusinessMutationResponse(
      nonJson502.response
    );
    assert.deepEqual(nonJsonOutcome, {
      kind: 'error',
      status: 502,
      payload: null,
    });
    assert.equal(nonJson502.getJsonCalls(), 0);
    assert.ok(nonJson502.getCancelCalls() >= 1);

    const conflict409 = createTrackedMockResponse({
      status: 409,
      ok: false,
      contentType: 'application/json',
      jsonValue: {
        ok: false,
        code: 'DOMAIN_ALREADY_VERIFIED',
        error: 'Domain conflict',
      },
    });
    const conflictOutcome = await parseBusinessMutationResponse(
      conflict409.response
    );
    assert.deepEqual(conflictOutcome, {
      kind: 'error',
      status: 409,
      payload: {
        ok: false,
        code: 'DOMAIN_ALREADY_VERIFIED',
        error: 'Domain conflict',
      },
    });

    const okMock = createTrackedMockResponse({
      status: 200,
      ok: true,
      contentType: 'application/json',
      jsonValue: { ok: true, data: { business: { id: SAMPLE_BUSINESS.id } } },
    });
    const okOutcome = await parseBusinessMutationResponse<{
      readonly ok?: boolean;
      readonly data?: { readonly business?: { readonly id?: string } };
    }>(okMock.response);
    assert.equal(okOutcome.kind, 'ok');
    if (okOutcome.kind === 'ok') {
      assert.equal(okOutcome.payload.data?.business?.id, SAMPLE_BUSINESS.id);
    }
  });

  it('wires all 5 mutation handlers to 401 session-expiry lockout, keeps fetch security options, and avoids wiping listings on !res.ok', () => {
    const src = readFileSync(dashboardPath, 'utf8');

    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      'BusinessOwnerDashboard.tsx must contain zero em/en-dashes'
    );
    assert.doesNotMatch(
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''),
      /#[0-9a-f]{3,8}/i,
      'BusinessOwnerDashboard.tsx must contain zero hardcoded hex colors'
    );

    // Every mutation handler must parse via parseBusinessMutationResponse and lock out 401
    const handlerNames = [
      'handleSubmitBusiness',
      'submitListingModal',
      'handleSubmitLinkItem',
      'handleListingQuickAction',
      'handleSubmitReviewReply',
    ] as const;

    for (let i = 0; i < handlerNames.length; i += 1) {
      const name = handlerNames[i]!;
      const start = src.indexOf(`const ${name} =`);
      assert.ok(
        start > 0,
        `Expected handler ${name} in BusinessOwnerDashboard`
      );
      const nextName = handlerNames[i + 1];
      const end = nextName
        ? src.indexOf(`const ${nextName} =`, start)
        : src.indexOf('const handleTabKeyDown =', start);
      assert.ok(end > start, `Expected end boundary for handler ${name}`);
      const body = src.slice(start, end);

      const fetchCount = [...body.matchAll(/\bfetch\s*\(/g)].length;
      const parseCount = [
        ...body.matchAll(/\bparseBusinessMutationResponse\b/g),
      ].length;
      const unauthCount = [
        ...body.matchAll(/outcome\.kind === 'unauthenticated'/g),
      ].length;
      const lockoutCount = [...body.matchAll(/\bhandleSessionExpired\(\)/g)]
        .length;

      assert.ok(fetchCount >= 1, `${name} must issue at least one fetch()`);
      assert.equal(
        parseCount,
        fetchCount,
        `${name} must route every fetch() response through parseBusinessMutationResponse`
      );
      assert.equal(
        unauthCount,
        fetchCount,
        `${name} must check outcome.kind === 'unauthenticated' after every fetch()`
      );
      assert.equal(
        lockoutCount,
        fetchCount,
        `${name} must call handleSessionExpired() on 401 after every fetch()`
      );
    }

    // fetchListingsForBusiness must use AbortController + request sequence and never wipe listings on error
    const listingsStart = src.indexOf('const fetchListingsForBusiness =');
    const listingsEnd = src.indexOf('useEffect(() => {', listingsStart);
    assert.ok(listingsStart > 0 && listingsEnd > listingsStart);
    const listingsFn = src.slice(listingsStart, listingsEnd);
    assert.match(listingsFn, /listingsAbortRef\.current\?\.abort\(\)/);
    assert.match(listingsFn, /listingsReqSeqRef\.current/);
    assert.match(listingsFn, /executeBusinessListingsFetch/);
    assert.doesNotMatch(
      listingsFn,
      /setListings\(\[\]\)/,
      'fetchListingsForBusiness must not wipe listings on transient !res.ok errors'
    );

    // Every fetch() in BusinessOwnerDashboard.tsx must include redirect: 'error' and cache: 'no-store'
    const fetchMatches = [...src.matchAll(/\bfetch\s*\(/g)];
    assert.ok(fetchMatches.length >= 8);
    for (const match of fetchMatches) {
      const idx = match.index ?? 0;
      const slice = src.slice(idx, idx + 420);
      assert.match(slice, /redirect:\s*'error'/);
      assert.match(slice, /cache:\s*'no-store'/);
    }
  });
});
