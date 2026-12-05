import assert from 'node:assert/strict';
import {
  resolveCompareEffectiveUserRating,
  resolveMarketplaceAverageRating5,
} from '../rate-domain';
import { computeJReviewsUserScores } from '../jreviews-user-score';

// DOS/Rate#2872: 5 Similac pages showed 5,0 beside "Đánh giá (0)". The roll-up
// stored average_rating 5.00 from a listing star whose rating_count is 0.

const row = (fields: Record<string, unknown>) =>
  ({ user_rating_weighted: null, average_rating: 5, ...fields }) as Parameters<
    typeof resolveCompareEffectiveUserRating
  >[0];

assert.equal(
  resolveCompareEffectiveUserRating(row({ total_reviews: 0 })),
  0,
  'a marketplace star with no review behind it is no rating'
);
assert.equal(resolveMarketplaceAverageRating5(row({ total_reviews: 0 })), 0);
assert.equal(
  resolveCompareEffectiveUserRating(
    row({ total_reviews: 12, average_rating: 4.5 })
  ),
  4.5,
  'reviews behind the star keep it'
);
assert.equal(
  resolveCompareEffectiveUserRating(row({ average_rating: 4.5 })),
  4.5,
  'a row that does not carry total_reviews keeps the average'
);
assert.equal(
  resolveCompareEffectiveUserRating(
    row({ total_reviews: 0, rating_score: 4.262, authentic_review_count: 1 })
  ),
  4.262,
  'the stored Bayesian score still wins'
);
assert.equal(
  resolveCompareEffectiveUserRating(
    row({ total_reviews: 0, user_rating_weighted: 3.5 })
  ),
  3.5,
  'the weighted buyer rating still wins'
);

assert.equal(
  computeJReviewsUserScores(
    [],
    null,
    resolveMarketplaceAverageRating5(row({ total_reviews: 0 }))
  ).user,
  null,
  'the reviews section has no buyer score without reviews'
);
