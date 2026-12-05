import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildCanonicalMasterHrefs } from '../item-page';

// DOS/Rate#2384: the /inspect "view specs" button and its suggestion buttons
// link the Item page, not a master slug the site redirects.
const links = new Map([
  [
    'm-128',
    {
      item: { slug: 'iphone-16-pro' },
      variants: [
        { id: 'm-128', slug: 'iphone-16-pro-128gb', variant_key: '128gb' },
        { id: 'm-256', slug: 'iphone-16-pro-256gb', variant_key: '256gb' },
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

const hrefs = buildCanonicalMasterHrefs(
  [
    {
      id: 'm-128',
      slug: 'iphone-16-pro-128gb',
      categorySlug: 'smartphones',
    },
    { id: 'm-solo', slug: 'galaxy-s25-256gb', categorySlug: 'smartphones' },
    { id: 'm-none', slug: 'no-item-yet', categorySlug: 'smartphones' },
  ],
  links
);

// A multi-variant Item keeps the variant in `?v=`; a single-variant Item has
// none; a master without an Item is absent so the caller keeps its own href.
assert.equal(hrefs['m-128'], '/smartphones/iphone-16-pro?v=128gb');
assert.equal(hrefs['m-solo'], '/smartphones/galaxy-s25');
assert.equal('m-none' in hrefs, false);
assert.deepEqual(buildCanonicalMasterHrefs([], links), {});
assert.deepEqual(
  buildCanonicalMasterHrefs(
    [{ id: 'm-128', slug: 'x', categorySlug: 'smartphones' }],
    new Map()
  ),
  {}
);

// The workspace uses the map for the button and the suggestions, and the
// server attaches it to the inspection.
const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
const workspace = read('../../components/inspect/DeepInspectWorkspace.tsx');
assert.match(workspace, /result\?\.canonicalHrefs\?\.\[master\.id\]/);
assert.match(workspace, /result\.canonicalHrefs\?\.\[item\.id\]/);
assert.match(
  read('../../server/rate/index.ts'),
  /buildCanonicalMasterHrefs\([\s\S]*?\{ \.\.\.inspection, canonicalHrefs \}/
);

console.log('✅ inspect-canonical-hrefs passed');
