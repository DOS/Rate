import assert from 'node:assert/strict';
import {
  countCatalogEntriesByCategory,
  sumCatalogEntryReviewsByCategory,
} from '../item-directory';

// DOS/Rate#2202: the home page counted variants (93 bank savings terms) where
// the category page lists Items (6).
const rows = [
  // Three variants of one published Item (each carries Item-wide review count 10).
  {
    id: 'm1',
    categoryId: 'cat-a',
    itemId: 'item-1',
    authenticReviewCount: 10,
  },
  {
    id: 'm2',
    categoryId: 'cat-a',
    itemId: 'item-1',
    authenticReviewCount: 10,
  },
  {
    id: 'm3',
    categoryId: 'cat-a',
    itemId: 'item-1',
    authenticReviewCount: 10,
  },
  // A second Item, one variant (stale variant says 12 while Item row says 8).
  {
    id: 'm4',
    categoryId: 'cat-a',
    itemId: 'item-2',
    authenticReviewCount: 12,
  },
  // Linked to an Item that is not published: counts as itself, like the page.
  {
    id: 'm5',
    categoryId: 'cat-a',
    itemId: 'item-draft',
    authenticReviewCount: 4,
  },
  // Not linked to any Item yet.
  { id: 'm6', categoryId: 'cat-a', itemId: null, authenticReviewCount: '5' },
  { id: 'm7', categoryId: 'cat-a' },
  // Another category: two variants of one published Item with 0 reviews.
  { id: 'm8', categoryId: 'cat-b', itemId: 'item-3', authenticReviewCount: 0 },
  { id: 'm9', categoryId: 'cat-b', itemId: 'item-3', authenticReviewCount: 0 },
  // No category or no id never counts.
  { id: 'm10', categoryId: null, itemId: 'item-1', authenticReviewCount: 99 },
  { id: '', categoryId: 'cat-b', itemId: null, authenticReviewCount: 99 },
];
const published = new Set(['item-1', 'item-2', 'item-3']);
const counts = countCatalogEntriesByCategory(rows, published);
assert.equal(counts.get('cat-a'), 5); // item-1, item-2, m5, m6, m7
assert.equal(counts.get('cat-b'), 1); // item-3
assert.equal(counts.has('cat-c'), false);

// DOS/Rate#4163: review counts deduplicate across sibling variants of a
// published Item and prefer the authoritative `rate.items.authentic_review_count`
// when provided (even when lower than a skipped-lock variant row).
const itemReviewCounts = new Map<string, number>([
  ['item-1', 10],
  ['item-2', 8],
  ['item-3', 0],
]);
const reviewSumsWithItemMap = sumCatalogEntryReviewsByCategory(
  rows,
  published,
  itemReviewCounts
);
// cat-a: item-1 (10 once, not 30) + item-2 (8 from items map) + m5 (4) + m6 (5) + m7 (0) = 27
assert.equal(reviewSumsWithItemMap.get('cat-a'), 27);
assert.equal(reviewSumsWithItemMap.get('cat-b'), 0);
assert.equal(reviewSumsWithItemMap.has('cat-c'), false);

// Without `itemReviewCountById`, published Items still deduplicate across variants via max.
const reviewSumsWithoutItemMap = sumCatalogEntryReviewsByCategory(
  rows,
  published
);
// cat-a: item-1 (10 once) + item-2 (12 from m4) + m5 (4) + m6 (5) + m7 (0) = 31
assert.equal(reviewSumsWithoutItemMap.get('cat-a'), 31);

// With no published Items every master counts as itself (the fallback count).
const variantOnly = countCatalogEntriesByCategory(rows, new Set());
assert.equal(variantOnly.get('cat-a'), 7);
assert.equal(variantOnly.get('cat-b'), 2);
const variantOnlyReviews = sumCatalogEntryReviewsByCategory(rows, new Set());
assert.equal(variantOnlyReviews.get('cat-a'), 51); // 10 + 10 + 10 + 12 + 4 + 5 + 0

console.log('catalog-entry-counts tests passed');
