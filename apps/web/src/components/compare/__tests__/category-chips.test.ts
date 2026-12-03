import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildCompareCategoryChips } from '../category-chips';

const here = path.dirname(fileURLToPath(import.meta.url));
const workspaceSource = fs.readFileSync(
  path.join(here, '..', 'CompareWorkspace.tsx'),
  'utf8'
);

const TABS = [
  { slug: 'smartphones', label: 'Smartphones' },
  { slug: 'tablets', label: 'Tablets' },
  { slug: 'bank-savings', label: 'Bank savings' },
  { slug: 'restaurants', label: 'Restaurants' },
];
const categoryOf = (item: { cat: string }) => item.cat;

// An empty basket shows every category with a count of 0, never a catalog size.
{
  const chips = buildCompareCategoryChips(TABS, [], categoryOf, 'bank-savings');
  assert.deepEqual(
    chips.map((c) => c.slug),
    TABS.map((t) => t.slug),
    'one chip per comparable category'
  );
  assert.deepEqual(
    chips.map((c) => c.count),
    [0, 0, 0, 0]
  );
  assert.deepEqual(
    chips.map((c) => c.isActive),
    [false, false, true, false]
  );
}

// The count is the basket's items in that category.
{
  const basket = [{ cat: 'tablets' }, { cat: 'tablets' }, { cat: 'tablets' }];
  const chips = buildCompareCategoryChips(TABS, basket, categoryOf, 'tablets');
  assert.deepEqual(
    chips.map((c) => [c.slug, c.count]),
    [
      ['smartphones', 0],
      ['tablets', 3],
      ['bank-savings', 0],
      ['restaurants', 0],
    ]
  );
}

// A mixed basket and an item in an unlisted category stay honest.
{
  const basket = [{ cat: 'smartphones' }, { cat: 'tablets' }, { cat: 'other' }];
  const chips = buildCompareCategoryChips(TABS, basket, categoryOf, null);
  assert.deepEqual(
    chips.map((c) => c.count),
    [1, 1, 0, 0]
  );
  assert.ok(chips.every((c) => !c.isActive));
}

// The switcher renders every tab from the helper, with no directory filter that
// hides unpopulated categories and no candidate-catalog count.
{
  assert.match(workspaceSource, /buildCompareCategoryChips\(/);
  const switcher = workspaceSource.slice(
    workspaceSource.indexOf("aria-label={t('categoryTabsAria')}"),
    workspaceSource.indexOf('Top Interactive Autocomplete Search')
  );
  assert.ok(switcher.length > 0, 'found the category switcher');
  assert.doesNotMatch(switcher, /isCategoryVisibleInDirectory/);
  assert.doesNotMatch(switcher, /dedupedCatalogCandidates/);
}

console.log('category-chips tests passed');
