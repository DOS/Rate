import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, test } from 'node:test';
import { NextRequest } from 'next/server';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { signAlertUnsubscribeToken } from '../../../lib/alert-unsubscribe-token';
import { pickClientMessages } from '../../../lib/client-messages';
import type {
  ReviewAnalysisSummary,
  ReviewItem,
} from '../../../lib/rate-domain';
import { buildReviewSignInHref } from '../../../lib/review-display';
import {
  buildAuthEmailRedirectUrl,
  buildAuthModeHref,
  resolveAuthPortalRedirectTarget,
  sanitizeAuthRedirectTarget,
} from '../../auth/RateAuthPortal';
import PriceWatchPopover from '../../watchlist/PriceWatchPopover';
import WatchlistWorkspace, {
  buildWatchlistSignInHref,
} from '../../watchlist/WatchlistWorkspace';
import type { WatchlistItem } from '../../watchlist/watchlist-store';
import JReviewsSection, {
  applyOptimisticReviewVote,
  isValidReviewVoteSuccessPayload,
  orderFilteredReviewsForDisplay,
  resolveReviewVoteTransition,
  rollbackOptimisticReviewVote,
  scrubVoteFromPersistedMap,
} from '../JReviewsSection';
import ReviewFormV2 from '../ReviewFormV2';

type SupportedLocale = 'vi' | 'en' | 'cs';

const MOCK_APP_ROUTER: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-4176',
};

const LOCALE_MESSAGES: Record<SupportedLocale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
  cs: csMessages as unknown as Record<string, unknown>,
};

function renderProductDetailWithIntl(
  locale: SupportedLocale,
  node: React.ReactElement
): string {
  const messages = pickClientMessages(LOCALE_MESSAGES[locale], 'productDetail');
  const Provider = NextIntlClientProvider as React.ComponentType<{
    locale: string;
    messages: typeof messages;
    timeZone: string;
    children?: React.ReactNode;
  }>;
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
      node
    )
  );
}

function renderAuthPortalWithStubbedNavigation(
  locale: SupportedLocale,
  queryString: string,
  mode: 'login' | 'register' | 'forgot-password' | 'two-factor-auth'
): string {
  const moduleLoader = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = moduleLoader._load;
  const resolvedPortalPath = require.resolve('../../auth/RateAuthPortal');
  const cachedPortal = require.cache[resolvedPortalPath];
  delete require.cache[resolvedPortalPath];

  const params = new URLSearchParams(queryString);
  moduleLoader._load = function stubbedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === 'next/navigation') {
      return {
        useRouter: () => ({
          push: () => {},
          replace: () => {},
          refresh: () => {},
          prefetch: () => {},
        }),
        useSearchParams: () => params,
        usePathname: () => `/${mode}`,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const PortalModule = require('../../auth/RateAuthPortal') as {
      default: React.ComponentType<{
        mode: 'login' | 'register' | 'forgot-password' | 'two-factor-auth';
        locale?: string;
      }>;
    };
    const messages = pickClientMessages(LOCALE_MESSAGES[locale], 'auth');
    const Provider = NextIntlClientProvider as React.ComponentType<{
      locale: string;
      messages: typeof messages;
      timeZone: string;
      children?: React.ReactNode;
    }>;
    return renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(PortalModule.default, { mode, locale })
      )
    );
  } finally {
    moduleLoader._load = origLoad;
    if (cachedPortal) {
      require.cache[resolvedPortalPath] = cachedPortal;
    } else {
      delete require.cache[resolvedPortalPath];
    }
  }
}

const SAMPLE_SUMMARY: ReviewAnalysisSummary = {
  total_analyzed: 10,
  authentic_pct: 100,
  suspicious_pct: 0,
  fake_pct: 0,
  pros: ['Bright OLED display', 'Reliable battery endurance'],
  cons: ['Premium pricing'],
  ai_summary:
    'Buyers highlight reliable battery life and display brightness across daily use.',
};

