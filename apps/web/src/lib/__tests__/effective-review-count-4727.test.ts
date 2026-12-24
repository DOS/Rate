import assert from 'node:assert/strict';
import { resolveEffectiveReviewCount } from '../rate-domain-shell';
import { resolveListingEffectiveReviewCount } from '@/components/business/BusinessListingsExplorer';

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

// 3. Negative authentic_review_count stays fail-closed at 0 (no fallback)
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: -1,
    total_reviews: 12,
  }),
  0
);

// 4. Legacy/uncomputed rows (null, undefined, non-numeric, NaN, Infinity) fall back to total_reviews
assert.equal(
  resolveEffectiveReviewCount({
    authentic_review_count: null,
    total_reviews: 12,
  }),
  12
);
assert.equal(
  resolveListingEffectiveReviewCount({
    authentic_review_count: null as unknown as number,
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
    authentic_review_count: '12',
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

// 5. Missing/invalid total_reviews returns 0 (never -0, NaN, or unsafe integers)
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

// 6. Hostile proxy with throwing getter fails closed without throwing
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

// 7. Prototype-inherited properties are ignored (own-property check only)
const inherited = Object.create({
  authentic_review_count: 99,
  total_reviews: 88,
}) as { authentic_review_count?: unknown; total_reviews?: unknown };
assert.equal(resolveEffectiveReviewCount(inherited), 0);

console.log('✅ effective-review-count-4727 suite passed');
