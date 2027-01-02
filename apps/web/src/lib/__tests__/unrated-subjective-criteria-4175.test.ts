import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { PathnameContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import { getRatingCriteria } from '@repo/shared-data/rules';

import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import VersusInteractiveScoreboard from '../../components/compare/VersusInteractiveScoreboard';
import VersusScoreboardSsrFacade from '../../components/compare/VersusScoreboardSsrFacade';
import { scoreDealRow } from '../../components/deals/deals-scoring';
import LeaderboardExplorer from '../../components/leaderboard/LeaderboardExplorer';
import JReviewsSection, {
  type JReviewsSectionProps,
} from '../../components/reviews/JReviewsSection';
import JReviewsSsrFacade from '../../components/reviews/JReviewsSsrFacade';
import { BoundedSlidingWindowRateLimiter } from '../../server/rate/api-handler';
import {
  handleMcpHttpPost,
  type HandleMcpRequestOptions,
  type McpDataReaders,
} from '../../server/rate/mcp';
import { pickClientMessages } from '../client-messages';
import {
  AUTOMATED_BENCHMARK_METHODOLOGY_URL,
  AUTOMATED_PLACE_AND_SERVICE_BENCHMARK_CATEGORIES,
  OBJECTIVE_PLACE_BENCHMARK_CRITERIA_KEYS,
  OBJECTIVE_REAL_ESTATE_PROJECT_BENCHMARK_CRITERIA_KEYS,
  UNIVERSAL_SUBJECTIVE_HUMAN_CRITERIA_KEYS,
  expertCriterionToStars5,
  extractObjectiveAutomatedBenchmarkCriteria5,
  extractStoredCommunityCriteria5,
  filterExpertCriteriaScoresForOrigin,
  hasSubjectiveAutomatedBenchmarkCriteria,
  isSubjectiveAutomatedBenchmarkCriterion,
  readStoredCommunityCriterionScore5,
  type ExpertCitationItem,
} from '../expert-citations';
import { withDealRow, withLeaderboardRow } from '../hero-products';
import type { ItemCatalogRow } from '../item-directory';
import {
  computeCategoryCriteriaScores,
  computeJReviewsCriteriaScores,
  scoreMasterProductForLeaderboard,
} from '../leaderboard-engine';
import { renderProductMarkdown, renderVersusMarkdown } from '../markdown-view';
import type { MasterProduct } from '../rate-api';
import type { ReviewItem } from '../rate-domain';
import { extractCategoryCriteriaScores } from '../use-case-weights';

type Locale = 'vi' | 'en';

const LOCALES: readonly Locale[] = ['vi', 'en'];

const CATALOGS: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
};

const NOT_RATED_YET_LABELS: Record<Locale, string> = {
  vi: 'Chưa có đánh giá',
  en: 'Not rated yet',
};

const TEN_SCALE_FORBIDDEN_RE =
  /(?:\/\s?10(?:\.0)?(?!\.\d)\b|\bout of 10\b|\b10[- ]point\b|\bthang (?:điểm )?10\b)/i;

const Provider = NextIntlClientProvider as unknown as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-4175-unrated-subjective-criteria',
};

function renderWithScope(
  locale: Locale,
  scope: 'productDetail' | 'compare' | 'leaderboard',
  element: React.ReactElement
): string {
  const messages = pickClientMessages(
    CATALOGS[locale],
    scope
  ) as unknown as Record<string, unknown>;
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        PathnameContext.Provider,
        { value: `/${locale}` },
        React.createElement(
          Provider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          element
        )
      )
    )
  );
}

function normalizeUseIds(html: string): string {
  const seen = new Map<string, string>();
  let nextIdx = 0;
  const replaceId = (rawId: string): string => {
    const existing = seen.get(rawId);
    if (existing) return existing;
    const token = `__ID_${nextIdx}__`;
    nextIdx += 1;
    seen.set(rawId, token);
    return token;
  };
  return html.replace(
    /\b(id|aria-labelledby|aria-controls)="([^"]+)"/g,
    (_m, attr: string, val: string) => `${attr}="${replaceId(val)}"`
  );
}

