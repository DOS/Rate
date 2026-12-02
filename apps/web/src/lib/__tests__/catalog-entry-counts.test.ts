import assert from 'node:assert/strict';
import { countCatalogEntriesByCategory } from '../item-directory';

// DOS/Rate#2202: the home page counted variants (93 bank savings terms) where
// the category page lists Items (6).
const rows = [
  // Three variants of one published Item.
  { id: 'm1', categoryId: 'cat-a', itemId: 'item-1' },
  { id: 'm2', categoryId: 'cat-a', itemId: 'item-1' },
  { id: 'm3', categoryId: 'cat-a', itemId: 'item-1' },
  // A second Item, one variant.
  { id: 'm4', categoryId: 'cat-a', itemId: 'item-2' },
  // Linked to an Item that is not published: counts as itself, like the page.
  { id: 'm5', categoryId: 'cat-a', itemId: 'item-draft' },
  // Not linked to any Item yet.
  { id: 'm6', categoryId: 'cat-a', itemId: null },
  { id: 'm7', categoryId: 'cat-a' },
  // Another category.
  { id: 'm8', categoryId: 'cat-b', itemId: 'item-3' },
  { id: 'm9', categoryId: 'cat-b', itemId: 'item-3' },
  // No category or no id never counts.
  { id: 'm10', categoryId: null, itemId: 'item-1' },
  { id: '', categoryId: 'cat-b', itemId: null },
];
const published = new Set(['item-1', 'item-2', 'item-3']);
const counts = countCatalogEntriesByCategory(rows, published);
assert.equal(counts.get('cat-a'), 5); // item-1, item-2, m5, m6, m7
assert.equal(counts.get('cat-b'), 1); // item-3
assert.equal(counts.has('cat-c'), false);

// With no published Items every master counts as itself (the old count).
const variantOnly = countCatalogEntriesByCategory(rows, new Set());
assert.equal(variantOnly.get('cat-a'), 7);
assert.equal(variantOnly.get('cat-b'), 2);

console.log('catalog-entry-counts tests passed');
