import assert from 'node:assert/strict';
import type { MasterProduct } from '@repo/shared-data';
import { resolveEffectiveReviewCount } from '../rate-domain-shell';
import {
  resolveListingEffectiveRating,
  resolveListingEffectiveReviewCount,
} from '@/components/business/BusinessListingsExplorer';
import { buildInspectAuditMarkdown } from '@/components/inspect/DeepInspectWorkspace';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar-client';

// 1. Explicit authentic_review_count=0 must NEVER fall back to raw total_reviews (#4727)
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: 0,
    total_reviews: 12,
  }),
  0
);
assert.equal(
  resolveListingEffectiveReviewCount({
    authentic_review_count: 0,
    total_reviews: 12,
  }),
  0
);
assert.equal(
  resolveListingEffectiveRating({
    user_rating_weighted: null,
    average_rating: 4.2,
    authentic_review_count: 0,
    total_reviews: 12,
  }),
  null
);
assert.equal(
  resolveListingEffectiveRating({
    user_rating_weighted: null,
    average_rating: 4.2,
    authentic_review_count: null,
    total_reviews: 12,
  }),
  4.2
);

// 2. Positive authentic_review_count returns its integer count
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: 5,
    total_reviews: 12,
  }),
  5
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: 7.9,
    total_reviews: 12,
  }),
  7
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: 0.4,
    total_reviews: 12,
  }),
  0
);

// 3. Numeric strings are recognized before falling back (parity with resolveMarketplaceAverageRating5)
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: '0',
    total_reviews: 12,
  }),
  0
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: '3',
    total_reviews: 12,
  }),
  3
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: 'not-a-number',
    total_reviews: 12,
  }),
  12
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: '',
    total_reviews: 12,
  }),
  12
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: null,
    total_reviews: '12',
  }),
  12
);

// 4. Negative authentic_review_count stays fail-closed at 0 (no fallback)
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: -1,
    total_reviews: 12,
  }),
  0
);

// 5. Legacy/uncomputed rows (null, undefined, NaN, Infinity) fall back to total_reviews
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: null,
    total_reviews: 12,
  }),
  12
);
assert.equal(
  resolveListingEffectiveReviewCount({
    authentic_review_count: null,
    total_reviews: 12,
  }),
  12
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: undefined,
    total_reviews: 12,
  }),
  12
);
assert.equal(
  resolveEffectiveReviewCount({
    total_reviews: 12,
  }),
  12
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: Number.NaN,
    total_reviews: 12,
  }),
  12
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: Number.POSITIVE_INFINITY,
    total_reviews: 12,
  }),
  12
);

// 6. Missing/invalid total_reviews returns 0 (never -0, NaN, or unsafe integers)
assert.equal(
  Object.is(
    resolveEffectiveReviewCount({
      authentic_review_count: -0,
      total_reviews: 12,
    }),
    0
  ),
  true
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: null,
    total_reviews: -5,
  }),
  0
);
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: null,
    total_reviews: Number.MAX_SAFE_INTEGER + 10,
  }),
  0
);
assert.equal(resolveEffectiveReviewCount(null), 0);
assert.equal(resolveEffectiveReviewCount(undefined), 0);

// 7. Hostile proxy with throwing getter fails closed without throwing
const hostileProxy = new Proxy(
  {},
  {
    get() {
      throw new Error('hostile getter');
    },
    getOwnPropertyDescriptor() {
      throw new Error('hostile descriptor');
    },
  }
);
assert.equal(resolveEffectiveReviewCount(hostileProxy), 0);

// 8. Prototype-inherited properties are ignored (own-property check only)
const inherited = Object.create({
  authentic_review_count: 99,
  total_reviews: 88,
}) as { authentic_review_count?: unknown; total_reviews?: unknown };
assert.equal(resolveEffectiveReviewCount(inherited), 0);

// 9. DeepInspectWorkspace Markdown export preserves explicit authentic_review_count=0
const spamMaster = {
  id: 'mp-spam-only',
  slug: 'spam-only-phone',
  name: 'Spam Only Phone',
  brand: 'Demo',
  model: 'Spam Only Phone',
  model_key: 'demo:spam-only-phone',
  authentic_review_count: 0,
  total_reviews: 12,
  average_rating: 4.8,
  user_rating_weighted: null,
  rating_score: null,
  expert_rating: null,
  metadata: { category_slug: 'smartphones' },
  specifications: {},
} as unknown as MasterProduct;

const inspectMd = buildInspectAuditMarkdown({
  queryInput: 'https://example.com/spam-only-phone',
  origin: 'https://rate.vn',
  locale: 'en',
  t: (key, values) =>
    key === 'verifiedReviewsCount'
      ? `(${String(values?.count ?? '')} verified reviews)`
      : key,
  tVerdict: (key) => key,
  tOffers: (key) => key,
  master: spamMaster,
  masterUserRating: 0,
  masterExpertRating10: null,
  radarSignal: EMPTY_RADAR_SIGNAL,
  offerImplausiblyLow: false,
  matchedOfferUnavailable: false,
  discount: null,
  verdictPrices: {
    currentPriceVnd: 0,
    claimedOriginalVnd: 0,
    historicalLowVnd: 0,
    historicalHighVnd: 0,
  },
  merchant: null,
  safeMerchantTrust: null,
  dosafeDisplay: null,
  reviewRiskDisplay: null,
});

assert.ok(
  inspectMd.includes('(0 verified reviews)'),
  `#4727: DeepInspect Markdown must report 0 verified reviews when authentic_review_count=0 and total_reviews=12; got:\n${inspectMd}`
);
assert.equal(
  inspectMd.includes('(12 verified reviews)'),
  false,
  '#4727: DeepInspect Markdown must never leak total_reviews=12 when authentic_review_count=0'
);

console.log('✅ effective-review-count-4727 suite passed');