async function withMockedNextRouting<T>(fn: () => Promise<T>): Promise<T> {
  const mod = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = mod._load;
  mod._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === 'next/navigation') {
      return {
        useSearchParams: () => new URLSearchParams(),
        usePathname: () => '/compare/clinic-a-vs-clinic-b',
        useRouter: () => mockRouter,
      };
    }
    if (req === '@/lib/navigation') {
      return {
        Link: ({
          href,
          prefetch: _prefetch,
          children,
          ...rest
        }: {
          href: string;
          prefetch?: unknown;
          children?: React.ReactNode;
          [key: string]: unknown;
        }) => React.createElement('a', { href, ...rest }, children),
        usePathname: () => '/compare/clinic-a-vs-clinic-b',
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  try {
    return await fn();
  } finally {
    mod._load = origLoad;
  }
}

function makeAutomatedCitation(
  slug = 'rate-places-benchmark',
  overrides: Partial<ExpertCitationItem> = {}
): ExpertCitationItem {
  return {
    id: `cit-${slug}`,
    sourceSlug: slug,
    sourceName: `Rate Benchmark (${slug})`,
    sourceDomain: 'rate.vn',
    sourceKind: 'public_telemetry',
    sourceUrl: AUTOMATED_BENCHMARK_METHODOLOGY_URL,
    rawScore: 76,
    rawScaleMax: 100,
    normalizedScore5: 3.8,
    normalizedScore10: 7.6,
    testedVariantNote: null,
    publishedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

function makeExternalCitation(
  overrides: Partial<ExpertCitationItem> = {}
): ExpertCitationItem {
  return {
    id: 'cit-michelin',
    sourceSlug: 'michelin-guide',
    sourceName: 'Michelin Guide',
    sourceDomain: 'guide.michelin.com',
    sourceKind: 'editorial_publication',
    sourceUrl: 'https://guide.michelin.com/vn/en/review/sample-place',
    rawScore: 4.5,
    rawScaleMax: 5,
    normalizedScore5: 4.5,
    normalizedScore10: 9.0,
    testedVariantNote: 'Editorial inspection',
    publishedAt: '2026-11-20T00:00:00.000Z',
    ...overrides,
  };
}

function makePlaceMaster(
  overrides: Partial<MasterProduct> & {
    id: string;
    slug: string;
    name: string;
    categorySlug: string;
  }
): MasterProduct {
  const { categorySlug, ...rest } = overrides;
  return {
    brand: 'Rate Directory',
    model: rest.name,
    model_key: rest.slug,
    category_id: categorySlug,
    entity_type: 'place',
    images: [],
    specifications: { category_slug: categorySlug },
    metadata: { category_slug: categorySlug },
    min_price: 0,
    max_price: 0,
    merchant_count: 0,
    total_reviews: 0,
    average_rating: 0,
    rating_score: 0,
    user_rating_weighted: 0,
    authentic_review_count: 0,
    expert_rating: 7.6,
    expert_score_origin: 'automated_benchmark',
    status: 'published',
    updated_at: '2026-12-16T10:00:00.000Z',
    ...rest,
  } as MasterProduct;
}

function makeJReviewsBaseProps(
  overrides: Partial<JReviewsSectionProps>
): JReviewsSectionProps {
  return {
    masterProductId: '11111111-1111-4111-8111-111111114175',
    categorySlug: 'hospitals-clinics',
    reviewCategorySlug: 'hospitals-clinics',
    productSlug: 'tam-anh-general-hospital',
    productName: 'Tam Anh General Hospital',
    averageRating: 0,
    userRatingWeighted: 0,
    ratingScore: 0,
    expertRating: 3.8,
    expertReviewSummary: null,
    expertCitations: [makeAutomatedCitation('rate-places-benchmark')],
    authenticReviewCount: 0,
    ignoredReviewCount: 0,
    reviews: [],
    starCounts: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0, total: 0 },
    initialNextCursor: null,
    totalReviewCount: 0,
    summary: {
      total_analyzed: 0,
      authentic_pct: 0,
      suspicious_pct: 0,
      fake_pct: 0,
      pros: [],
      cons: [],
      ai_summary: '',
    },
    productPoints: [],
    productPointsReviewCount: 0,
    radarSignal: null,
    useReviewFormV2: true,
    ...overrides,
  };
}

describe('DOS/Rate#4175 unrated subjective criteria on automated place and service benchmarks', () => {
  it('classifies subjective vs objective automated benchmark criteria across all place, real-estate, and service categories', () => {
    for (const cat of AUTOMATED_PLACE_AND_SERVICE_BENCHMARK_CATEGORIES) {
      assert.equal(
        hasSubjectiveAutomatedBenchmarkCriteria(cat),
        true,
        `${cat} must be flagged as having subjective automated benchmark criteria`
      );
      const defs = getRatingCriteria(cat);
      assert.ok(defs.length > 0, `${cat} must define rating criteria`);
      for (const def of defs) {
        const expectedObjective = OBJECTIVE_PLACE_BENCHMARK_CRITERIA_KEYS.has(
          def.key
        );
        assert.equal(
          isSubjectiveAutomatedBenchmarkCriterion(cat, def.key),
          !expectedObjective,
          `${cat}.${def.key} subjective classification mismatch`
        );
      }
    }

    // Real-estate projects: location, legal_progress, amenities are objective; build_quality, management_ops, value are subjective
    assert.equal(
      hasSubjectiveAutomatedBenchmarkCriteria('real-estate-projects'),
      true
    );
    for (const def of getRatingCriteria('real-estate-projects')) {
      const expectedObjective =
        OBJECTIVE_REAL_ESTATE_PROJECT_BENCHMARK_CRITERIA_KEYS.has(def.key);
      assert.equal(
        isSubjectiveAutomatedBenchmarkCriterion(
          'real-estate-projects',
          def.key
        ),
        !expectedObjective,
        `real-estate-projects.${def.key} subjective classification mismatch`
      );
    }

    // Org/provider automated benchmarks strip universal subjective human-care criteria while retaining technical/financial metrics
    for (const cat of [
      'banks',
      'hosting-providers',
      'telecom-providers',
      'property-management',
      'real-estate-developers',
      'bank-savings',
      'credit-cards',
      'internet-telecom',
      'vps-hosting',
    ]) {
      assert.equal(hasSubjectiveAutomatedBenchmarkCriteria(cat), true);
      for (const key of UNIVERSAL_SUBJECTIVE_HUMAN_CRITERIA_KEYS) {
        assert.equal(isSubjectiveAutomatedBenchmarkCriterion(cat, key), true);
      }
    }
    assert.equal(
      isSubjectiveAutomatedBenchmarkCriterion(
        'hosting-providers',
        'uptime_reliability'
      ),
      false
    );
    assert.equal(
      isSubjectiveAutomatedBenchmarkCriterion(
        'telecom-providers',
        'network_speed'
      ),
      false
    );
    assert.equal(
      isSubjectiveAutomatedBenchmarkCriterion('banks', 'fees_transparency'),
      false
    );

    assert.equal(
      hasSubjectiveAutomatedBenchmarkCriteria('real-estate-contractors'),
      true
    );
    assert.equal(
      isSubjectiveAutomatedBenchmarkCriterion(
        'real-estate-contractors',
        'structural_quality'
      ),
      true
    );
    assert.equal(
      isSubjectiveAutomatedBenchmarkCriterion(
        'real-estate-contractors',
        'schedule_adherence'
      ),
      false
    );

    // Hardware benchmarks (smartphones, tvs, monitors) have no subjective place/human criteria
    assert.equal(hasSubjectiveAutomatedBenchmarkCriteria('smartphones'), false);
    assert.equal(hasSubjectiveAutomatedBenchmarkCriteria('tvs'), false);

    // Sanitization helper strips subjective formula keys on automated_benchmark only
    const storedCafeScores = {
      food_quality: 3.9,
      ambiance: 3.8,
      service_attitude: 4.1,
      hygiene: 4.0,
      location: 4.2,
      price: 4.0,
    };
    assert.deepEqual(
      filterExpertCriteriaScoresForOrigin(
        storedCafeScores,
        'cafes',
        'automated_benchmark'
      ),
      { location: 4.2 }
    );
    assert.deepEqual(
      extractObjectiveAutomatedBenchmarkCriteria5(
        storedCafeScores,
        'cafes',
        'automated_benchmark'
      ),
      { location: 4.2 }
    );

    // External expert and mixed origins retain all criteria untouched
    assert.deepEqual(
      filterExpertCriteriaScoresForOrigin(
        storedCafeScores,
        'cafes',
        'external_expert'
      ),
      storedCafeScores
    );
    assert.deepEqual(
      filterExpertCriteriaScoresForOrigin(storedCafeScores, 'cafes', 'mixed'),
      storedCafeScores
    );

    // Hostile prototype-polluted / malformed inputs
    const polluted = Object.create({ location: 9.0, hygiene: 9.0 });
    assert.deepEqual(
      filterExpertCriteriaScoresForOrigin(
        polluted,
        'cafes',
        'automated_benchmark'
      ),
      {}
    );
    assert.deepEqual(
      extractObjectiveAutomatedBenchmarkCriteria5(
        polluted,
        'cafes',
        'automated_benchmark'
      ),
      {}
    );

    // The stored precision is kept, so 1-decimal display rounds once (4.345 -> 4.3, not 4.35 -> 4.4)
    assert.deepEqual(
      extractObjectiveAutomatedBenchmarkCriteria5(
        { location: 4.345, hygiene: 4.345 },
        'cafes',
        'automated_benchmark'
      ),
      { location: 4.345 }
    );

    // DOS/Rate#7222: stored values are already out of 5 and are never halved.
    // Values are the ones stored in Production for these two pages.
    assert.deepEqual(
      extractObjectiveAutomatedBenchmarkCriteria5(
        { legal_progress: 4.6, location: 4.1, amenities: 3.9 },
        'real-estate-projects',
        'automated_benchmark'
      ),
      { legal_progress: 4.6, location: 4.1, amenities: 3.9 }
    );
    assert.deepEqual(
      extractObjectiveAutomatedBenchmarkCriteria5(
        { location: 3.98 },
        'hotels',
        'automated_benchmark'
      ),
      { location: 3.98 }
    );
    assert.equal(expertCriterionToStars5(5), 5);
    assert.equal(expertCriterionToStars5(1.51), 1.51);
    // Above 5 is outside the stored contract and only then read as legacy 0-10
    assert.equal(expertCriterionToStars5(8.4), 4.2);
    for (const bad of [0, -1, 10.1, NaN, Infinity]) {
      assert.equal(expertCriterionToStars5(bad), null);
    }

    // Stored community alias extraction (`value` -> `price` on cafes)
    assert.equal(
      readStoredCommunityCriterionScore5(
        { value: { score: 4.8, writers: 5 } },
        'cafes',
        'price',
        1
      ),
      4.8
    );
    assert.deepEqual(
      extractStoredCommunityCriteria5(
        {
          value: { score: 4.8, writers: 5 },
          hygiene: { score: 4.6, writers: 0 },
        },
        'cafes',
        ['price', 'hygiene'],
        1
      ),
      { price: 4.8 }
    );
  });

  it('suppresses formula subjective criteria across leaderboard, use-case weights, deals, and hero-products while preserving user and external expert ratings', () => {
    // 1. Pre-resync hospital (all 5 criteria subjective) with formula-populated expert_criteria_scores
    const preResyncHospital = makePlaceMaster({
      id: 'hosp-4175-pre',
      slug: 'clinic-pre-resync-4175',
      name: 'Clinic Pre Resync 4175',
      categorySlug: 'hospitals-clinics',
      expert_criteria_scores: {
        service_quality: 4.1,
        hygiene: 4.3,
        speed: 3.7,
        service_attitude: 4.0,
        transparency: 3.9,
      },
    });

    const expectedEmptyHosp = {
      service_quality: null,
      hygiene: null,
      speed: null,
      service_attitude: null,
      transparency: null,
    };
    assert.deepEqual(
      computeCategoryCriteriaScores(preResyncHospital),
      expectedEmptyHosp
    );
    assert.deepEqual(
      extractCategoryCriteriaScores(preResyncHospital, 'hospitals-clinics'),
      expectedEmptyHosp
    );
    assert.deepEqual(
      scoreDealRow(preResyncHospital).categoryCriteria,
      expectedEmptyHosp
    );
    const hospHeroDeal = withDealRow(preResyncHospital);
    assert.equal(
      Object.prototype.hasOwnProperty.call(
        hospHeroDeal,
        'expert_criteria_scores'
      ),
      false,
      'withDealRow must omit empty expert_criteria_scores after stripping all subjective hospital keys'
    );

    // 2. Pre-resync cafe (location objective, 5 others subjective including price->value alias)
    const preResyncCafe = makePlaceMaster({
      id: 'cafe-4175-pre',
      slug: 'cafe-pre-resync-4175',
      name: 'Cafe Pre Resync 4175',
      categorySlug: 'cafes',
      expert_criteria_scores: {
        food_quality: 4.0,
        ambiance: 3.9,
        service_attitude: 4.2,
        hygiene: 4.1,
        location: 4.3,
        price: 4.1,
      },
    });
    assert.deepEqual(computeCategoryCriteriaScores(preResyncCafe), {
      food_quality: null,
      ambiance: null,
      service_attitude: null,
      hygiene: null,
      location: 4.3,
      price: null,
    });

    // 2b. Stored 0-5 scores are read unchanged by leaderboard, deals, and use-case weights (DOS/Rate#7222),
    // plus legacy community `value` -> `price` alias resolution in `extractCategoryCriteriaScores`
    const boundaryAndAliasCafe = makePlaceMaster({
      id: 'cafe-4175-boundary-alias',
      slug: 'cafe-boundary-alias-4175',
      name: 'Cafe Boundary Alias 4175',
      categorySlug: 'cafes',
      authentic_review_count: 5,
      total_reviews: 5,
      average_rating: 4.8,
      user_rating_weighted: 4.8,
      rating_score: 4.8,
      criteria_scores: {
        value: { score: 4.8, writers: 5 },
      },
      expert_criteria_scores: {
        location: 3.98,
        price: 4.0,
        hygiene: 5.0,
      },
    });
    assert.deepEqual(computeCategoryCriteriaScores(boundaryAndAliasCafe), {
      food_quality: null,
      ambiance: null,
      service_attitude: null,
      hygiene: null,
      location: 3.98,
      price: 4.8,
    });
    assert.deepEqual(
      extractCategoryCriteriaScores(boundaryAndAliasCafe, 'cafes'),
      {
        food_quality: null,
        ambiance: null,
        service_attitude: null,
        hygiene: null,
        location: 3.98,
        price: 4.8,
      }
    );
    assert.deepEqual(scoreDealRow(boundaryAndAliasCafe).categoryCriteria, {
      food_quality: null,
      ambiance: null,
      service_attitude: null,
      hygiene: null,
      location: 3.98,
      price: 4.8,
    });
    assert.equal(
      computeJReviewsCriteriaScores(preResyncCafe).value,
      null,
      'computeJReviewsCriteriaScores must not leak subjective price/value criterion on automated-benchmark-only cafe'
    );
    assert.equal(
      scoreDealRow(preResyncCafe).criteria.value,
      null,
      'scoreDealRow.criteria must not leak subjective price/value criterion on automated-benchmark-only cafe'
    );
    const cafeHeroDeal = withDealRow(preResyncCafe);
    assert.deepEqual(cafeHeroDeal.expert_criteria_scores, { location: 4.3 });
    const cafeLeaderboardRow = withLeaderboardRow(preResyncCafe);
    assert.deepEqual(cafeLeaderboardRow.expert_criteria_scores, {
      location: 4.3,
    });

    // 3. Post-resync school ({}) and post-resync hotel ({ location: 4.4 }) and chain ({ convenience: 4.1 })
    const postResyncSchool = makePlaceMaster({
      id: 'school-4175-post',
      slug: 'school-post-resync-4175',
      name: 'School Post Resync 4175',
      categorySlug: 'schools',
      expert_criteria_scores: {},
    });
    assert.deepEqual(computeCategoryCriteriaScores(postResyncSchool), {
      service_quality: null,
      quality: null,
      service_attitude: null,
      effectiveness: null,
      value: null,
    });

    const postResyncHotel = makePlaceMaster({
      id: 'hotel-4175-post',
      slug: 'hotel-post-resync-4175',
      name: 'Hotel Post Resync 4175',
      categorySlug: 'hotels',
      expert_criteria_scores: { location: 4.4 },
    });
    assert.deepEqual(computeCategoryCriteriaScores(postResyncHotel), {
      cleanliness: null,
      room_quality: null,
      location: 4.4,
      service: null,
      features: null,
      value: null,
    });

    const postResyncChain = makePlaceMaster({
      id: 'chain-4175-post',
      slug: 'chain-post-resync-4175',
      name: 'Chain Post Resync 4175',
      categorySlug: 'chains',
      entity_type: 'organization',
      expert_criteria_scores: { convenience: 4.1, consistency: 4.2 },
    });
    assert.deepEqual(computeCategoryCriteriaScores(postResyncChain), {
      consistency: null,
      quality: null,
      service_attitude: null,
      value: null,
      convenience: 4.1,
    });

    // 4. Real community user criteria_scores (>= 3 display writers, >= 5 rank writers) remain intact
    const userRatedHospital = makePlaceMaster({
      id: 'hosp-4175-user',
      slug: 'clinic-user-rated-4175',
      name: 'Clinic User Rated 4175',
      categorySlug: 'hospitals-clinics',
      authentic_review_count: 6,
      total_reviews: 6,
      rating_score: 4.5,
      user_rating_weighted: 4.5,
      average_rating: 4.5,
      criteria_scores: {
        hygiene: { score: 4.7, writers: 6 },
        service_quality: { score: 4.6, writers: 4 },
      },
      expert_criteria_scores: {
        hygiene: 3.6,
        service_quality: 3.5,
        speed: 3.9,
      },
    });
    const scoredUserHosp = scoreMasterProductForLeaderboard(userRatedHospital);
    assert.equal(scoredUserHosp.categoryCriteria.hygiene, 4.7);
    assert.equal(scoredUserHosp.categoryCriteria.service_quality, 4.6);
    assert.equal(scoredUserHosp.categoryCriteria.speed, null);
    assert.equal(scoredUserHosp.rankCategoryCriteria.hygiene, 4.7);
    assert.equal(scoredUserHosp.rankCategoryCriteria.service_quality, null);

    // 5. External expert / mixed place retains all verified expert criteria on 5-star scale
    const externalExpertRestaurant = makePlaceMaster({
      id: 'rest-4175-ext',
      slug: 'restaurant-michelin-4175',
      name: 'Restaurant Michelin 4175',
      categorySlug: 'restaurants',
      expert_score_origin: 'external_expert',
      expert_criteria_scores: {
        food_quality: 4.6,
        service_attitude: 4.4,
        ambiance: 4.5,
        hygiene: 4.5,
        price: 4.2,
      },
    });
    assert.deepEqual(computeCategoryCriteriaScores(externalExpertRestaurant), {
      food_quality: 4.6,
      service_attitude: 4.4,
      ambiance: 4.5,
      hygiene: 4.5,
      price: 4.2,
    });
  });

  it('renders localized "Not rated yet" and objective 5-star criteria with SSR-to-client parity on JReviewsSsrFacade and JReviewsSection across vi, en, cs', () => {
    for (const locale of LOCALES) {
      const notRatedLabel = NOT_RATED_YET_LABELS[locale];

      // Case A: Automated-benchmark-only hospital (all 5 criteria unrated subjective)
      const hospitalProps = makeJReviewsBaseProps({
        categorySlug: 'hospitals-clinics',
        reviewCategorySlug: 'hospitals-clinics',
      });
      const hospSsrHtml = renderWithScope(
        locale,
        'productDetail',
        React.createElement(JReviewsSsrFacade, hospitalProps)
      );
      const hospClientHtml = renderWithScope(
        locale,
        'productDetail',
        React.createElement(JReviewsSection, hospitalProps)
      );

      for (const [surface, html] of [
        ['JReviewsSsrFacade', hospSsrHtml],
        ['JReviewsSection', hospClientHtml],
      ] as const) {
        assert.equal(
          html.includes('data-testid="review-criteria"'),
          false,
          `${locale} ${surface}: hospital with 0 user reviews must hide empty ghost review-criteria bars (#4674)`
        );
        assert.ok(
          html.includes('data-testid="review-buyer-criteria-empty"'),
          `${locale} ${surface}: hospital with 0 user reviews must render clean muted buyer empty state (#4674)`
        );
        assert.equal(
          html.includes('data-testid="automated-benchmark-objective-criteria"'),
          false,
          `${locale} ${surface}: hospital with zero objective criteria must not render objective criteria block`
        );
        assert.equal(TEN_SCALE_FORBIDDEN_RE.test(html), false);
        assert.equal(/[\u2013\u2014]/.test(html), false);
      }

      // Case B: Automated-benchmark-only cafe with a stored 0-5 objective location score (4.2, and 3.98 shown as 4.0) + 0 user reviews
      const cafeProps = makeJReviewsBaseProps({
        categorySlug: 'cafes',
        reviewCategorySlug: 'cafes',
        productSlug: 'phe-la-4175',
        productName: 'Phe La 4175',
        expertCriteriaScores: { location: 4.2 },
      });
      const cafeSsrHtml = renderWithScope(
        locale,
        'productDetail',
        React.createElement(JReviewsSsrFacade, cafeProps)
      );
      const cafeClientHtml = renderWithScope(
        locale,
        'productDetail',
        React.createElement(JReviewsSection, cafeProps)
      );

      for (const [surface, html] of [
        ['JReviewsSsrFacade', cafeSsrHtml],
        ['JReviewsSection', cafeClientHtml],
      ] as const) {
        assert.equal(
          html.includes('data-testid="review-criteria"'),
          false,
          `${locale} ${surface}: cafe with 0 user reviews must hide empty ghost subjective bars (#4674)`
        );
        assert.ok(
          html.includes('data-testid="review-buyer-criteria-empty"'),
          `${locale} ${surface}: cafe with 0 user reviews must render clean muted buyer empty state (#4674)`
        );
        assert.ok(
          html.includes('data-testid="automated-benchmark-objective-criteria"'),
          `${locale} ${surface}: cafe automated benchmark must render objective location criterion in expert tile`
        );
        assert.ok(
          html.includes('4.2') || html.includes('4,2'),
          `${locale} ${surface}: stored objective location 4.2 star score must render`
        );
        assert.equal(TEN_SCALE_FORBIDDEN_RE.test(html), false);
        assert.equal(/[\u2013\u2014]/.test(html), false);
      }

      const storedScaleCafeHtml = renderWithScope(
        locale,
        'productDetail',
        React.createElement(
          JReviewsSsrFacade,
          makeJReviewsBaseProps({
            categorySlug: 'cafes',
            reviewCategorySlug: 'cafes',
            productSlug: 'cafe-stored-scale-4175',
            productName: 'Cafe Stored Scale',
            expertRating: 3.5,
            expertCriteriaScores: { location: 3.98 },
          })
        )
      );
      assert.ok(
        storedScaleCafeHtml.includes('4.0') ||
          storedScaleCafeHtml.includes('4,0'),
        `${locale}: stored objective location 3.98 must render 4.0 stars, never 2.0`
      );

      // Case C: Hospital with real user review rating hygiene + service_quality (remaining 3 unrated subjective criteria show notRatedYet)
      const sampleReview: ReviewItem = {
        id: 'rev-hosp-1',
        author_name: 'Verified Patient',
        rating_star: 5,
        comment:
          'Clean examination rooms and attentive specialist consultation with clear diagnosis.',
        variation: null,
        created_at: '2026-12-12T09:00:00Z',
        edited_at: null,
        reviewer_type: 'user',
        upvotes: 3,
        downvotes: 0,
        report_count: 0,
        helpfulness_weight: 1.2,
        include_in_rating: true,
        criteria_ratings: {
          service_quality: 5,
          hygiene: 4,
        },
        criteria_version: 2,
        verdict: 'authentic',
        fake_probability: 0.05,
        flag_category: 'authentic',
        reason: 'Authentic patient review.',
        signals: null,
        seller_reply: null,
        seller_reply_at: null,
        images: [],
      };
      const userReviewedHospitalProps = makeJReviewsBaseProps({
        averageRating: 4.5,
        userRatingWeighted: 4.5,
        ratingScore: 4.5,
        authenticReviewCount: 1,
        totalReviewCount: 1,
        reviews: [sampleReview],
        starCounts: { 5: 1, 4: 0, 3: 0, 2: 0, 1: 0, total: 1 },
      });
      const userHospSsr = renderWithScope(
        locale,
        'productDetail',
        React.createElement(JReviewsSsrFacade, userReviewedHospitalProps)
      );
      assert.equal(
        userHospSsr.split('is-empty">-</span>').length - 1,
        3,
        `${locale}: 2 user-rated criteria render 5-star scores while 3 unrated subjective criteria render short "-"`
      );

      // Case C2: Paginated reviews (>50 total) where hygiene was rated on page 2 (`communityCriteriaScores` fallback)
      const paginatedHospitalProps = makeJReviewsBaseProps({
        averageRating: 4.6,
        userRatingWeighted: 4.6,
        ratingScore: 4.6,
        authenticReviewCount: 60,
        totalReviewCount: 60,
        initialNextCursor: 'cursor-page-2',
        reviews: [
          {
            ...sampleReview,
            criteria_ratings: { service_quality: 5 },
          },
        ],
        communityCriteriaScores: {
          service_quality: 4.8,
          hygiene: 4.7,
        },
        starCounts: { 5: 45, 4: 15, 3: 0, 2: 0, 1: 0, total: 60 },
      });
      const paginatedHospSsr = normalizeUseIds(
        renderWithScope(
          locale,
          'productDetail',
          React.createElement(JReviewsSsrFacade, paginatedHospitalProps)
        )
      );
      const paginatedHospClient = normalizeUseIds(
        renderWithScope(
          locale,
          'productDetail',
          React.createElement(JReviewsSection, paginatedHospitalProps)
        )
      );
      const extractReviewSummarySection = (html: string): string => {
        const match = html.match(
          /<section[^>]*data-testid="review-summary"[\s\S]*?<\/section>/
        );
        assert.ok(match, `${locale}: must render review-summary section`);
        return match[0];
      };
      assert.equal(
        extractReviewSummarySection(paginatedHospSsr),
        extractReviewSummarySection(paginatedHospClient),
        `${locale}: JReviewsSsrFacade and JReviewsSection review-summary must match byte-for-byte with paginated communityCriteriaScores fallback`
      );
      assert.equal(
        paginatedHospSsr.split('is-empty">-</span>').length - 1,
        3,
        `${locale}: hygiene from page 2 communityCriteriaScores (4.7) + service_quality from page 1 (5.0) must render stars, leaving 3 unrated criteria with short "-"`
      );
      assert.ok(
        paginatedHospSsr.includes('4.7') || paginatedHospSsr.includes('4,7'),
        `${locale}: stored community hygiene aggregate 4.7 must render instead of short "-"`
      );

      // Case D: External expert citation renders normal external expert tile without automated-only subjective rows
      const externalRestaurantProps = makeJReviewsBaseProps({
        categorySlug: 'restaurants',
        reviewCategorySlug: 'restaurants',
        expertRating: 4.5,
        expertCitations: [makeExternalCitation()],
      });
      const extHtml = renderWithScope(
        locale,
        'productDetail',
        React.createElement(JReviewsSsrFacade, externalRestaurantProps)
      );
      assert.equal(
        extHtml.includes(
          'data-testid="automated-benchmark-objective-criteria"'
        ),
        false
      );
      assert.equal(
        extHtml.includes(notRatedLabel),
        false,
        `${locale}: external-expert-only place with 0 buyer reviews must not show automated-benchmark subjective rows`
      );
    }
  });

  it('maintains byte-for-byte VersusScoreboardSsrFacade <-> VersusInteractiveScoreboard parity and LeaderboardExplorer "Not rated yet" labels across vi, en, cs', async () => {
    const clinicA = scoreMasterProductForLeaderboard(
      makePlaceMaster({
        id: 'clinic-a-4175',
        slug: 'clinic-a-4175',
        name: 'Clinic Alpha',
        categorySlug: 'hospitals-clinics',
        expert_rating: 7.8,
        expert_criteria_scores: {
          service_quality: 4.2,
          hygiene: 4.1,
          speed: 3.8,
          service_attitude: 4.0,
          transparency: 3.9,
        },
      })
    );
    const clinicB = scoreMasterProductForLeaderboard(
      makePlaceMaster({
        id: 'clinic-b-4175',
        slug: 'clinic-b-4175',
        name: 'Clinic Beta',
        categorySlug: 'hospitals-clinics',
        expert_rating: 7.4,
        expert_criteria_scores: {},
      })
    );

    const cafeA = scoreMasterProductForLeaderboard(
      makePlaceMaster({
        id: 'cafe-a-4175',
        slug: 'cafe-a-4175',
        name: 'Cafe Alpha',
        categorySlug: 'cafes',
        expert_rating: 8.0,
        expert_criteria_scores: {
          food_quality: 4.2,
          ambiance: 3.9,
          service_attitude: 4.0,
          hygiene: 4.1,
          location: 4.3,
          price: 4.1,
        },
      })
    );
    const cafeB = scoreMasterProductForLeaderboard(
      makePlaceMaster({
        id: 'cafe-b-4175',
        slug: 'cafe-b-4175',
        name: 'Cafe Beta',
        categorySlug: 'cafes',
        expert_rating: 7.6,
        expert_criteria_scores: {
          location: 4.0,
        },
      })
    );

    await withMockedNextRouting(async () => {
      for (const locale of LOCALES) {
        const notRatedLabel = NOT_RATED_YET_LABELS[locale];

        // 1v1 Clinics: all 5 criteria are unrated subjective -> must NOT collapse to versus-criteria-empty, must match byte-for-byte
        const clinicFacadeHtml = normalizeUseIds(
          renderWithScope(
            locale,
            'compare',
            React.createElement(VersusScoreboardSsrFacade, {
              scoreA: clinicA,
              scoreB: clinicB,
              locale,
            })
          )
        );
        const clinicClientHtml = normalizeUseIds(
          renderWithScope(
            locale,
            'compare',
            React.createElement(VersusInteractiveScoreboard, {
              scoreA: clinicA,
              scoreB: clinicB,
              locale,
            })
          )
        );
        assert.equal(
          clinicFacadeHtml,
          clinicClientHtml,
          `${locale}: VersusScoreboardSsrFacade must match VersusInteractiveScoreboard byte-for-byte for automated-benchmark hospitals`
        );
        assert.equal(
          clinicFacadeHtml.includes('data-testid="versus-criteria-empty"'),
          false,
          `${locale}: automated-benchmark 1v1 hospitals must show subjective criteria rows with "${notRatedLabel}"`
        );
        assert.equal(
          clinicFacadeHtml.split(notRatedLabel).length - 1,
          10,
          `${locale}: 5 unrated subjective hospital criteria x 2 sides = 10 "${notRatedLabel}" labels`
        );
        assert.equal(TEN_SCALE_FORBIDDEN_RE.test(clinicFacadeHtml), false);
        assert.equal(/[\u2013\u2014]/.test(clinicFacadeHtml), false);

        // 1v1 Cafes: location scored (4.3 vs 4.0), 5 subjective criteria unrated on both sides
        const cafeFacadeHtml = normalizeUseIds(
          renderWithScope(
            locale,
            'compare',
            React.createElement(VersusScoreboardSsrFacade, {
              scoreA: cafeA,
              scoreB: cafeB,
              locale,
            })
          )
        );
        const cafeClientHtml = normalizeUseIds(
          renderWithScope(
            locale,
            'compare',
            React.createElement(VersusInteractiveScoreboard, {
              scoreA: cafeA,
              scoreB: cafeB,
              locale,
            })
          )
        );
        assert.equal(
          cafeFacadeHtml,
          cafeClientHtml,
          `${locale}: VersusScoreboardSsrFacade must match VersusInteractiveScoreboard byte-for-byte for automated-benchmark cafes`
        );
        assert.equal(
          cafeFacadeHtml.split(notRatedLabel).length - 1,
          10,
          `${locale}: 5 unrated subjective cafe criteria x 2 sides = 10 "${notRatedLabel}" labels`
        );

        // LeaderboardExplorer on automated-benchmark-only hospitals: all-automated hides unrated rows with zero formula leaks;
        // when a peer hospital has real community hygiene ratings, automated hospitals display localized "Not rated yet"
        const hospitalCatalogRows: ItemCatalogRow[] = [
          makePlaceMaster({
            id: 'hosp-lb-1',
            slug: 'hosp-lb-1',
            name: 'Hospital One',
            categorySlug: 'hospitals-clinics',
            expert_rating: 8.2,
            expert_criteria_scores: { hygiene: 4.4, service_quality: 4.2 },
          }) as unknown as ItemCatalogRow,
          makePlaceMaster({
            id: 'hosp-lb-2',
            slug: 'hosp-lb-2',
            name: 'Hospital Two',
            categorySlug: 'hospitals-clinics',
            expert_rating: 7.8,
            expert_criteria_scores: { hygiene: 4.0 },
          }) as unknown as ItemCatalogRow,
        ];
        const lbHtml = renderWithScope(
          locale,
          'leaderboard',
          React.createElement(LeaderboardExplorer, {
            products: hospitalCatalogRows,
            categoryCounts: { 'hospitals-clinics': 2 },
            locale,
            initialCategory: 'hospitals-clinics',
          })
        );
        assert.equal(
          lbHtml.includes('8.8') || lbHtml.includes('4.4'),
          false,
          `${locale}: LeaderboardExplorer must not leak formula hygiene score 8.8 / 4.4`
        );
        assert.equal(TEN_SCALE_FORBIDDEN_RE.test(lbHtml), false);

        const mixedHospitalCatalogRows: ItemCatalogRow[] = [
          ...hospitalCatalogRows,
          makePlaceMaster({
            id: 'hosp-lb-3',
            slug: 'hosp-lb-3',
            name: 'Hospital Three Community Rated',
            categorySlug: 'hospitals-clinics',
            authentic_review_count: 6,
            total_reviews: 6,
            average_rating: 4.8,
            user_rating_weighted: 4.8,
            rating_score: 4.8,
            criteria_scores: {
              hygiene: { score: 4.8, writers: 6 },
            },
            expert_rating: 8.0,
            expert_criteria_scores: {},
          }) as unknown as ItemCatalogRow,
        ];
        const mixedLbHtml = renderWithScope(
          locale,
          'leaderboard',
          React.createElement(LeaderboardExplorer, {
            products: mixedHospitalCatalogRows,
            categoryCounts: { 'hospitals-clinics': 3 },
            locale,
            initialCategory: 'hospitals-clinics',
          })
        );
        assert.ok(
          mixedLbHtml.includes(notRatedLabel),
          `${locale}: LeaderboardExplorer must render localized "${notRatedLabel}" for automated-benchmark hospitals when a peer has rated hygiene`
        );
        assert.equal(
          mixedLbHtml.includes('8.8') || mixedLbHtml.includes('4.4'),
          false,
          `${locale}: mixed LeaderboardExplorer must not leak formula hygiene score 8.8 / 4.4`
        );
        assert.equal(TEN_SCALE_FORBIDDEN_RE.test(mixedLbHtml), false);
      }
    });
  });

  it('renders localized "Not rated yet" and never leaks subjective formula scores in Product and Versus Markdown across vi, en, cs', () => {
    const observedAt = '2026-12-16T12:00:00.000Z';

    const preResyncHospital = makePlaceMaster({
      id: 'hosp-md-4175',
      slug: 'hospital-md-4175',
      name: 'Hospital Markdown 4175',
      categorySlug: 'hospitals-clinics',
      expert_rating: 7.6,
      expert_criteria_scores: {
        service_quality: 4.3,
        hygiene: 4.4,
        speed: 3.7,
        service_attitude: 4.1,
        transparency: 3.9,
      },
    });
    const postResyncHospital = makePlaceMaster({
      id: 'hosp-md-4175-b',
      slug: 'hospital-md-4175-b',
      name: 'Hospital Markdown Peer',
      categorySlug: 'hospitals-clinics',
      expert_rating: 7.2,
      expert_criteria_scores: {},
    });
    const preResyncCafe = makePlaceMaster({
      id: 'cafe-md-4175',
      slug: 'cafe-md-4175',
      name: 'Cafe Markdown 4175',
      categorySlug: 'cafes',
      expert_rating: 8.0,
      expert_criteria_scores: {
        food_quality: 4.3,
        ambiance: 3.9,
        service_attitude: 4.1,
        hygiene: 4.0,
        location: 4.2,
        price: 4.0,
      },
    });

    for (const locale of LOCALES) {
      const notRatedLabel = NOT_RATED_YET_LABELS[locale];

      const hospMd = renderProductMarkdown({
        product: preResyncHospital,
        offers: [],
        locale,
        observedAt,
        expertCitations: [makeAutomatedCitation('rate-places-benchmark')],
      });
      assert.equal(
        hospMd.split(notRatedLabel).length - 1,
        5,
        `${locale}: product markdown for automated-benchmark hospital must render "${notRatedLabel}" for all 5 subjective criteria`
      );
      for (const leaked of ['4.3/5', '4.1/5', '3.7/5', '4.4/5', '3.9/5']) {
        assert.equal(
          hospMd.includes(leaked),
          false,
          `${locale}: hospital markdown must not leak formula score ${leaked}`
        );
      }
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(hospMd), false);
      assert.equal(/[\u2013\u2014]/.test(hospMd), false);

      const cafeMd = renderProductMarkdown({
        product: preResyncCafe,
        offers: [],
        locale,
        observedAt,
        expertCitations: [makeAutomatedCitation('rate-places-benchmark')],
      });
      assert.equal(
        cafeMd.split(notRatedLabel).length - 1,
        5,
        `${locale}: product markdown for automated-benchmark cafe must render "${notRatedLabel}" for 5 subjective criteria`
      );
      const expectedObjStars = locale === 'en' ? '★ 4.2/5' : '★ 4,2/5';
      const forbiddenLeakedStars = locale === 'en' ? '★ 4.3/5' : '★ 4,3/5';
      assert.ok(
        cafeMd.includes(expectedObjStars),
        `${locale}: product markdown for automated-benchmark cafe must keep objective location ${expectedObjStars}`
      );
      assert.equal(
        cafeMd.includes(forbiddenLeakedStars),
        false,
        `${locale}: product markdown for automated-benchmark cafe must not leak formula food_quality ${forbiddenLeakedStars}`
      );

      // Automated cafe with 5 real community reviews storing legacy `value` key + 4.345 objective location (single rounding -> 4.3, never 4.4)
      const legacyAliasUserCafe = makePlaceMaster({
        id: 'cafe-alias-4175',
        slug: 'cafe-alias-4175',
        name: 'Cafe Alias 4175',
        categorySlug: 'cafes',
        authentic_review_count: 5,
        total_reviews: 5,
        average_rating: 4.8,
        user_rating_weighted: 4.8,
        rating_score: 4.8,
        criteria_scores: {
          value: { score: 4.8, writers: 5 },
        },
        expert_rating: 8.0,
        expert_criteria_scores: {
          location: 4.345,
          hygiene: 4.3,
        },
      });
      const aliasCafeMd = renderProductMarkdown({
        product: legacyAliasUserCafe,
        offers: [],
        locale,
        observedAt,
        expertCitations: [makeAutomatedCitation('rate-places-benchmark')],
      });
      const expectedAliasPriceStars = locale === 'en' ? '★ 4.8/5' : '★ 4,8/5';
      const expectedSingleRoundedLocStars =
        locale === 'en' ? '★ 4.3/5' : '★ 4,3/5';
      const forbiddenDoubleRoundedLocStars =
        locale === 'en' ? '★ 4.4/5' : '★ 4,4/5';
      assert.ok(
        aliasCafeMd.includes(expectedAliasPriceStars),
        `${locale}: legacy community criteria_scores.value must resolve for canonical price as ${expectedAliasPriceStars}`
      );
      assert.ok(
        aliasCafeMd.includes(expectedSingleRoundedLocStars),
        `${locale}: 4.345 objective location must round once to ${expectedSingleRoundedLocStars}`
      );
      assert.equal(
        aliasCafeMd.includes(forbiddenDoubleRoundedLocStars),
        false,
        `${locale}: 4.345 objective location must never double-round to ${forbiddenDoubleRoundedLocStars}`
      );
      assert.equal(
        aliasCafeMd.split(notRatedLabel).length - 1,
        4,
        `${locale}: price (community alias) + location (objective) rated leaves 4 unrated subjective criteria`
      );

      // Partial MasterProduct with stored community criteria_scores (writers >= 1) but authentic_review_count omitted/0 + a stored 0-5 objective score
      const partialCommunityCafe = makePlaceMaster({
        id: 'cafe-partial-comm-4175',
        slug: 'cafe-partial-comm-4175',
        name: 'Cafe Partial Community 4175',
        categorySlug: 'cafes',
        authentic_review_count: 0,
        total_reviews: 0,
        criteria_scores: {
          hygiene: { score: 4.7, writers: 6 },
        },
        expert_rating: 7.2,
        expert_criteria_scores: {
          location: 3.98,
          hygiene: 4.1,
        },
      });
      const partialCommMd = renderProductMarkdown({
        product: partialCommunityCafe,
        offers: [],
        locale,
        observedAt,
        expertCitations: [makeAutomatedCitation('rate-places-benchmark')],
      });
      const expectedHygieneStars = locale === 'en' ? '★ 4.7/5' : '★ 4,7/5';
      const expectedStoredLocStars = locale === 'en' ? '★ 4.0/5' : '★ 4,0/5';
      assert.ok(
        partialCommMd.includes(expectedHygieneStars),
        `${locale}: stored community criteria_scores.hygiene must render ${expectedHygieneStars} even when authentic_review_count is 0`
      );
      assert.ok(
        partialCommMd.includes(expectedStoredLocStars),
        `${locale}: stored 3.98 objective location in product markdown must render ${expectedStoredLocStars}`
      );
      assert.equal(
        partialCommMd.split(notRatedLabel).length - 1,
        4,
        `${locale}: hygiene (community) + location (objective 3.98) rated leaves 4 unrated subjective criteria`
      );

      // Automated cafe missing objective `location` score prints `N/A` for missing objective data while subjective rows print `notRatedLabel`
      const missingLocationCafe = makePlaceMaster({
        id: 'cafe-no-loc-4175',
        slug: 'cafe-no-loc-4175',
        name: 'Cafe Missing Location 4175',
        categorySlug: 'cafes',
        expert_rating: 7.0,
        expert_criteria_scores: {},
      });
      const missingLocMd = renderProductMarkdown({
        product: missingLocationCafe,
        offers: [],
        locale,
        observedAt,
        expertCitations: [makeAutomatedCitation('rate-places-benchmark')],
      });
      assert.equal(
        missingLocMd.split(notRatedLabel).length - 1,
        5,
        `${locale}: missing objective location must not print "${notRatedLabel}" (only 5 subjective criteria use "${notRatedLabel}")`
      );
      assert.ok(
        missingLocMd.includes(': N/A'),
        `${locale}: missing objective location must print N/A`
      );

      const versusHospMd = renderVersusMarkdown({
        locale,
        observedAt,
        canonicalPath: '/compare/hospital-md-4175-vs-hospital-md-4175-b',
        categorySlug: 'hospitals-clinics',
        productA: preResyncHospital,
        productB: postResyncHospital,
        scoreA: scoreMasterProductForLeaderboard(preResyncHospital),
        scoreB: scoreMasterProductForLeaderboard(postResyncHospital),
      });
      assert.equal(
        versusHospMd.split(notRatedLabel).length - 1,
        10,
        `${locale}: versus markdown for 2 automated-benchmark hospitals must render 10 "${notRatedLabel}" cells`
      );
      assert.equal(TEN_SCALE_FORBIDDEN_RE.test(versusHospMd), false);
      assert.equal(/[\u2013\u2014]/.test(versusHospMd), false);
    }
  });

  it('sanitizes subjective formula criteria across REST API v1 (/products/[slug], /compare, /versus, /leaderboard) and MCP tools/resources', async () => {
    const observedAt = '2026-12-16T12:00:00.000Z';
    const cafeAlpha = makePlaceMaster({
      id: '11111111-1111-4111-8111-000000004175',
      slug: 'cafe-alpha-4175',
      name: 'Cafe Alpha 4175',
      categorySlug: 'cafes',
      expert_rating: 8.0,
      expert_criteria_scores: {
        food_quality: 4.2,
        ambiance: 3.9,
        service_attitude: 4.1,
        hygiene: 4.0,
        location: 4.3,
        price: 4.0,
      },
    });
    const cafeBeta = makePlaceMaster({
      id: '22222222-2222-4222-8222-000000004175',
      slug: 'cafe-beta-4175',
      name: 'Cafe Beta 4175',
      categorySlug: 'cafes',
      expert_rating: 7.6,
      expert_criteria_scores: {
        food_quality: 3.9,
        ambiance: 3.7,
        service_attitude: 3.8,
        hygiene: 3.9,
        location: 4.0,
        price: 3.9,
      },
    });

    // 1. MCP tools & resources
    const mcpReaders: Partial<McpDataReaders> = {
      nowIso: () => observedAt,
      resolveCompareTokenTarget: async (slug) => ({
        variantSlug: slug,
        itemId: null,
      }),
      getCachedCompareMasterProducts: async () => [cafeAlpha, cafeBeta],
      getCachedFilteredReviewCountsByMaster: async () => ({}),
      getCachedMasterProducts: async () => [cafeAlpha, cafeBeta],
      getCachedMasterProductBySlug: async (slug) =>
        slug === cafeAlpha.slug
          ? cafeAlpha
          : slug === cafeBeta.slug
            ? cafeBeta
            : null,
      getCachedMasterProductOffers: async () => [],
      getCachedMasterProductReviewSummary: async () => ({
        total_analyzed: 0,
        authentic_pct: 0,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: [],
        cons: [],
        ai_summary: '',
      }),
      getCachedMasterProductExpertCitations: async () => [
        makeAutomatedCitation('rate-places-benchmark'),
      ],
    };
    const mcpOpts: HandleMcpRequestOptions = {
      readers: mcpReaders,
      rateLimiter: new BoundedSlidingWindowRateLimiter({
        windowMs: 60_000,
        maxRequests: 100,
      }),
    };

    const mcpCompareRes = await handleMcpHttpPost(
      new NextRequest('https://rate.vn/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-forwarded-for': '203.0.113.75',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'cmp-4175',
          method: 'tools/call',
          params: {
            name: 'compare_devices_by_use_case',
            arguments: {
              slugs: ['cafe-alpha-4175', 'cafe-beta-4175'],
              persona: 'balanced',
              locale: 'en',
            },
          },
        }),
      }),
      mcpOpts
    );
    assert.equal(mcpCompareRes.status, 200);
    const mcpCompareJson = (await mcpCompareRes.json()) as {
      result: {
        structuredContent: {
          compared_criteria: string[];
          devices: Array<{
            slug: string;
            category_criteria_scores_5: Record<string, number | null>;
          }>;
        };
      };
    };
    assert.deepEqual(
      mcpCompareJson.result.structuredContent.compared_criteria,
      ['location']
    );
    assert.deepEqual(
      mcpCompareJson.result.structuredContent.devices[0]!
        .category_criteria_scores_5,
      {
        food_quality: null,
        ambiance: null,
        service_attitude: null,
        hygiene: null,
        location: 4.3,
        price: null,
      }
    );

    const mcpProdResourceRes = await handleMcpHttpPost(
      new NextRequest('https://rate.vn/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-forwarded-for': '203.0.113.75',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'res-prod-4175',
          method: 'resources/read',
          params: { uri: 'rate://product/cafes/cafe-alpha-4175' },
        }),
      }),
      mcpOpts
    );
    assert.equal(mcpProdResourceRes.status, 200);
    const mcpProdText = (
      (await mcpProdResourceRes.json()) as {
        result: { contents: Array<{ text: string }> };
      }
    ).result.contents[0]!.text;
    assert.equal(mcpProdText.split('Not rated yet').length - 1, 5);
    assert.ok(mcpProdText.includes('★ 4.3/5'));

    // 2. REST API v1 route handlers (/products/[slug], /compare, /versus, /leaderboard) against stubbed PostgREST
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const prevFetch = globalThis.fetch;
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub-4175.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test';

    const cafeMixedUpgrade = makePlaceMaster({
      id: '33333333-3333-4333-8333-000000004175',
      slug: 'cafe-mixed-upgrade-4175',
      name: 'Cafe Mixed Upgrade 4175',
      categorySlug: 'cafes',
      expert_rating: 8.5,
      expert_criteria_scores: {
        hygiene: 4.2,
        location: 4.3,
      },
    });
    const dbRows = [
      {
        ...cafeAlpha,
        category_id: 'cat-cafes-uuid',
        expert_score_origin: undefined,
      },
      {
        ...cafeBeta,
        category_id: 'cat-cafes-uuid',
        expert_score_origin: undefined,
      },
      {
        ...cafeMixedUpgrade,
        category_id: 'cat-cafes-uuid',
        expert_score_origin: undefined,
      },
    ];

    const jsonRes = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    const postgrestWanted = (filter: string | null): string[] | null =>
      filter?.startsWith('eq.')
        ? [filter.slice(3)]
        : filter?.startsWith('in.(')
          ? filter
              .slice(4, -1)
              .split(',')
              .map((s) => s.replace(/^"|"$/g, ''))
          : null;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const parsed = new URL(url);
      if (Number(parsed.searchParams.get('offset') ?? 0) > 0) {
        return jsonRes(200, []);
      }
      if (parsed.pathname === '/rest/v1/categories') {
        return jsonRes(200, [
          { id: 'cat-cafes-uuid', slug: 'cafes', name: 'Cafes' },
        ]);
      }
      if (parsed.pathname === '/rest/v1/rpc/search_master_products') {
        return jsonRes(200, dbRows);
      }
      if (parsed.pathname === '/rest/v1/master_products') {
        if (parsed.searchParams.get('item_id') === 'not.is.null') {
          return jsonRes(200, []);
        }
        const wantedSlugs = postgrestWanted(parsed.searchParams.get('slug'));
        const wantedIds = postgrestWanted(parsed.searchParams.get('id'));
        const wantedItemIds = postgrestWanted(
          parsed.searchParams.get('item_id')
        );
        return jsonRes(
          200,
          dbRows.filter((r) => {
            if (wantedSlugs && !wantedSlugs.includes(r.slug)) return false;
            if (wantedIds && !wantedIds.includes(r.id)) return false;
            if (wantedItemIds) return false;
            return true;
          })
        );
      }
      if (parsed.pathname === '/rest/v1/expert_citations') {
        const selectParam = parsed.searchParams.get('select') ?? '';
        const isFullDetailCitationSelect = selectParam.includes('raw_score');
        const wantedMasterIds = postgrestWanted(
          parsed.searchParams.get('master_product_id')
        );
        const matchingRows = wantedMasterIds
          ? dbRows.filter((r) => wantedMasterIds.includes(r.id))
          : dbRows;
        const citations = matchingRows.flatMap((r, idx) => {
          const autoCit = {
            id: `es-4175-${idx}`,
            master_product_id: r.id,
            item_id: null,
            status: 'published',
            source_url: `https://rate.vn/vi/cafes/${r.slug}`,
            raw_score: 80,
            raw_scale_max: 100,
            normalized_score_5: 4.0,
            tested_variant_note: null,
            published_at: '2026-12-10T00:00:00.000Z',
            expert_sources: {
              id: 'src-rate-places',
              slug: 'rate-places-benchmark',
              name: 'Rate Places Benchmark',
              domain: 'rate.vn',
              source_kind: 'public_telemetry',
              is_active: true,
            },
          };
          if (
            isFullDetailCitationSelect &&
            r.id === '33333333-3333-4333-8333-000000004175'
          ) {
            return [
              autoCit,
              {
                id: 'es-4175-ext-mixed',
                master_product_id: r.id,
                item_id: null,
                status: 'published',
                source_url: 'https://guide.michelin.com/vn/en/cafe-mixed-4175',
                raw_score: 90,
                raw_scale_max: 100,
                normalized_score_5: 4.5,
                tested_variant_note: null,
                published_at: '2026-12-15T00:00:00.000Z',
                expert_sources: {
                  id: 'src-michelin',
                  slug: 'michelin-guide',
                  name: 'Michelin Guide',
                  domain: 'guide.michelin.com',
                  source_kind: 'editorial_publication',
                  is_active: true,
                },
              },
            ];
          }
          return [autoCit];
        });
        return jsonRes(200, citations);
      }
      return jsonRes(200, []);
    }) as typeof fetch;

    try {
      const [
        { GET: getProductBySlug },
        { GET: getCompare },
        { GET: getVersus },
        { GET: getLeaderboard },
      ] = await Promise.all([
        import('../../app/api/v1/rate/products/[slug]/route'),
        import('../../app/api/v1/rate/compare/route'),
        import('../../app/api/v1/rate/versus/route'),
        import('../../app/api/v1/rate/leaderboard/route'),
      ]);

      const prodRes = await getProductBySlug(
        new NextRequest('https://rate.vn/api/v1/rate/products/cafe-alpha-4175'),
        { params: Promise.resolve({ slug: 'cafe-alpha-4175' }) }
      );
      assert.equal(prodRes.status, 200);
      const prodBody = (await prodRes.json()) as {
        data: {
          expert_score_origin: string;
          product: { expert_criteria_scores: Record<string, number> };
        };
      };
      assert.equal(prodBody.data.expert_score_origin, 'automated_benchmark');
      assert.deepEqual(prodBody.data.product.expert_criteria_scores, {
        location: 4.3,
      });

      const mixedProdRes = await getProductBySlug(
        new NextRequest(
          'https://rate.vn/api/v1/rate/products/cafe-mixed-upgrade-4175'
        ),
        { params: Promise.resolve({ slug: 'cafe-mixed-upgrade-4175' }) }
      );
      assert.equal(mixedProdRes.status, 200);
      const mixedProdBody = (await mixedProdRes.json()) as {
        data: {
          expert_score_origin: string;
          product: { expert_criteria_scores: Record<string, number> };
        };
      };
      assert.equal(mixedProdBody.data.expert_score_origin, 'mixed');
      assert.deepEqual(mixedProdBody.data.product.expert_criteria_scores, {
        hygiene: 4.2,
        location: 4.3,
      });

      const cmpRes = await getCompare(
        new NextRequest(
          'https://rate.vn/api/v1/rate/compare?slugs=cafe-alpha-4175,cafe-beta-4175'
        )
      );
      assert.equal(cmpRes.status, 200);
      const cmpBody = (await cmpRes.json()) as {
        data: Array<{
          slug: string;
          expert_score_origin: string;
          expert_criteria_scores: Record<string, number>;
        }>;
      };
      assert.equal(cmpBody.data.length, 2);
      assert.equal(cmpBody.data[0]!.expert_score_origin, 'automated_benchmark');
      assert.deepEqual(cmpBody.data[0]!.expert_criteria_scores, {
        location: 4.3,
      });
      assert.deepEqual(cmpBody.data[1]!.expert_criteria_scores, {
        location: 4.0,
      });

      const vsRes = await getVersus(
        new NextRequest(
          'https://rate.vn/api/v1/rate/versus?pair=cafe-alpha-4175-vs-cafe-beta-4175'
        )
      );
      assert.equal(vsRes.status, 200);
      const vsBody = (await vsRes.json()) as {
        category_criteria_head_to_head?: Array<{
          criterion: string;
          score_a_5: number | null;
          score_b_5: number | null;
          score_a_10: number | null;
          score_b_10: number | null;
        }>;
      };
      const breakdown = vsBody.category_criteria_head_to_head;
      assert.ok(
        Array.isArray(breakdown),
        'versus API must return category_criteria_head_to_head array'
      );
      assert.deepEqual(
        breakdown.map((r) => r.criterion),
        [
          'food_quality',
          'ambiance',
          'service_attitude',
          'hygiene',
          'location',
          'price',
        ],
        'versus API must return the exact 6 cafe criterion keys including objective location'
      );
      const locationRow = breakdown.find((r) => r.criterion === 'location');
      assert.ok(locationRow, 'versus API must include objective location row');
      assert.equal(locationRow.score_a_5, 4.3);
      assert.equal(locationRow.score_b_5, 4.0);
      assert.equal(locationRow.score_a_10, 8.6);
      assert.equal(locationRow.score_b_10, 8.0);
      for (const row of breakdown) {
        if (row.criterion !== 'location') {
          assert.equal(row.score_a_5, null);
          assert.equal(row.score_b_5, null);
          assert.equal(row.score_a_10, null);
          assert.equal(row.score_b_10, null);
        }
      }

      const lbRes = await getLeaderboard(
        new NextRequest('https://rate.vn/api/v1/rate/leaderboard?cat=cafes')
      );
      assert.equal(lbRes.status, 200);
      const lbBody = (await lbRes.json()) as {
        items?: Array<{
          slug: string;
          category_criteria_scores?: Record<string, number | null>;
        }>;
        data?: Array<{
          slug: string;
          category_criteria_scores?: Record<string, number | null>;
        }>;
      };
      const lbItems = lbBody.items ?? lbBody.data ?? [];
      assert.ok(lbItems.length >= 2);
      const alphaLb = lbItems.find((i) => i.slug === 'cafe-alpha-4175');
      assert.ok(alphaLb);
      assert.ok(
        alphaLb.category_criteria_scores,
        'leaderboard item must include category_criteria_scores'
      );
      assert.deepEqual(alphaLb.category_criteria_scores, {
        food_quality: null,
        ambiance: null,
        service_attitude: null,
        hygiene: null,
        location: 4.3,
        price: null,
      });
    } finally {
      globalThis.fetch = prevFetch;
      if (prevUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      }
      if (prevKey === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = prevKey;
      }
    }
  });
});
