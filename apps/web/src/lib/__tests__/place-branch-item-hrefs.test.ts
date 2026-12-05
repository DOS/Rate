import assert from 'node:assert/strict';

import {
  canonicalizeBranchSiblingHrefs,
  type BranchItemLink,
  type PlaceBranchSibling,
} from '../place-details';

// DOS/Rate#2380: a branch link goes to the branch's Item page, not to its
// master slug, which the site redirects.
const branch = (id: string, slug: string): PlaceBranchSibling => ({
  master_id: id,
  slug,
  name: slug,
  href: `/cafes/${slug}`,
  address: null,
  province_code: '79',
  district_code: null,
  price_min: null,
  price_max: null,
  price_tier: null,
  price_unit: null,
  rating_score: null,
  total_reviews: 0,
});

const multi: BranchItemLink = {
  item: { slug: 'starbucks-35-ben-van-don-q-4' },
  variants: [
    { id: 'm1', slug: 'starbucks-hcm-q4-2c57', variant_key: 'standard' },
    { id: 'm9', slug: 'other', variant_key: 'vip' },
  ],
};
const single: BranchItemLink = {
  item: { slug: 'gym-an-khang' },
  variants: [{ id: 'm2', slug: 'gym-old-slug', variant_key: 'standard' }],
};

const out = canonicalizeBranchSiblingHrefs(
  [
    branch('m1', 'starbucks-hcm-q4-2c57'),
    branch('m2', 'gym-old-slug'),
    branch('m3', 'unlinked-cafe'),
  ],
  new Map([
    ['m1', multi],
    ['m2', single],
  ])
);
assert.equal(out[0]!.href, '/cafes/starbucks-35-ben-van-don-q-4?v=standard');
assert.equal(out[1]!.href, '/cafes/gym-an-khang');
// No Item link: the master href stays.
assert.equal(out[2]!.href, '/cafes/unlinked-cafe');
// The other fields are untouched.
assert.equal(out[0]!.master_id, 'm1');
assert.equal(out[0]!.slug, 'starbucks-hcm-q4-2c57');

// A branch already on its Item slug keeps the same object.
const same = branch('m5', 'gym-an-khang');
const sameOut = canonicalizeBranchSiblingHrefs(
  [same],
  new Map([
    [
      'm5',
      {
        item: { slug: 'gym-an-khang' },
        variants: [{ id: 'm5', slug: 'gym-an-khang', variant_key: 'standard' }],
      },
    ],
  ])
);
assert.equal(sameOut[0], same);
assert.deepEqual(canonicalizeBranchSiblingHrefs([], new Map()), []);

// DOS/Rate#2389: an href that is not `/{category}/{slug}` gives no category,
// so the branch keeps its master href instead of getting a guessed one.
for (const href of ['cafes/odd-shape', '/just-one-segment', '', '//x']) {
  const odd = { ...branch('m6', 'odd-shape'), href };
  const oddOut = canonicalizeBranchSiblingHrefs(
    [odd],
    new Map([['m6', single]])
  );
  assert.equal(oddOut[0], odd, `href ${JSON.stringify(href)} is kept`);
}

console.log('✅ place-branch-item-hrefs passed');
