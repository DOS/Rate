import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MasterProduct } from '@/lib/rate-domain';
import { guardRpcRowsByShownRating } from '../rate-api';

// DOS/Rate#3525: the deployed search_master_products still ranks and filters a
// marketplace average with no authentic review. Until its migration lands, the
// page it returns is filtered and ordered again on the rating the pages show.

const row = (id: string, fields: Record<string, unknown>) =>
  ({
    id,
    rating_score: null,
    user_rating_weighted: null,
    ...fields,
  }) as unknown as MasterProduct;

// The order the old SQL gave: the two unrated 5.0 rows first.
const rpcOrder = [
  row('a', { average_rating: 5, total_reviews: 12, authentic_review_count: 0 }),
  row('c', { average_rating: 5, total_reviews: 0, authentic_review_count: 0 }),
  row('g', {
    average_rating: 4.8,
    total_reviews: 9,
    authentic_review_count: 9,
  }),
  row('b', {
    average_rating: 4.5,
    total_reviews: 20,
    authentic_review_count: 20,
  }),
  row('e', {
    rating_score: 4.2,
    average_rating: 5,
    total_reviews: 0,
    authentic_review_count: 0,
  }),
];
const ids = (rows: MasterProduct[]) => rows.map((r) => r.id).join('');

test('a minimum rating drops a row whose only rating is an average with no authentic review', () => {
  assert.equal(ids(guardRpcRowsByShownRating(rpcOrder, 4, undefined)), 'gbe');
  assert.equal(ids(guardRpcRowsByShownRating(rpcOrder, 4.9, undefined)), '');
});

test('"highest rated" puts the unrated rows after the rated ones, ties keep the RPC order', () => {
  assert.equal(
    ids(guardRpcRowsByShownRating(rpcOrder, undefined, 'rating_desc')),
    'gbeac'
  );
});

test('another sort or no minimum leaves the page as the RPC returned it', () => {
  assert.equal(
    ids(guardRpcRowsByShownRating(rpcOrder, undefined, 'price_asc')),
    'acgbe'
  );
  assert.equal(
    ids(guardRpcRowsByShownRating(rpcOrder, undefined, undefined)),
    'acgbe'
  );
});

test('a row with authentic reviews keeps the old result', () => {
  const fixed = [
    row('x', {
      average_rating: 4.6,
      total_reviews: 3,
      authentic_review_count: 3,
    }),
  ];
  assert.equal(ids(guardRpcRowsByShownRating(fixed, 4.5, 'rating_desc')), 'x');
});