function makeCrawledSmartphoneReviews(count: number): ReviewItem[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `10000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
    author_name: `Verified Buyer ${idx + 1}`,
    rating_star: 5,
    comment: `Battery lasts all day and camera stabilization is crisp (${idx + 1}).`,
    variation: '256GB',
    created_at: `2026-11-${String((idx % 20) + 1).padStart(2, '0')}T10:00:00Z`,
    reviewer_type: 'user',
    origin: 'crawl',
    upvotes: 6,
    downvotes: 0,
    report_count: 0,
    helpfulness_weight: 1.2,
    criteria_ratings: {
      display: 5,
      camera: 5,
      battery: 5,
      performance: 5,
      value: 4,
    },
    verdict: 'authentic',
    fake_probability: 0.03,
    flag_category: 'authentic',
    reason: null,
    signals: null,
    include_in_rating: true,
  }));
}

describe('DOS/Rate#4176 Stage 1 - Smartphone Sign-In & Return-to-Product Redirect', () => {
  const smartphoneReturnTarget =
    '/smartphones/apple-iphone-16-pro-max-256gb?variant=256gb#jreviews-section';

  test('sanitizeAuthRedirectTarget & resolveAuthPortalRedirectTarget preserve smartphone PDV state and block open redirects or auth loops', () => {
    assert.equal(
      sanitizeAuthRedirectTarget(smartphoneReturnTarget),
      smartphoneReturnTarget
    );
    assert.equal(
      resolveAuthPortalRedirectTarget(
        new URLSearchParams({ callbackUrl: smartphoneReturnTarget })
      ),
      smartphoneReturnTarget
    );
    assert.equal(
      resolveAuthPortalRedirectTarget(
        new URLSearchParams({ returnTo: smartphoneReturnTarget })
      ),
      smartphoneReturnTarget
    );
    assert.equal(
      resolveAuthPortalRedirectTarget(
        new URLSearchParams({
          callbackUrl: smartphoneReturnTarget,
          returnTo: '/smartphones/fallback-phone',
        })
      ),
      smartphoneReturnTarget
    );

    assert.equal(
      resolveAuthPortalRedirectTarget(
        new URLSearchParams({
          callbackUrl: '   ',
          returnTo: smartphoneReturnTarget,
        })
      ),
      smartphoneReturnTarget,
      'empty or whitespace callbackUrl must fall back to returnTo'
    );

    for (const unsafeOrLoop of [
      '//evil.example/smartphones/x',
      '/\\evil.example',
      'https://evil.example/smartphones/x',
      'javascript:alert(1)',
      '/.//evil.example',
      '/%2fevil.example',
      '/./%2fevil.example',
      '/%2e/%2fevil.example',
      '/a/..%2f%2fevil.example',
      '/%5cevil.example',
      '/login',
      '/login//',
      '/%6cogin',
      '/%4cogin',
      '/register',
      '/forgot-password',
      '/two-factor-auth',
      '/vi/login',
      '/vi//register//',
      '/vi/%72egister',
      '/en/register?callbackUrl=/smartphones/x',
      '/cs/two-factor-auth#otp',
    ]) {
      assert.equal(
        sanitizeAuthRedirectTarget(unsafeOrLoop),
        '/',
        `must block unsafe or auth-loop redirect target: ${unsafeOrLoop}`
      );
    }
  });

  test('buildAuthModeHref & RateAuthPortal SSR preserve callbackUrl across login, register, OTP, and forgot-password links', () => {
    const encodedTarget = encodeURIComponent(smartphoneReturnTarget);
    assert.equal(
      buildAuthModeHref('/register', smartphoneReturnTarget),
      `/register?callbackUrl=${encodedTarget}`
    );
    assert.equal(
      buildAuthModeHref('/two-factor-auth', smartphoneReturnTarget),
      `/two-factor-auth?callbackUrl=${encodedTarget}`
    );
    assert.equal(
      buildAuthModeHref('/forgot-password', smartphoneReturnTarget),
      `/forgot-password?callbackUrl=${encodedTarget}`
    );
    assert.equal(buildAuthModeHref('/login', '//evil.example'), '/login');
    assert.equal(buildAuthModeHref('/register', '/login'), '/register');

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const loginHtml = renderAuthPortalWithStubbedNavigation(
        locale,
        `callbackUrl=${encodedTarget}`,
        'login'
      );
      assert.ok(
        loginHtml.includes(`/register?callbackUrl=${encodedTarget}`),
        `[${locale}] login portal must keep callbackUrl on register switch`
      );
      assert.ok(
        loginHtml.includes(`/two-factor-auth?callbackUrl=${encodedTarget}`),
        `[${locale}] login portal must keep callbackUrl on OTP switch`
      );
      assert.ok(
        loginHtml.includes(`/forgot-password?callbackUrl=${encodedTarget}`),
        `[${locale}] login portal must keep callbackUrl on forgot-password link`
      );

      const registerViaReturnToHtml = renderAuthPortalWithStubbedNavigation(
        locale,
        `returnTo=${encodedTarget}`,
        'register'
      );
      assert.ok(
        registerViaReturnToHtml.includes(`/login?callbackUrl=${encodedTarget}`),
        `[${locale}] register portal must preserve returnTo fallback as callbackUrl`
      );
    }
  });

  test('buildAuthEmailRedirectUrl preserves smartphone PDV return target for signUp email confirmation and sanitizes origins', () => {
    assert.equal(
      buildAuthEmailRedirectUrl('https://rate.vn', smartphoneReturnTarget),
      `https://rate.vn${smartphoneReturnTarget}`
    );
    assert.equal(
      buildAuthEmailRedirectUrl(
        'http://localhost:3000',
        smartphoneReturnTarget
      ),
      `http://localhost:3000${smartphoneReturnTarget}`
    );
    assert.equal(
      buildAuthEmailRedirectUrl('javascript:alert(1)', smartphoneReturnTarget),
      `https://rate.vn${smartphoneReturnTarget}`
    );
    assert.equal(
      buildAuthEmailRedirectUrl(
        'https://user:secret@rate.vn',
        smartphoneReturnTarget
      ),
      `https://rate.vn${smartphoneReturnTarget}`
    );
    assert.equal(
      buildAuthEmailRedirectUrl('https://rate.vn', '//evil.example/phish'),
      'https://rate.vn/'
    );
    assert.equal(
      buildAuthEmailRedirectUrl('https://rate.vn', '/register'),
      'https://rate.vn/'
    );
  });
});

