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

// DOS/Rate#3518: /leaderboard showed a green 5,0 beside "(0)" for a listing
// whose 34 marketplace ratings were all filtered out (average_rating 5.00,
// total_reviews 34, authentic_review_count 0, no stored score).
test('a marketplace average with 0 authentic reviews is unrated on every surface', () => {
  const filteredOut = {
    user_rating_weighted: 0,
    rating_score: null,
    average_rating: 5,
    total_reviews: 34,
    authentic_review_count: 0,
  };
  assert.equal(resolveMarketplaceAverageRating5(filteredOut), 0);
  assert.equal(
    resolveCompareEffectiveUserRating(filteredOut as never),
    0,
    'product page, cards, compare and OG read the resolver'
  );
  assert.equal(
    resolveCompareEffectiveUserRating({
      ...filteredOut,
      authentic_review_count: 3,
    } as never),
    5,
    'an authentic review puts the average back'
  );
  assert.equal(
    resolveCompareEffectiveUserRating({
      ...filteredOut,
      rating_score: 4.1,
    } as never),
    4.1,
    'the stored score still wins'
  );

  const scored = (fields: Record<string, unknown>) =>
    scoreMasterProductForLeaderboard({
      id: 'm1',
      slug: 'cocoon',
      name: 'Cocoon',
      category_id: 'c1',
      ...filteredOut,
      ...fields,
    } as never);
  const unrated = scored({});
  assert.equal(unrated.userScore5, 0);
  assert.equal(unrated.activeScore5, 0);
  assert.equal(unrated.combinedScore5, 0);

  // Ranking follows the display: the filtered-out row sits below a row with
  // a real review, not above it on the marketplace 5.0.
  const real = scored({
    id: 'm2',
    slug: 'real',
    name: 'Real',
    average_rating: 4.2,
    total_reviews: 20,
    authentic_review_count: 20,
  });
  assert.ok(real.userScore5 > unrated.userScore5);

  const hero = toHeroProductSuggestions([
    {
      id: 'm1',
      slug: 'cocoon',
      name: 'Cocoon',
      ...filteredOut,
    } as never,
  ])[0]!;
  assert.equal(hero.authentic_review_count, 0);
});
