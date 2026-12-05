import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveListingRatingStar } from '../listing-rating';

// DOS/Rate#2872: a listing star with rating_count 0 must not reach the roll-up.
test('a listing star counts only with ratings behind it', () => {
  assert.equal(resolveListingRatingStar(5, 0), 0);
  assert.equal(resolveListingRatingStar(5, null), 0);
  assert.equal(resolveListingRatingStar(5, undefined), 0);
  assert.equal(resolveListingRatingStar(4.7, 25), 4.7);
  assert.equal(resolveListingRatingStar(0, 25), 0);
  assert.equal(resolveListingRatingStar(null, 25), 0);
  assert.equal(resolveListingRatingStar(Number.NaN, 25), 0);
  assert.equal(resolveListingRatingStar(5, -3), 0);
});