describe('DOS/Rate#4176 Stage 2 - Authentic Smartphone Review Submission & Neutral Disclosure', () => {
  test('buildReviewSignInHref safely encodes smartphone pathname, query, and #jreviews-section anchor', () => {
    assert.equal(
      buildReviewSignInHref({
        pathname: '/smartphones/apple-iphone-16-pro-max-256gb',
        search: '?variant=256gb',
      }),
      `/login?callbackUrl=${encodeURIComponent('/smartphones/apple-iphone-16-pro-max-256gb?variant=256gb#jreviews-section')}`
    );
    assert.equal(
      buildReviewSignInHref({
        pathname: '/smartphones/apple-iphone-16-pro-max-256gb#old-anchor',
        search: 'variant=256gb#dup-anchor',
      }),
      `/login?callbackUrl=${encodeURIComponent('/smartphones/apple-iphone-16-pro-max-256gb?variant=256gb#jreviews-section')}`,
      'must accept search without leading ? and replace existing hash fragments cleanly'
    );
    assert.equal(
      buildReviewSignInHref({ pathname: '/', search: '' }, ''),
      '/login'
    );
    for (const hostile of [
      null,
      { pathname: '//evil.example', search: '' },
      { pathname: '/\\evil.example', search: '' },
      { pathname: '/./%2fevil.example', search: '' },
      { pathname: '/%2e/%2fevil.example', search: '' },
      { pathname: '/login', search: '?callbackUrl=/smartphones/x' },
      { pathname: '/%6cogin', search: '' },
      { pathname: '/login//', search: '' },
      { pathname: '/vi/register', search: '' },
      { pathname: '/vi//register//', search: '' },
      { pathname: '/smartphones/bad space', search: '' },
    ]) {
      assert.equal(buildReviewSignInHref(hostile), '/login');
    }

    const oversizedTrackingQuery = `?utm_campaign=${'x'.repeat(520)}`;
    assert.equal(
      buildReviewSignInHref({
        pathname: '/smartphones/apple-iphone-16-pro-max-256gb',
        search: oversizedTrackingQuery,
      }),
      `/login?callbackUrl=${encodeURIComponent('/smartphones/apple-iphone-16-pro-max-256gb#jreviews-section')}`,
      'oversized query strings (>512 chars) must strip the query while preserving the smartphone pathname and #jreviews-section anchor'
    );
  });

  test('ReviewFormV2 & JReviewsSection render localized neutral First-Reviewer disclosure in vi, en, and cs on 5-star scale', () => {
    const smartphoneMasterId = '99999999-8888-4777-8666-555555555555';
    for (const locale of ['vi', 'en', 'cs'] as const) {
      const reviewsDict = (
        LOCALE_MESSAGES[locale] as { reviews: Record<string, string> }
      ).reviews;
      const expectedDisclosure = reviewsDict.independentDisclosureNote;
      assert.ok(
        typeof expectedDisclosure === 'string' && expectedDisclosure.length > 20
      );
      assert.equal(
        /\/10\b/.test(expectedDisclosure),
        false,
        `[${locale}] disclosure must never reference a 10-point scale`
      );
      assert.equal(
        /[\u2013\u2014]/.test(expectedDisclosure),
        false,
        `[${locale}] disclosure must contain zero en/em-dashes`
      );

      const v2CreateHtml = renderProductDetailWithIntl(
        locale,
        React.createElement(ReviewFormV2, {
          masterProductId: smartphoneMasterId,
          productName: 'Apple iPhone 16 128GB',
          categorySlug: 'smartphones',
          defaultAuthorName: 'Pilot Reviewer',
          onStored: () => {},
        })
      );
      assert.ok(
        v2CreateHtml.includes('data-testid="review-independent-disclosure"')
      );
      assert.ok(v2CreateHtml.includes(expectedDisclosure));
      assert.equal(
        v2CreateHtml.includes('data-testid="review-signin-cta"'),
        false,
        'initial SSR must not render review-signin-cta before any 401 client interaction'
      );

      const v2EditHtml = renderProductDetailWithIntl(
        locale,
        React.createElement(ReviewFormV2, {
          masterProductId: smartphoneMasterId,
          productName: 'Apple iPhone 16 128GB',
          categorySlug: 'smartphones',
          defaultAuthorName: 'Pilot Reviewer',
          editingReview: makeCrawledSmartphoneReviews(1)[0],
          onStored: () => {},
        })
      );
      assert.equal(
        v2EditHtml.includes('data-testid="review-independent-disclosure"'),
        false,
        'edit mode must not duplicate submission disclosure banner'
      );

      const prevV2 = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
      process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';
      try {
        const v1SectionHtml = renderProductDetailWithIntl(
          locale,
          React.createElement(JReviewsSection, {
            masterProductId: smartphoneMasterId,
            categorySlug: 'smartphones',
            productSlug: 'apple-iphone-16-128gb',
            productName: 'Apple iPhone 16 128GB',
            averageRating: 4.6,
            userRatingWeighted: 4.6,
            expertRating: 8.8,
            authenticReviewCount: 10,
            ignoredReviewCount: 0,
            reviews: makeCrawledSmartphoneReviews(2),
            summary: SAMPLE_SUMMARY,
            defaultWriteFormOpen: true,
            useReviewFormV2: false,
          })
        );
        assert.ok(
          v1SectionHtml.includes('data-testid="review-independent-disclosure"')
        );
        assert.ok(v1SectionHtml.includes(expectedDisclosure));
        assert.equal(
          v1SectionHtml.includes('data-testid="review-signin-cta"'),
          false,
          'initial SSR of JReviewsSection must not render review-signin-cta'
        );
        assert.equal(/8\.8\s*\/\s*10/.test(v1SectionHtml), false);
      } finally {
        if (prevV2 === undefined) {
          delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
        } else {
          process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = prevV2;
        }
      }
    }
  });

  test('orderFilteredReviewsForDisplay & JReviewsSection pin writer-owned pending reviews to page 1 ahead of crawled reviews', () => {
    const crawled = makeCrawledSmartphoneReviews(10);
    const pendingOwnReview: ReviewItem = {
      id: 'ffffffff-1111-4222-8333-444444444444',
      author_name: 'First Reviewer Pilot',
      rating_star: 4,
      comment:
        'Honest 4-star take: bright OLED screen, average charging speed.',
      variation: '128GB',
      writer_verdict:
        'Great everyday iPhone, though charging speed trails rivals.',
      writer_pros: ['Consistent camera colors in low light'],
      writer_cons: ['Wired charging is still 25W-30W'],
      created_at: '2026-12-16T11:00:00Z',
      reviewer_type: 'user',
      origin: 'community',
      upvotes: 0,
      downvotes: 0,
      report_count: 0,
      helpfulness_weight: 0,
      criteria_ratings: {
        display: 4.5,
        camera: 4,
        battery: 4,
        performance: 4.5,
        value: 3.5,
      },
      verdict: 'unanalyzed',
      fake_probability: null,
      flag_category: 'authentic',
      reason: null,
      signals: null,
      include_in_rating: false,
    };

    const allReviews = [...crawled, pendingOwnReview];
    const unownedOrder = orderFilteredReviewsForDisplay(allReviews, {
      sortMode: 'weight_desc',
    });
    assert.notEqual(
      unownedOrder[0]?.id,
      pendingOwnReview.id,
      'unowned weight-0 unanalyzed review ranks behind quality-weighted reviews'
    );

    const ownedByAccountOrder = orderFilteredReviewsForDisplay(allReviews, {
      sortMode: 'weight_desc',
      myReviewIds: new Set([pendingOwnReview.id.toUpperCase()]),
    });
    assert.equal(
      ownedByAccountOrder[0]?.id,
      pendingOwnReview.id,
      'uppercase UUID in myReviewIds must still match lowercase review.id'
    );

    const ownedBySessionOrder = orderFilteredReviewsForDisplay(allReviews, {
      sortMode: 'weight_desc',
      sessionOwnedReviewIds: new Set([pendingOwnReview.id]),
    });
    assert.equal(ownedBySessionOrder[0]?.id, pendingOwnReview.id);

    const ratingAscOrder = orderFilteredReviewsForDisplay(allReviews, {
      sortMode: 'rating_asc',
      myReviewIds: new Set([pendingOwnReview.id]),
    });
    assert.equal(ratingAscOrder[0]?.rating_star, 4);

    const sectionHtml = renderProductDetailWithIntl(
      'en',
      React.createElement(JReviewsSection, {
        masterProductId: '99999999-8888-4777-8666-555555555555',
        categorySlug: 'smartphones',
        reviewCategorySlug: 'smartphones',
        productSlug: 'apple-iphone-16-128gb',
        productName: 'Apple iPhone 16 128GB',
        averageRating: 4.6,
        userRatingWeighted: 4.6,
        expertRating: null,
        authenticReviewCount: 10,
        ignoredReviewCount: 0,
        reviews: allReviews,
        summary: SAMPLE_SUMMARY,
        initialMyReviewIds: [pendingOwnReview.id],
      })
    );
    assert.ok(
      sectionHtml.includes('First Reviewer Pilot'),
      'writer-owned pending review must render on page 1 even with 10 crawled reviews'
    );
    assert.ok(
      sectionHtml.includes(
        (enMessages as { reviews: { flagPendingLabel: string } }).reviews
          .flagPendingLabel
      ),
      'pending moderation badge must render for unanalyzed community review'
    );
  });
});

