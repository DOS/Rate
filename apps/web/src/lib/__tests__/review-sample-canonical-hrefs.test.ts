import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { canonicalizeMasterRouteHrefs } from '../item-page';

// DOS/Rate#2411: the home page's recent reviews link the product's Item page,
// not `/{category}/{master slug}`, which the site answers with a 308.
const links = new Map([
  [
    'm-256',
    {
      item: { slug: 'apple-iphone-17' },
      variants: [
        { id: 'm-256', slug: 'apple-iphone-17-256gb', variant_key: '256gb' },
        { id: 'm-512', slug: 'apple-iphone-17-512gb', variant_key: '512gb' },
      ],
    },
  ],
  [
    'm-solo',
    {
      item: { slug: 'galaxy-s25' },
      variants: [
        { id: 'm-solo', slug: 'galaxy-s25-256gb', variant_key: 'standard' },
      ],
    },
  ],
]);

const row = (
  masterId: string | null,
  masterSlug: string | null,
  masterRouteHref: string | null
) => ({ title: `t-${masterId}`, masterId, masterSlug, masterRouteHref });

const rows = [
  row('m-256', 'apple-iphone-17-256gb', '/smartphones/apple-iphone-17-256gb'),
  row('m-solo', 'galaxy-s25-256gb', '/smartphones/galaxy-s25-256gb'),
  // No Item link: the master href stays.
  row('m-none', 'no-item-yet', '/smartphones/no-item-yet'),
  // No master id (rows cached before the id was kept) or no href: unchanged.
  row(null, 'apple-iphone-17-256gb', '/smartphones/apple-iphone-17-256gb'),
  row('m-256', 'apple-iphone-17-256gb', null),
  // An href that is not `/{category}/{slug}`: unchanged.
  row('m-256', 'apple-iphone-17-256gb', 'smartphones/apple-iphone-17-256gb'),
];
const out = canonicalizeMasterRouteHrefs(rows, links);

assert.equal(out[0]!.masterRouteHref, '/smartphones/apple-iphone-17?v=256gb');
assert.equal(out[1]!.masterRouteHref, '/smartphones/galaxy-s25');
for (const i of [2, 3, 4, 5]) assert.equal(out[i], rows[i], `row ${i} is kept`);
// The other fields are untouched.
assert.equal(out[0]!.title, 't-m-256');
assert.equal(out[0]!.masterSlug, 'apple-iphone-17-256gb');

// A row already on its Item href keeps the same object.
const same = row('m-solo', 'galaxy-s25-256gb', '/smartphones/galaxy-s25');
assert.equal(canonicalizeMasterRouteHrefs([same], links)[0], same);
assert.deepEqual(canonicalizeMasterRouteHrefs([], links), []);
assert.equal(canonicalizeMasterRouteHrefs(rows, new Map())[0], rows[0]);

// The platform stats keep each review's master id, and the server layer
// applies the helper to the sample.
const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
assert.match(read('../rate-api.ts'), /masterId: pInfo\?\.masterId \|\| null/);
assert.match(
  read('../../server/rate/index.ts'),
  /recentReviewsSample: canonicalizeMasterRouteHrefs\(/
);

console.log('✅ review-sample-canonical-hrefs passed');
