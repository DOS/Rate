import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  resolveCompareEffectiveUserRating,
  resolveMarketplaceAverageRating5,
} from '../rate-domain';
import { computeJReviewsUserScores } from '../jreviews-user-score';
import { toHeroProductSuggestions } from '../hero-products';
import { scoreMasterProductForLeaderboard } from '../leaderboard-engine';

// DOS/Rate#2872: 5 Similac pages showed 5,0 beside "Đánh giá (0)". The roll-up
// stored average_rating 5.00 from a listing star whose rating_count is 0.

const row = (fields: Record<string, unknown>) =>
  ({ user_rating_weighted: null, average_rating: 5, ...fields }) as Parameters<
    typeof resolveCompareEffectiveUserRating
  >[0];

test('the resolver gives no star without reviews behind it', () => {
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
    0,
    'a row that does not carry total_reviews has no proven review'
  );
  assert.equal(
    resolveCompareEffectiveUserRating(row({ total_reviews: null })),
    0,
    'a null count is no reviews'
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
});

test('hero search rows keep total_reviews', () => {
  const hero = (fields: Record<string, unknown>) =>
    toHeroProductSuggestions([
      {
        id: 'm1',
        slug: 'similac',
        name: 'Similac',
        average_rating: 5,
        rating_score: null,
        user_rating_weighted: null,
        ...fields,
      } as never,
    ])[0]!;
  assert.equal(hero({ total_reviews: 0 }).total_reviews, 0);
  assert.equal(hero({ total_reviews: 7 }).total_reviews, 7);
});

test('the leaderboard shows no star for a marketplace average with no reviews', () => {
  const item = (fields: Record<string, unknown>) =>
    scoreMasterProductForLeaderboard({
      id: 'm1',
      slug: 'similac',
      name: 'Similac',
      category_id: 'c1',
      average_rating: 5,
      rating_score: null,
      user_rating_weighted: null,
      ...fields,
    } as never);
  assert.equal(item({ total_reviews: 0 }).userScore5, 0);
  assert.equal(item({}).userScore5, 0, 'a row without the count has no star');
  assert.equal(item({ total_reviews: 9, average_rating: 4.5 }).userScore5, 4.5);
});