describe('DOS/Rate#4176 Stage 3 - Client Helpful Vote Validation, Rollback, & Guest Promotion', () => {
  test('isValidReviewVoteSuccessPayload rejects malformed or null-coercible 200 responses', () => {
    assert.equal(
      isValidReviewVoteSuccessPayload({
        ok: true,
        upvotes: 3,
        downvotes: 0,
        reports: 0,
        helpfulnessWeight: 1.22,
      }),
      true
    );
    for (const invalidPayload of [
      null,
      undefined,
      [],
      { ok: false, upvotes: 1, downvotes: 0, reports: 0, helpfulnessWeight: 1 },
      { ok: true },
      {
        ok: true,
        upvotes: null,
        downvotes: 0,
        reports: 0,
        helpfulnessWeight: 1.1,
      },
      {
        ok: true,
        upvotes: -1,
        downvotes: 0,
        reports: 0,
        helpfulnessWeight: 1.1,
      },
      {
        ok: true,
        upvotes: 1,
        downvotes: 0,
        reports: 0,
        helpfulnessWeight: Number.NaN,
      },
    ]) {
      assert.equal(
        isValidReviewVoteSuccessPayload(invalidPayload),
        false,
        `must reject malformed vote payload: ${JSON.stringify(invalidPayload)}`
      );
    }
  });

  test('resolveReviewVoteTransition, scrubVoteFromPersistedMap, and rollbackOptimisticReviewVote preserve concurrent edits and promote guest 401 simulations cleanly', () => {
    const baseReview = makeCrawledSmartphoneReviews(1)[0]!;
    const reviewId = baseReview.id;

    // 1. Guest clicks Helpful (`up`) while signed out: optimistic storage gets scrubbed on 401.
    const optimisticStorageJson = JSON.stringify({ [reviewId]: 'up' });
    const scrubbedAfter401 = scrubVoteFromPersistedMap(
      optimisticStorageJson,
      reviewId,
      null
    );
    assert.deepEqual(
      scrubbedAfter401,
      {},
      '401 guest simulation must be scrubbed from persisted localStorage so post-login mount does not treat it as an account vote'
    );

    // 2. If user signs in within the same SPA session while guest simulation is still in memory,
    // clicking Helpful casts a real `up` vote instead of sending `clear`.
    const guestSimSet = new Set<string>([reviewId]);
    const promoteTransition = resolveReviewVoteTransition({
      reviewId,
      clickedVote: 'up',
      userVotes: { [reviewId]: 'up' },
      guestSimulatedIds: guestSimSet,
      hasActiveSession: true,
    });
    assert.equal(promoteTransition.isPromotingGuestSimulation, true);
    assert.equal(promoteTransition.accountPrevVote, null);
    assert.equal(promoteTransition.nextAction, 'up');

    // Once promoted (`guestSimSet` cleared), clicking Helpful again toggles off (`clear`).
    const toggleOffTransition = resolveReviewVoteTransition({
      reviewId,
      clickedVote: 'up',
      userVotes: { [reviewId]: 'up' },
      guestSimulatedIds: new Set<string>(),
      hasActiveSession: true,
    });
    assert.equal(toggleOffTransition.isPromotingGuestSimulation, false);
    assert.equal(toggleOffTransition.accountPrevVote, 'up');
    assert.equal(toggleOffTransition.nextAction, 'clear');

    // 3. Optimistic vote + concurrent content edit rollback safety:
    const optimisticVoted = applyOptimisticReviewVote(baseReview, null, 'up');
    assert.equal(optimisticVoted.upvotes, baseReview.upvotes + 1);

    const concurrentlyEditedWhileVoteInFlight: ReviewItem = {
      ...optimisticVoted,
      rating_star: 4,
      comment: 'Updated smartphone battery notes after 2 weeks of travel.',
      writer_verdict: 'Updated verdict after travel.',
    };

    const rolledBack = rollbackOptimisticReviewVote(
      concurrentlyEditedWhileVoteInFlight,
      baseReview,
      false,
      null
    );
    assert.equal(rolledBack.upvotes, baseReview.upvotes);
    assert.equal(rolledBack.downvotes, baseReview.downvotes);
    assert.equal(rolledBack.report_count, baseReview.report_count);
    assert.equal(rolledBack.helpfulness_weight, baseReview.helpfulness_weight);
    assert.equal(
      rolledBack.comment,
      'Updated smartphone battery notes after 2 weeks of travel.',
      'vote rollback must never overwrite concurrent review content edits'
    );
    assert.equal(rolledBack.rating_star, 4);
    assert.equal(rolledBack.writer_verdict, 'Updated verdict after travel.');

    // 4. Failed guest-simulation promotion rolls the simulated +1 back to server baseline.
    const guestSimulatedReview: ReviewItem = {
      ...baseReview,
      upvotes: baseReview.upvotes + 1,
    };
    const rolledBackGuestPromo = rollbackOptimisticReviewVote(
      guestSimulatedReview,
      guestSimulatedReview,
      true,
      'up'
    );
    assert.equal(rolledBackGuestPromo.upvotes, baseReview.upvotes);
  });
});

