import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  BusinessListingsErrorCard,
  BusinessStatusNoticeBanner,
  executePostMutationListingsRefresh,
  isSameBusinessListingsScope,
  resolveBusinessWorkspaceResponse,
  resolveBusinessWorkspaceStateTransition,
  resolveNextSelectedBusinessId,
  resolveRefreshFailureNotice,
  resolveVisibleBusinessListingsState,
  type BusinessDashboardNotice,
  type BusinessListingsScope,
  type BusinessWorkspaceApiPayload,
  type ListingStatusFilter,
} from '../BusinessOwnerDashboard';
import type {
  OwnerBusinessListing,
  OwnerBusinessSummary,
} from '@/lib/business-directory';

const here = dirname(fileURLToPath(import.meta.url));
const dashboardPath = join(here, '..', 'BusinessOwnerDashboard.tsx');

const BUSINESS_A_ID = '11111111-1111-4111-8111-111111115122';
const BUSINESS_B_ID = '22222222-2222-4222-8222-222222225122';

const SAMPLE_BUSINESS_A: OwnerBusinessSummary = {
  id: BUSINESS_A_ID,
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
    total: 2,
    draft: 1,
    pending_review: 0,
    approved: 1,
    rejected: 0,
    archived: 0,
  },
};

const LISTING_A_APPROVED: OwnerBusinessListing = {
  id: '33333333-3333-4333-8333-333333335122',
  business_id: BUSINESS_A_ID,
  item_id: '44444444-4444-4444-8444-444444445122',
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

const LISTING_A_DRAFT: OwnerBusinessListing = {
  ...LISTING_A_APPROVED,
  id: '55555555-5555-4555-8555-555555555122',
  title: 'Express Screen Care Program',
  listing_kind: 'service',
  status: 'draft',
};

const LISTING_B_APPROVED: OwnerBusinessListing = {
  ...LISTING_A_APPROVED,
  id: '66666666-6666-4666-8666-666666665122',
  business_id: BUSINESS_B_ID,
  title: 'Galaxy S26 Ultra 512GB',
  status: 'approved',
};

describe('BusinessOwnerDashboard scoped listings, strict workspace validation, and save-notice preservation (DOS/Rate#5122)', () => {
  it('rejects malformed 2xx workspace envelopes in resolveBusinessWorkspaceResponse instead of returning empty authenticated state', () => {
    const malformedPayloads: readonly unknown[] = [
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: 'unexpected' },
      { ok: true, data: {} },
      { ok: true, data: { businesses: null } },
      { ok: true, data: { businesses: {} } },
      { ok: true, data: { businesses: 'not-an-array' } },
      { ok: true, data: { businesses: [], legacy_claims: null } },
      { ok: true, data: { businesses: [], legacy_claims: {} } },
      { ok: true, data: { businesses: [], reviews: null } },
      { ok: true, data: { businesses: [], reviews: 'bad' } },
    ];

    for (const malformed of malformedPayloads) {
      const payload = malformed as BusinessWorkspaceApiPayload;
      const outcome = resolveBusinessWorkspaceResponse(200, true, payload);
      assert.deepEqual(
        outcome,
        { kind: 'error', status: 200, payload },
        `Expected error outcome for malformed payload ${JSON.stringify(malformed)}`
      );

      // Initial load must transition to retryable load_error, never empty onboarding
      const initialTransition = resolveBusinessWorkspaceStateTransition(
        'loading',
        {
          kind: 'response',
          outcome,
          errorMessage: 'Malformed workspace payload',
        }
      );
      assert.equal(initialTransition.nextAuthState, 'load_error');
      assert.equal(initialTransition.preserveWorkspaceData, false);

      // Refresh while authenticated must preserve existing workspace data
      const refreshTransition = resolveBusinessWorkspaceStateTransition(
        'authenticated',
        {
          kind: 'response',
          outcome,
          errorMessage: 'Malformed workspace payload',
        }
      );
      assert.equal(refreshTransition.nextAuthState, 'authenticated');
      assert.equal(refreshTransition.preserveWorkspaceData, true);
    }

    // Valid envelope with businesses array and omitted optional arrays succeeds
    const minimalValid = resolveBusinessWorkspaceResponse(200, true, {
      ok: true,
      data: {
        businesses: [SAMPLE_BUSINESS_A],
      },
    });
    assert.equal(minimalValid.kind, 'authenticated');
    if (minimalValid.kind === 'authenticated') {
      assert.deepEqual(minimalValid.businesses, [SAMPLE_BUSINESS_A]);
      assert.deepEqual(minimalValid.legacyClaims, []);
      assert.deepEqual(minimalValid.reviews, []);
      assert.equal(minimalValid.reviewsDegraded, false);
    }

    // Null-prototype plain record data is accepted when arrays are valid
    const nullProtoData = Object.assign(Object.create(null), {
      businesses: [],
      reviews_degraded: true,
    }) as BusinessWorkspaceApiPayload['data'];
    const nullProtoValid = resolveBusinessWorkspaceResponse(200, true, {
      ok: true,
      data: nullProtoData,
    });
    assert.equal(nullProtoValid.kind, 'authenticated');
    if (nullProtoValid.kind === 'authenticated') {
      assert.deepEqual(nullProtoValid.businesses, []);
      assert.equal(nullProtoValid.reviewsDegraded, true);
    }

    // Preserve 401, truncation, and 503 contracts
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
  });

  it('scopes visible listings strictly by { businessId, statusFilter } and surfaces retryable error instead of leaking rows or emptyListings', () => {
    const scopeAllA: BusinessListingsScope = {
      businessId: BUSINESS_A_ID,
      statusFilter: 'all',
    };
    const scopeRejectedA: BusinessListingsScope = {
      businessId: BUSINESS_A_ID,
      statusFilter: 'rejected',
    };
    const scopeAllB: BusinessListingsScope = {
      businessId: BUSINESS_B_ID,
      statusFilter: 'all',
    };

    assert.equal(isSameBusinessListingsScope(scopeAllA, scopeAllA), true);
    assert.equal(isSameBusinessListingsScope(scopeAllA, scopeRejectedA), false);
    assert.equal(isSameBusinessListingsScope(scopeAllA, scopeAllB), false);
    assert.equal(isSameBusinessListingsScope(scopeAllA, null), false);

    // 1. Filter switch from 'all' -> 'rejected' fails: must NOT render 'all' rows or emptyListings
    const filterSwitchFailure = resolveVisibleBusinessListingsState({
      activeScope: scopeRejectedA,
      listings: [LISTING_A_APPROVED, LISTING_A_DRAFT],
      listingsScope: scopeAllA,
      loadingListings: false,
      listingsError: 'Gateway timeout',
      listingsErrorScope: scopeRejectedA,
    });
    assert.deepEqual(filterSwitchFailure, {
      kind: 'error',
      listings: [],
      errorMessage: 'Gateway timeout',
    });

    // 2. Business switch from A -> B fails: must NOT render Business A rows or emptyListings
    const businessSwitchFailure = resolveVisibleBusinessListingsState({
      activeScope: scopeAllB,
      listings: [LISTING_A_APPROVED, LISTING_A_DRAFT],
      listingsScope: scopeAllA,
      loadingListings: false,
      listingsError: 'Upstream 503',
      listingsErrorScope: scopeAllB,
    });
    assert.deepEqual(businessSwitchFailure, {
      kind: 'error',
      listings: [],
      errorMessage: 'Upstream 503',
    });

    // 3. Same-scope refresh failure with cached listings keeps rendering matching-scope rows alongside errorMessage
    const sameScopeRefreshFailure = resolveVisibleBusinessListingsState({
      activeScope: scopeAllA,
      listings: [LISTING_A_APPROVED, LISTING_A_DRAFT, LISTING_B_APPROVED],
      listingsScope: scopeAllA,
      loadingListings: false,
      listingsError: 'Temporary refresh outage',
      listingsErrorScope: scopeAllA,
    });
    assert.equal(sameScopeRefreshFailure.kind, 'list');
    assert.deepEqual(sameScopeRefreshFailure.listings, [
      LISTING_A_APPROVED,
      LISTING_A_DRAFT,
    ]);
    assert.equal(
      sameScopeRefreshFailure.errorMessage,
      'Temporary refresh outage'
    );

    // 4. Same-scope refresh failure when previously loaded list was empty renders error card instead of emptyListings
    const sameScopeEmptyRefreshFailure = resolveVisibleBusinessListingsState({
      activeScope: scopeRejectedA,
      listings: [],
      listingsScope: scopeRejectedA,
      loadingListings: false,
      listingsError: 'Server error',
      listingsErrorScope: scopeRejectedA,
    });
    assert.deepEqual(sameScopeEmptyRefreshFailure, {
      kind: 'error',
      listings: [],
      errorMessage: 'Server error',
    });

    // 5. Stale error from scope A/'all' does NOT bleed into scope A/'rejected' before effect triggers
    const staleErrorScopeTransition = resolveVisibleBusinessListingsState({
      activeScope: scopeRejectedA,
      listings: [LISTING_A_APPROVED],
      listingsScope: scopeAllA,
      loadingListings: false,
      listingsError: 'Old scope error',
      listingsErrorScope: scopeAllA,
    });
    assert.deepEqual(staleErrorScopeTransition, {
      kind: 'loading',
      listings: [],
      errorMessage: null,
    });

    // 6. Loading state never leaks cross-scope rows into badge counts or list
    const loadingCrossScope = resolveVisibleBusinessListingsState({
      activeScope: scopeRejectedA,
      listings: [LISTING_A_APPROVED, LISTING_A_DRAFT],
      listingsScope: scopeAllA,
      loadingListings: true,
      listingsError: null,
      listingsErrorScope: null,
    });
    assert.deepEqual(loadingCrossScope, {
      kind: 'loading',
      listings: [],
      errorMessage: null,
    });

    // 7. Defensive status filter check excludes mismatched-status rows even under matching scope
    const matchingApprovedScope: BusinessListingsScope = {
      businessId: BUSINESS_A_ID,
      statusFilter: 'approved',
    };
    const filteredApproved = resolveVisibleBusinessListingsState({
      activeScope: matchingApprovedScope,
      listings: [LISTING_A_APPROVED, LISTING_A_DRAFT, LISTING_B_APPROVED],
      listingsScope: matchingApprovedScope,
      loadingListings: false,
      listingsError: null,
      listingsErrorScope: null,
    });
    assert.deepEqual(filteredApproved, {
      kind: 'list',
      listings: [LISTING_A_APPROVED],
      errorMessage: null,
    });

    // 8. Matching empty scope with no error renders empty state
    const validEmpty = resolveVisibleBusinessListingsState({
      activeScope: scopeRejectedA,
      listings: [],
      listingsScope: scopeRejectedA,
      loadingListings: false,
      listingsError: null,
      listingsErrorScope: null,
    });
    assert.deepEqual(validEmpty, {
      kind: 'empty',
      listings: [],
      errorMessage: null,
    });

    // 9. Null activeScope returns empty
    assert.deepEqual(
      resolveVisibleBusinessListingsState({
        activeScope: null,
        listings: [LISTING_A_APPROVED],
        listingsScope: scopeAllA,
        loadingListings: false,
        listingsError: 'Ignored',
        listingsErrorScope: scopeAllA,
      }),
      { kind: 'empty', listings: [], errorMessage: null }
    );
  });

  it('preserves save-success confirmations on post-mutation refresh failures across vi and en without clobbering or double-appending', () => {
    // Normal refresh failure with no prior save confirmation stays error
    const plainError = resolveRefreshFailureNotice({
      prevNotice: null,
      errorMessage: 'Database timeout',
      retryAction: 'workspace',
      locale: 'en',
    });
    assert.deepEqual(plainError, {
      kind: 'error',
      message: 'Database timeout',
      retryAction: 'workspace',
    });

    // Active English save-success notice preserved on workspace refresh failure (generic error)
    const enSuccess: BusinessDashboardNotice = {
      kind: 'success',
      message: 'Business profile updated successfully.',
    };
    const enWarningGeneric = resolveRefreshFailureNotice({
      prevNotice: enSuccess,
      errorMessage: 'Could not complete the request. Please try again.',
      retryAction: 'workspace',
      locale: 'en',
    });
    assert.equal(enWarningGeneric.kind, 'warning');
    assert.equal(enWarningGeneric.retryAction, 'workspace');
    assert.equal(
      enWarningGeneric.preservedSuccessMessage,
      'Business profile updated successfully.'
    );
    assert.ok(
      enWarningGeneric.message.startsWith(
        'Business profile updated successfully.'
      )
    );
    assert.ok(enWarningGeneric.message.includes('refreshing the view failed'));
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(enWarningGeneric.message),
      false
    );

    // Active Vietnamese save-success notice preserved on listings refresh failure (specific detail)
    const viSuccess: BusinessDashboardNotice = {
      kind: 'success',
      message: 'Đã lưu phản hồi chính thức của doanh nghiệp.',
    };
    const viWarningDetail = resolveRefreshFailureNotice({
      prevNotice: viSuccess,
      errorMessage: 'Upstream 502',
      retryAction: 'listings',
      locale: 'vi',
    });
    assert.equal(viWarningDetail.kind, 'warning');
    assert.equal(viWarningDetail.retryAction, 'listings');
    assert.equal(
      viWarningDetail.preservedSuccessMessage,
      'Đã lưu phản hồi chính thức của doanh nghiệp.'
    );
    assert.ok(
      viWarningDetail.message.startsWith(
        'Đã lưu phản hồi chính thức của doanh nghiệp.'
      )
    );
    assert.ok(viWarningDetail.message.includes('Upstream 502'));
    assert.ok(viWarningDetail.message.includes('Thử lại'));
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(viWarningDetail.message),
      false
    );

    // Explicit preservedSuccessMessage works even when prevNotice is null
    const explicitWarning = resolveRefreshFailureNotice({
      prevNotice: null,
      preservedSuccessMessage: 'Business listing created.',
      errorMessage: 'Gateway timeout',
      retryAction: 'listings',
      locale: 'en',
    });
    assert.equal(explicitWarning.kind, 'warning');
    assert.equal(explicitWarning.retryAction, 'listings');
    assert.equal(
      explicitWarning.preservedSuccessMessage,
      'Business listing created.'
    );
    assert.ok(explicitWarning.message.startsWith('Business listing created.'));
    assert.ok(explicitWarning.message.includes('Gateway timeout'));

    // Concurrent Promise.all failure (workspace fails first, listings fails second):
    // preserves single suffix and retains retryAction: 'workspace' so Retry refreshes both
    const firstWorkspaceFail = resolveRefreshFailureNotice({
      prevNotice: { kind: 'success', message: 'Business listing created.' },
      preservedSuccessMessage: 'Business listing created.',
      errorMessage: 'Workspace timeout',
      retryAction: 'workspace',
      locale: 'en',
    });
    const secondListingsFail = resolveRefreshFailureNotice({
      prevNotice: firstWorkspaceFail,
      preservedSuccessMessage: 'Business listing created.',
      errorMessage: 'Listings timeout',
      retryAction: 'listings',
      locale: 'en',
    });
    assert.equal(secondListingsFail.kind, 'warning');
    assert.equal(secondListingsFail.retryAction, 'workspace');
    assert.equal(
      secondListingsFail.preservedSuccessMessage,
      'Business listing created.'
    );
    assert.equal(
      secondListingsFail.message.split('refreshing the view failed').length - 1,
      1,
      'Refresh-failed suffix must not be duplicated when both background refreshes fail'
    );
  });

  it('renders accessible BusinessListingsErrorCard and BusinessStatusNoticeBanner SSR markup across vi and en without hex colors or Unicode dashes', () => {
    const cardExpectations: ReadonlyArray<{
      readonly locale: 'vi' | 'en';
      readonly title: string;
      readonly retryLabel: string;
    }> = [
      {
        locale: 'vi',
        title: 'Không thể tải danh sách mục liên kết',
        retryLabel: 'Thử lại',
      },
      {
        locale: 'en',
        title: 'Could not load business listings',
        retryLabel: 'Try again',
      },
    ];

    for (const item of cardExpectations) {
      const html = renderToStaticMarkup(
        React.createElement(BusinessListingsErrorCard, {
          locale: item.locale,
          detailMessage: null,
          onRetry: () => {},
        })
      );
      assert.match(html, /role="alert"/);
      assert.match(html, /data-testid="business-listings-error-card"/);
      assert.match(html, /data-testid="business-listings-error-retry-btn"/);
      assert.ok(html.includes(item.title));
      assert.ok(html.includes(item.retryLabel));
      assert.equal(html.includes('\uFFFD'), false);
      assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(html), false);
      assert.doesNotMatch(html, /#[0-9a-f]{3,8}/i);

      const detailHtml = renderToStaticMarkup(
        React.createElement(BusinessListingsErrorCard, {
          locale: item.locale,
          detailMessage: 'Upstream listings query failed',
          onRetry: () => {},
        })
      );
      assert.ok(detailHtml.includes('Upstream listings query failed'));

      const warningNotice = resolveRefreshFailureNotice({
        prevNotice: {
          kind: 'success',
          message:
            item.locale === 'vi'
              ? 'Đã tạo mục mới cho doanh nghiệp.'
              : 'Business listing created.',
        },
        errorMessage: 'Upstream timeout',
        retryAction: 'listings',
        locale: item.locale,
      });
      const bannerHtml = renderToStaticMarkup(
        React.createElement(BusinessStatusNoticeBanner, {
          locale: item.locale,
          notice: warningNotice,
          onRetry: () => {},
        })
      );
      assert.match(bannerHtml, /role="alert"/);
      assert.match(bannerHtml, /data-testid="business-status-notice"/);
      assert.match(bannerHtml, /data-notice-kind="warning"/);
      assert.match(bannerHtml, /data-testid="business-notice-retry-btn"/);
      assert.ok(bannerHtml.includes(item.retryLabel));
      assert.ok(bannerHtml.includes('Upstream timeout'));
      assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(bannerHtml), false);
      assert.doesNotMatch(bannerHtml, /#[0-9a-f]{3,8}/i);
    }

    // Success banner uses role="status" and does not render retry button
    const successBannerHtml = renderToStaticMarkup(
      React.createElement(BusinessStatusNoticeBanner, {
        locale: 'en',
        notice: { kind: 'success', message: 'Business listing created.' },
        onRetry: () => {},
      })
    );
    assert.match(successBannerHtml, /role="status"/);
    assert.match(successBannerHtml, /data-notice-kind="success"/);
    assert.doesNotMatch(
      successBannerHtml,
      /data-testid="business-notice-retry-btn"/
    );
  });

  it('wires BusinessOwnerDashboard state clearing, scoped listings panel, and all 6 post-mutation refresh sites cleanly', () => {
    const src = readFileSync(dashboardPath, 'utf8');

    // handleSessionExpired clears listingsScope and listingsError
    const expiredStart = src.indexOf('const handleSessionExpired =');
    const expiredEnd = src.indexOf('const canManageBusiness =', expiredStart);
    assert.ok(expiredStart > 0 && expiredEnd > expiredStart);
    const expiredBody = src.slice(expiredStart, expiredEnd);
    assert.match(expiredBody, /setListingsScope\(null\)/);
    assert.match(expiredBody, /setListingsError\(null\)/);
    assert.match(expiredBody, /setListingsErrorScope\(null\)/);

    // !selectedBusiness branch clears listingsScope and listingsError
    const noBizStart = src.indexOf('if (!selectedBusiness) {');
    const noBizEnd = src.indexOf('return;\n    }', noBizStart);
    assert.ok(noBizStart > 0 && noBizEnd > noBizStart);
    const noBizBody = src.slice(noBizStart, noBizEnd);
    assert.match(noBizBody, /setListingsScope\(null\)/);
    assert.match(noBizBody, /setListingsError\(null\)/);
    assert.match(noBizBody, /setListingsErrorScope\(null\)/);

    // fetchWorkspace and fetchListingsForBusiness compose failure notices via resolveRefreshFailureNotice
    const wsStart = src.indexOf('const fetchWorkspace =');
    const wsEnd = src.indexOf('const fetchListingsForBusiness =', wsStart);
    const wsBody = src.slice(wsStart, wsEnd);
    assert.ok(
      [...wsBody.matchAll(/\bresolveRefreshFailureNotice\(/g)].length >= 2,
      'fetchWorkspace must route both response and network refresh failures through resolveRefreshFailureNotice'
    );

    const listStart = wsEnd;
    const listEnd = src.indexOf('useEffect(() => {', listStart);
    const listBody = src.slice(listStart, listEnd);
    assert.match(listBody, /resolveRefreshFailureNotice\(/);
    assert.match(
      listBody,
      /setListingsScope\(\{\s*businessId,\s*statusFilter\s*\}\)/
    );
    assert.match(listBody, /setListingsError\(errorMessage\)/);

    // Listings panel uses visibleListingsState and renders BusinessListingsErrorCard
    assert.match(src, /visibleListingsState\.kind === 'error'/);
    assert.match(src, /<BusinessListingsErrorCard\b/);

    // All 6 post-mutation refresh call sites pass preserved success messages and keep selection race-safe
    const mutationHandlers = [
      {
        name: 'handleSubmitBusiness',
        expectedCall:
          /payload\.business_id = businessDialogTargetId[\s\S]*fetchWorkspace\(createdBusinessId,\s*successMessage\)/,
      },
      {
        name: 'submitListingModal',
        expectedCall:
          /business_id:\s*listingDialogBusinessId[\s\S]*fetchWorkspace\(null,\s*copy\.listingCreatedSuccess\)[\s\S]*refetchActiveListings\(copy\.listingCreatedSuccess\)[\s\S]*refetchActiveListings\(copy\.listingUpdatedSuccess\)/,
      },
      {
        name: 'handleSubmitLinkItem',
        expectedCall:
          /business_id:\s*linkDialogBusinessId[\s\S]*fetchWorkspace\(null,\s*copy\.listingCreatedSuccess\)[\s\S]*refetchActiveListings\(copy\.listingCreatedSuccess\)/,
      },
      {
        name: 'handleListingQuickAction',
        expectedCall:
          /fetchWorkspace\(null,\s*successMessage\)[\s\S]*refetchActiveListings\(successMessage\)/,
      },
      {
        name: 'handleSubmitReviewReply',
        expectedCall: /fetchWorkspace\(null,\s*copy\.replySavedSuccess\)/,
      },
    ] as const;

    for (let i = 0; i < mutationHandlers.length; i += 1) {
      const entry = mutationHandlers[i]!;
      const start = src.indexOf(`const ${entry.name} =`);
      const next = mutationHandlers[i + 1];
      const end = next
        ? src.indexOf(`const ${next.name} =`, start)
        : src.indexOf('const handleTabKeyDown =', start);
      assert.ok(start > 0 && end > start, `Expected ${entry.name} bounds`);
      const body = src.slice(start, end);
      assert.match(
        body,
        entry.expectedCall,
        `${entry.name} must pass preserved success message to post-mutation refresh`
      );
    }
  });

  it('refetches the live active scope when filter or business changes while a mutation is pending so listings never stick on loading', async () => {
    let activeScope: BusinessListingsScope | null = {
      businessId: BUSINESS_A_ID,
      statusFilter: 'all',
    };
    let storedListings: readonly OwnerBusinessListing[] = [
      LISTING_A_APPROVED,
      LISTING_A_DRAFT,
    ];
    let storedScope: BusinessListingsScope | null = {
      businessId: BUSINESS_A_ID,
      statusFilter: 'all',
    };
    let storedError: string | null = null;
    let storedErrorScope: BusinessListingsScope | null = null;

    const requestedScopes: Array<{
      readonly businessId: string;
      readonly statusFilter: ListingStatusFilter;
      readonly preservedSuccessMessage: string | null | undefined;
    }> = [];

    // Simulate a pending mutation that resolves AFTER the owner switches filter to 'rejected'
    let resolveMutation!: () => void;
    const pendingMutation = new Promise<void>((resolve) => {
      resolveMutation = resolve;
    });

    const editFlow = pendingMutation.then(() =>
      executePostMutationListingsRefresh({
        getActiveScope: () => activeScope,
        preservedSuccessMessage: 'Business listing updated.',
        fetchListings: async (
          businessId,
          statusFilter,
          preservedSuccessMessage
        ) => {
          requestedScopes.push({
            businessId,
            statusFilter,
            preservedSuccessMessage,
          });
          storedListings = [];
          storedScope = { businessId, statusFilter };
          storedError = null;
          storedErrorScope = null;
        },
      })
    );

    // Owner switches filter while the PATCH is still in flight
    activeScope = { businessId: BUSINESS_A_ID, statusFilter: 'rejected' };
    resolveMutation();

    const refreshedScope = await editFlow;
    assert.deepEqual(refreshedScope, {
      businessId: BUSINESS_A_ID,
      statusFilter: 'rejected',
    });
    assert.deepEqual(requestedScopes, [
      {
        businessId: BUSINESS_A_ID,
        statusFilter: 'rejected',
        preservedSuccessMessage: 'Business listing updated.',
      },
    ]);
    assert.deepEqual(storedScope, activeScope);

    // Panel settles to 'empty' for the active 'rejected' scope rather than sticking on 'loading'
    const settledAfterFilterSwitch = resolveVisibleBusinessListingsState({
      activeScope,
      listings: storedListings,
      listingsScope: storedScope,
      loadingListings: false,
      listingsError: storedError,
      listingsErrorScope: storedErrorScope,
    });
    assert.deepEqual(settledAfterFilterSwitch, {
      kind: 'empty',
      listings: [],
      errorMessage: null,
    });

    // If owner switches to Business B while a quick action is pending and the refetch fails,
    // error scope matches Business B so BusinessListingsErrorCard renders instead of sticking on 'loading'
    activeScope = { businessId: BUSINESS_B_ID, statusFilter: 'all' };
    const failedScope = await executePostMutationListingsRefresh({
      getActiveScope: () => activeScope,
      preservedSuccessMessage: 'Listing archived.',
      fetchListings: async (
        businessId,
        statusFilter,
        preservedSuccessMessage
      ) => {
        requestedScopes.push({
          businessId,
          statusFilter,
          preservedSuccessMessage,
        });
        storedError = 'Upstream 503';
        storedErrorScope = { businessId, statusFilter };
      },
    });
    assert.deepEqual(failedScope, activeScope);
    const settledAfterBusinessSwitchFailure =
      resolveVisibleBusinessListingsState({
        activeScope,
        listings: storedListings,
        listingsScope: storedScope,
        loadingListings: false,
        listingsError: storedError,
        listingsErrorScope: storedErrorScope,
      });
    assert.deepEqual(settledAfterBusinessSwitchFailure, {
      kind: 'error',
      listings: [],
      errorMessage: 'Upstream 503',
    });

    // When activeScope becomes null (e.g. session expired while pending), refetch is skipped cleanly
    activeScope = null;
    const beforeSkipCount = requestedScopes.length;
    const skippedScope = await executePostMutationListingsRefresh({
      getActiveScope: () => activeScope,
      preservedSuccessMessage: 'Listing archived.',
      fetchListings: async () => {
        requestedScopes.push({
          businessId: 'should-not-run',
          statusFilter: 'all',
          preservedSuccessMessage: null,
        });
      },
    });
    assert.equal(skippedScope, null);
    assert.equal(requestedScopes.length, beforeSkipCount);
  });

  it('keeps Business B selected when switching A -> B while a workspace refresh is in flight', async () => {
    const sampleBusinessB: OwnerBusinessSummary = {
      ...SAMPLE_BUSINESS_A,
      id: BUSINESS_B_ID,
      slug: 'fptshop-com-vn',
      name: 'FPT Shop',
      primary_domain: 'fptshop.com.vn',
      website_url: 'https://fptshop.com.vn',
    };
    const workspaceBusinesses: readonly OwnerBusinessSummary[] = [
      SAMPLE_BUSINESS_A,
      sampleBusinessB,
    ];

    let selectedId: string | null = BUSINESS_A_ID;
    let resolveWorkspaceFetch!: (
      businesses: readonly OwnerBusinessSummary[]
    ) => void;
    const inFlightRefresh = new Promise<readonly OwnerBusinessSummary[]>(
      (resolve) => {
        resolveWorkspaceFetch = resolve;
      }
    );

    // Refresh starts while A is selected (passing preferBusinessId = null as edits/refreshes do)
    const refreshSettlement = inFlightRefresh.then((businesses) => {
      selectedId = resolveNextSelectedBusinessId({
        businesses,
        currentId: selectedId,
        preferBusinessId: null,
      });
    });

    // Owner switches from A to B before the workspace refresh resolves
    selectedId = BUSINESS_B_ID;
    resolveWorkspaceFetch(workspaceBusinesses);
    await refreshSettlement;

    assert.equal(
      selectedId,
      BUSINESS_B_ID,
      'In-flight workspace refresh must not snap selection back from B to A'
    );

    // Explicit preferBusinessId (used only when creating a new business) selects the new business
    assert.equal(
      resolveNextSelectedBusinessId({
        businesses: workspaceBusinesses,
        currentId: BUSINESS_A_ID,
        preferBusinessId: BUSINESS_B_ID,
      }),
      BUSINESS_B_ID
    );

    // Falls back to first business if current selection was removed from workspace
    assert.equal(
      resolveNextSelectedBusinessId({
        businesses: [sampleBusinessB],
        currentId: BUSINESS_A_ID,
        preferBusinessId: null,
      }),
      BUSINESS_B_ID
    );
  });
});