describe('DOS/Rate#4176 Stage 2, 3, & 4 - API Route Handlers & Watchlist Cloud Sync', () => {
  test('POST /api/v1/rate/reviews, POST /api/reviews/[id]/vote, and POST /api/v1/rate/watchlist enforce auth, Cache-Control: private, no-store, idempotency, and honest responses', async () => {
    const savedEnv = {
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
      SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
      NEXT_PUBLIC_RATE_REVIEW_FORM_V2:
        process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2,
      RATE_ITEM_MODEL: process.env.RATE_ITEM_MODEL,
      RATE_ALERT_UNSUBSCRIBE_SECRET: process.env.RATE_ALERT_UNSUBSCRIBE_SECRET,
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      RESEND_AUDIENCE_ID: process.env.RESEND_AUDIENCE_ID,
      RATE_UNSUBSCRIBE_WEBHOOK_URL: process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL,
    };
    const origFetch = globalThis.fetch;

    const SUPABASE_URL = 'https://stub-4176.supabase.test';
    const ANON_KEY = 'anon-4176-key';
    const SERVICE_KEY = ['service', 'role', '4176', 'stub'].join('-');
    const ELIGIBLE_TOKEN = 'eligible-pilot-token';
    const FRESH_USER_TOKEN = 'fresh-under-7d-token';
    const UNVERIFIED_EMAIL_TOKEN = 'unverified-email-token';
    const MASTER_ID = '99999999-8888-4777-8666-555555555555';
    const PHONES_CAT_ID = '77777777-8888-4777-8666-555555555555';
    const REVIEW_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const LISTING_ID = '88888888-7777-4666-8555-111111111111';

    let storedVote: {
      vote: 'up' | 'down' | null;
      reported: boolean;
      report_reason: string | null;
    } | null = null;
    let voteUpsertCount = 0;
    let voteDeleteCount = 0;
    const recordedCalls: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body: unknown;
    }> = [];

    const jsonRes = (
      status: number,
      payload: unknown,
      extraHeaders?: Record<string, string>
    ) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json', ...extraHeaders },
      });

    try {
      process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
      process.env.SUPABASE_SECRET_KEY = SERVICE_KEY;
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
      process.env.RATE_ITEM_MODEL = '0';

      globalThis.fetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit
      ) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const method = init?.method || 'GET';
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        let body: unknown = null;
        if (typeof init?.body === 'string') {
          try {
            body = JSON.parse(init.body);
          } catch {
            body = init.body;
          }
        }
        recordedCalls.push({ url, method, headers, body });

        const parsedUrl = new URL(url);
        if (parsedUrl.origin === 'https://api.resend.com') {
          return jsonRes(200, { id: 'contact_4176' });
        }

        const { pathname, searchParams } = parsedUrl;
        const isSingleObject = headers.accept?.includes(
          'application/vnd.pgrst.object+json'
        );

        if (pathname === '/auth/v1/user') {
          if (headers.authorization === `Bearer ${ELIGIBLE_TOKEN}`) {
            return jsonRes(200, {
              id: '11111111-2222-4333-8444-555555555555',
              email: 'pilot@rate.test',
              aud: 'authenticated',
              role: 'authenticated',
              created_at: '2026-01-01T00:00:00Z',
              email_confirmed_at: '2026-01-01T00:00:00Z',
            });
          }
          if (headers.authorization === `Bearer ${FRESH_USER_TOKEN}`) {
            return jsonRes(200, {
              id: '22222222-3333-4444-8555-666666666666',
              email: 'newbie@rate.test',
              aud: 'authenticated',
              role: 'authenticated',
              created_at: new Date(Date.now() - 3_600_000).toISOString(),
              email_confirmed_at: new Date(
                Date.now() - 3_600_000
              ).toISOString(),
            });
          }
          if (headers.authorization === `Bearer ${UNVERIFIED_EMAIL_TOKEN}`) {
            return jsonRes(200, {
              id: '33333333-4444-4555-8666-777777777777',
              email: 'unverified@rate.test',
              aud: 'authenticated',
              role: 'authenticated',
              created_at: '2026-01-01T00:00:00Z',
            });
          }
          return jsonRes(401, { code: 401, msg: 'invalid JWT' });
        }

        if (pathname === '/rest/v1/rpc/submit_community_review_v2') {
          const reqBody = body as Record<string, unknown>;
          return jsonRes(200, {
            id: REVIEW_ID,
            author_name: reqBody.p_author_name,
            rating_star: reqBody.p_rating_star,
            comment: reqBody.p_verdict,
            writer_verdict: reqBody.p_verdict,
            writer_pros: reqBody.p_pros,
            writer_cons: reqBody.p_cons,
            criteria_ratings: reqBody.p_criteria_ratings,
            reviewer_type: 'user',
            origin: 'community',
            verdict: 'unanalyzed',
            flag_category: null,
            include_in_rating: false,
            helpfulness_weight: 0,
            created_at: '2026-12-16T11:30:00Z',
          });
        }

        if (pathname === '/rest/v1/rpc/upsert_price_alert') {
          if (headers.authorization === `Bearer ${UNVERIFIED_EMAIL_TOKEN}`) {
            return jsonRes(400, {
              code: '22023',
              message: 'email confirmation required',
            });
          }
          const reqBody = body as Record<string, unknown>;
          return jsonRes(200, {
            id: '44444444-5555-4666-8777-888888888888',
            master_product_id: MASTER_ID,
            product_slug: reqBody.p_product_slug,
            target_price: reqBody.p_target_price,
            locale: reqBody.p_locale,
            is_active: true,
          });
        }

        if (pathname === '/rest/v1/categories') {
          const cat = { id: PHONES_CAT_ID, slug: 'smartphones' };
          return jsonRes(200, isSingleObject ? cat : [cat]);
        }

        if (pathname === '/rest/v1/master_products') {
          const master = {
            id: MASTER_ID,
            category_id: PHONES_CAT_ID,
            slug: 'apple-iphone-16-128gb',
            name: 'Apple iPhone 16 128GB',
            brand: 'Apple',
            status: 'published',
            min_price: 20500000,
            max_price: 22990000,
            merchant_count: 3,
            specifications: {},
            key_specs: {},
          };
          return jsonRes(200, isSingleObject ? master : [master]);
        }

        if (pathname === '/rest/v1/products') {
          const listing = {
            id: LISTING_ID,
            cluster_id: MASTER_ID,
            platform: 'shopee',
            price: 20500000,
            original_price: 22990000,
            in_stock: true,
            url: 'https://shopee.vn/iphone-16',
            seller_name: 'Apple Flagship Store',
          };
          if (isSingleObject) return jsonRes(200, listing);
          const page =
            !headers.range || headers.range === '0-999' ? [listing] : [];
          return jsonRes(200, page, { 'content-range': '0-0/1' });
        }

        if (pathname === '/rest/v1/review_votes') {
          if (method === 'GET') {
            return jsonRes(
              200,
              isSingleObject ? storedVote : storedVote ? [storedVote] : []
            );
          }
          if (method === 'POST') {
            voteUpsertCount += 1;
            const row = body as {
              vote: 'up' | 'down' | null;
              reported: boolean;
              report_reason: string | null;
            };
            storedVote = {
              vote: row.vote,
              reported: row.reported,
              report_reason: row.report_reason,
            };
            return jsonRes(201, [storedVote]);
          }
          if (method === 'DELETE') {
            const hadVote = storedVote !== null;
            if (hadVote) voteDeleteCount += 1;
            storedVote = null;
            return jsonRes(200, [], {
              'content-range': hadVote ? '0-0/1' : '*/0',
            });
          }
        }

        if (pathname === '/rest/v1/reviews') {
          if (searchParams.get('id') === `eq.${REVIEW_ID}`) {
            const revRow = {
              id: REVIEW_ID,
              product_id: LISTING_ID,
              item_id: null,
              upvotes: storedVote?.vote === 'up' ? 1 : 0,
              downvotes: storedVote?.vote === 'down' ? 1 : 0,
              report_count: storedVote?.reported ? 1 : 0,
              helpfulness_weight: storedVote?.vote === 'up' ? 1.15 : 1,
            };
            return jsonRes(200, isSingleObject ? revRow : [revRow]);
          }
        }

        return jsonRes(200, isSingleObject ? null : []);
      }) as typeof fetch;

      const { POST: postReview } =
        await import('../../../app/api/v1/rate/reviews/route');
      const { POST: postVote } =
        await import('../../../app/api/reviews/[id]/vote/route');
      const { POST: postWatchlist } =
        await import('../../../app/api/v1/rate/watchlist/route');
      const { POST: postUnsubscribe } =
        await import('../../../app/api/v1/rate/watchlist/unsubscribe/route');

      // --- Stage 2 API: POST /api/v1/rate/reviews ---
      const validSmartphoneV2Body = {
        masterProductId: MASTER_ID,
        formVersion: 2,
        authorName: 'Pilot Reviewer',
        ratingStar: 4,
        criteriaRatings: {
          performance: 4.5,
          camera: 4,
          battery: 4.5,
          display: 4,
          value: 3.5,
        },
        verdict:
          'Balanced compact flagship with reliable battery life and clean OLED.',
        pros: ['All-day battery on 5G and Wi-Fi'],
        cons: ['60Hz refresh rate feels dated at this price'],
      };

      const unauthReviewRes = await postReview(
        new NextRequest('https://rate.vn/api/v1/rate/reviews', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(validSmartphoneV2Body),
        })
      );
      assert.equal(unauthReviewRes.status, 401);
      assert.equal(
        unauthReviewRes.headers.get('cache-control'),
        'private, no-store'
      );
      assert.equal((await unauthReviewRes.json()).code, 'AUTH_REQUIRED');

      const okReviewRes = await postReview(
        new NextRequest('https://rate.vn/api/v1/rate/reviews', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${ELIGIBLE_TOKEN}`,
          },
          body: JSON.stringify(validSmartphoneV2Body),
        })
      );
      assert.equal(okReviewRes.status, 200);
      assert.equal(
        okReviewRes.headers.get('cache-control'),
        'private, no-store'
      );
      const reviewPayload = await okReviewRes.json();
      assert.equal(reviewPayload.ok, true);
      assert.equal(reviewPayload.review.origin, 'community');
      assert.equal(reviewPayload.review.verdict, 'unanalyzed');
      assert.equal(reviewPayload.review.include_in_rating, false);
      assert.equal(reviewPayload.review.helpfulness_weight, 0);

      // --- Stage 3 API: POST /api/reviews/[id]/vote ---
      const voteCtx = { params: Promise.resolve({ id: REVIEW_ID }) };

      const unauthVoteRes = await postVote(
        new NextRequest(`https://rate.vn/api/reviews/${REVIEW_ID}/vote`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ voteType: 'up' }),
        }),
        voteCtx
      );
      assert.equal(unauthVoteRes.status, 401);
      assert.equal(
        unauthVoteRes.headers.get('cache-control'),
        'private, no-store'
      );

      const ineligibleVoteRes = await postVote(
        new NextRequest(`https://rate.vn/api/reviews/${REVIEW_ID}/vote`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${FRESH_USER_TOKEN}`,
          },
          body: JSON.stringify({ voteType: 'up' }),
        }),
        voteCtx
      );
      assert.equal(ineligibleVoteRes.status, 403);
      assert.equal(
        ineligibleVoteRes.headers.get('cache-control'),
        'private, no-store'
      );
      assert.equal((await ineligibleVoteRes.json()).code, 'VOTER_NOT_ELIGIBLE');
      assert.equal(voteUpsertCount, 0);

      const firstUpRes = await postVote(
        new NextRequest(`https://rate.vn/api/reviews/${REVIEW_ID}/vote`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${ELIGIBLE_TOKEN}`,
          },
          body: JSON.stringify({ voteType: 'up' }),
        }),
        voteCtx
      );
      assert.equal(firstUpRes.status, 200);
      assert.equal(
        firstUpRes.headers.get('cache-control'),
        'private, no-store'
      );
      const firstUpJson = await firstUpRes.json();
      assert.equal(firstUpJson.ok, true);
      assert.equal(firstUpJson.upvotes, 1);
      assert.equal(firstUpJson.downvotes, 0);
      assert.equal(firstUpJson.helpfulnessWeight, 1.15);
      assert.equal(voteUpsertCount, 1);

      // Idempotent repeat of the exact same `up` vote performs zero new DB writes.
      const repeatUpRes = await postVote(
        new NextRequest(`https://rate.vn/api/reviews/${REVIEW_ID}/vote`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${ELIGIBLE_TOKEN}`,
          },
          body: JSON.stringify({ voteType: 'up' }),
        }),
        voteCtx
      );
      assert.equal(repeatUpRes.status, 200);
      const repeatUpJson = await repeatUpRes.json();
      assert.equal(repeatUpJson.ok, true);
      assert.equal(repeatUpJson.upvotes, 1);
      assert.equal(
        voteUpsertCount,
        1,
        'repeating the same vote must be idempotent without re-upserting'
      );

      // Toggle off (`clear`) deletes the vote and updates counters back to 0.
      const clearVoteRes = await postVote(
        new NextRequest(`https://rate.vn/api/reviews/${REVIEW_ID}/vote`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${ELIGIBLE_TOKEN}`,
          },
          body: JSON.stringify({ voteType: 'clear' }),
        }),
        voteCtx
      );
      assert.equal(clearVoteRes.status, 200);
      const clearVoteJson = await clearVoteRes.json();
      assert.equal(clearVoteJson.ok, true);
      assert.equal(clearVoteJson.upvotes, 0);
      assert.equal(voteDeleteCount, 1);

      // --- Stage 4 API: POST /api/v1/rate/watchlist & unsubscribe ---
      const unauthWatchRes = await postWatchlist(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            slug: 'apple-iphone-16-128gb',
            targetPrice: 19500000,
            locale: 'vi',
          }),
        })
      );
      assert.equal(unauthWatchRes.status, 401);
      assert.equal(
        unauthWatchRes.headers.get('cache-control'),
        'private, no-store'
      );

      const unverifiedWatchRes = await postWatchlist(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${UNVERIFIED_EMAIL_TOKEN}`,
          },
          body: JSON.stringify({
            slug: 'apple-iphone-16-128gb',
            targetPrice: 19500000,
            locale: 'vi',
          }),
        })
      );
      assert.equal(unverifiedWatchRes.status, 422);
      assert.equal(
        unverifiedWatchRes.headers.get('cache-control'),
        'private, no-store'
      );
      assert.equal(
        (await unverifiedWatchRes.json()).code,
        'EMAIL_NOT_VERIFIED'
      );

      const okWatchRes = await postWatchlist(
        new NextRequest('https://rate.vn/api/v1/rate/watchlist', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${ELIGIBLE_TOKEN}`,
          },
          body: JSON.stringify({
            slug: 'apple-iphone-16-128gb',
            targetPrice: 19500000,
            locale: 'vi',
          }),
        })
      );
      assert.equal(okWatchRes.status, 200);
      assert.equal(
        okWatchRes.headers.get('cache-control'),
        'private, no-store'
      );
      const okWatchJson = await okWatchRes.json();
      assert.equal(okWatchJson.ok, true);
      assert.equal(okWatchJson.persistedInCloud, true);

      assert.ok(
        recordedCalls
          .filter(
            (c) => new URL(c.url).origin === SUPABASE_URL && c.method === 'POST'
          )
          .every((c) => !JSON.stringify(c.headers).includes(SERVICE_KEY)),
        'no write request may ever use the service-role key'
      );

      const testHmacInput = Array.from({ length: 32 }, (_, idx) =>
        String(idx % 10)
      ).join('');
      process.env.RATE_ALERT_UNSUBSCRIBE_SECRET = testHmacInput;
      process.env.RESEND_API_KEY = ['resend', 'stub', '4176'].join('-');
      process.env.RESEND_AUDIENCE_ID = 'aud_4176';
      delete process.env.RATE_UNSUBSCRIBE_WEBHOOK_URL;
      const nowSec = Math.floor(Date.now() / 1000);
      const unsubToken = signAlertUnsubscribeToken(
        {
          aid: '44444444-5555-4666-8777-888888888888',
          email: 'pilot@rate.test',
          mid: MASTER_ID,
          iat: nowSec - 30,
          exp: nowSec + 3600,
        },
        testHmacInput
      );
      const unsubRes = await postUnsubscribe(
        new NextRequest(
          `https://rate.vn/api/v1/rate/watchlist/unsubscribe?token=${encodeURIComponent(unsubToken)}`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-forwarded-for': '198.51.100.76',
            },
            body: 'List-Unsubscribe=One-Click',
          }
        )
      );
      assert.equal(unsubRes.status, 200);
      assert.equal(unsubRes.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await unsubRes.json(), {
        ok: true,
        unsubscribed: true,
      });
    } finally {
      globalThis.fetch = origFetch;
      for (const [key, val] of Object.entries(savedEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
  });

  test('Stage 4 UI & helpers: PriceWatchPopover renders unwatched/watched smartphone controls and WatchlistWorkspace renders localized 401 cloud sign-in CTA', () => {
    assert.equal(
      buildWatchlistSignInHref({ pathname: '/watchlist' }),
      '/login?callbackUrl=%2Fwatchlist'
    );
    assert.equal(
      buildWatchlistSignInHref({ pathname: '/en/watchlist' }),
      '/login?callbackUrl=%2Fen%2Fwatchlist'
    );
    assert.equal(
      buildWatchlistSignInHref({ pathname: '/cs/watchlist' }),
      '/login?callbackUrl=%2Fcs%2Fwatchlist'
    );
    for (const unsafeLoc of [
      null,
      {},
      { pathname: '//evil.example/watchlist' },
      { pathname: '/smartphones/apple-iphone-16-128gb' },
      { pathname: '/login' },
    ]) {
      assert.equal(
        buildWatchlistSignInHref(unsafeLoc),
        '/login?callbackUrl=%2Fwatchlist'
      );
    }

    const sampleWatchedSmartphone: WatchlistItem = {
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      categoryPath: '/smartphones',
      thumbnail: null,
      priceWhenAdded: 20_500_000,
      targetPrice: 19_475_000,
      currency: 'VND',
      addedAt: '2026-12-16T10:00:00.000Z',
    };
    const sampleCatalogSmartphone = {
      id: '99999999-8888-4777-8666-555555555555',
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      model: 'iPhone 16 128GB',
      category_id: '77777777-8888-4777-8666-555555555555',
      status: 'published',
      min_price: 20_500_000,
      max_price: 22_990_000,
      rating_score: 4.6,
      user_rating_weighted: 4.6,
      average_rating: 4.6,
      authentic_review_count: 12,
      total_reviews: 14,
      expert_rating: 8.8,
      merchant_count: 3,
      created_at: '2026-10-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
      specifications: {},
      metadata: { category_slug: 'smartphones' },
    } as unknown as MasterProduct;

    const dummyContainerRef = { current: null };
    const dummyTriggerRef = { current: null };

    for (const locale of ['vi', 'en', 'cs'] as const) {
      const watchlistDict = (
        LOCALE_MESSAGES[locale] as {
          watchlist: {
            viewWatchlistLink: string;
            unwatchBtn: string;
            saveTargetBtn: string;
            cloudNeedLogin: string;
            cloudSignInCta: string;
          };
        }
      ).watchlist;
      const watchlistMessages = pickClientMessages(
        LOCALE_MESSAGES[locale],
        'watchlist'
      );
      const Provider = NextIntlClientProvider as React.ComponentType<{
        locale: string;
        messages: typeof watchlistMessages;
        timeZone: string;
        children?: React.ReactNode;
      }>;

      const unwatchedPopoverHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: MOCK_APP_ROUTER },
          React.createElement(
            Provider,
            {
              locale,
              messages: watchlistMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(PriceWatchPopover, {
              containerRef: dummyContainerRef,
              triggerBtnRef: dummyTriggerRef,
              editorId: 'pw-editor-4176',
              targetInputId: 'pw-input-4176',
              slug: 'apple-iphone-16-128gb',
              name: 'Apple iPhone 16 128GB',
              brand: 'Apple',
              categoryPath: '/smartphones',
              thumbnail: null,
              currentMinPrice: 20_500_000,
              currency: 'VND',
              priceUnit: null,
              watchedItem: null,
              onClose: () => {},
            })
          )
        )
      );
      assert.ok(
        unwatchedPopoverHtml.includes('href="/watchlist"') &&
          unwatchedPopoverHtml.includes(watchlistDict.viewWatchlistLink) &&
          unwatchedPopoverHtml.includes(watchlistDict.saveTargetBtn),
        `[${locale}] unwatched PriceWatchPopover must expose /watchlist link and save button`
      );

      const watchedPopoverHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: MOCK_APP_ROUTER },
          React.createElement(
            Provider,
            {
              locale,
              messages: watchlistMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(PriceWatchPopover, {
              containerRef: dummyContainerRef,
              triggerBtnRef: dummyTriggerRef,
              editorId: 'pw-editor-4176',
              targetInputId: 'pw-input-4176',
              slug: 'apple-iphone-16-128gb',
              name: 'Apple iPhone 16 128GB',
              brand: 'Apple',
              categoryPath: '/smartphones',
              thumbnail: null,
              currentMinPrice: 20_500_000,
              currency: 'VND',
              priceUnit: null,
              watchedItem: sampleWatchedSmartphone,
              onClose: () => {},
            })
          )
        )
      );
      assert.ok(
        watchedPopoverHtml.includes('value="19475000"') &&
          watchedPopoverHtml.includes(watchlistDict.unwatchBtn) &&
          watchedPopoverHtml.includes(watchlistDict.saveTargetBtn),
        `[${locale}] watched PriceWatchPopover must initialize watched targetPrice and expose Unwatch + Save`
      );

      const workspace401Html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: MOCK_APP_ROUTER },
          React.createElement(
            Provider,
            {
              locale,
              messages: watchlistMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(WatchlistWorkspace, {
              catalogProducts: [sampleCatalogSmartphone],
              locale,
              initialItems: [sampleWatchedSmartphone],
              initialCloudSyncStatus: {
                ok: false,
                message: watchlistDict.cloudNeedLogin,
                needsLogin: true,
              },
            })
          )
        )
      );
      assert.ok(
        workspace401Html.includes('data-testid="watchlist-cloud-signin-cta"'),
        `[${locale}] WatchlistWorkspace must render watchlist-cloud-signin-cta on 401`
      );
      assert.ok(
        workspace401Html.includes('href="/login?callbackUrl=%2Fwatchlist"'),
        `[${locale}] watchlist-cloud-signin-cta must return shoppers to /watchlist after login`
      );
      assert.ok(
        workspace401Html.includes(watchlistDict.cloudSignInCta),
        `[${locale}] watchlist-cloud-signin-cta must render localized label`
      );
      assert.equal(
        /8\.8\s*\/\s*10/.test(workspace401Html),
        false,
        `[${locale}] WatchlistWorkspace must never render raw /10 expert scores`
      );
    }
  });
});
