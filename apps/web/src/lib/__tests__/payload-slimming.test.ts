import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import viMessages from '../../../locales/vi.json';
import StarRating from '../../components/elementary/StarRating';
import IconSprite from '../../components/elementary/IconSprite';
import { withLeaderboardRow, withoutSpecSheet } from '../hero-products';

// DOS/Rate#2204: category pages and the leaderboard shipped 1 to 2.6 MB of HTML.
const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.join(here, rel), 'utf8');

const Provider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;
const render = (node: React.ReactNode) =>
  renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale: 'vi', messages: viMessages, timeZone: 'Asia/Ho_Chi_Minh' },
      node
    )
  );

// 1. A rating draws its stars with <use>, two svg rows, no inline path data.
const stars = render(
  React.createElement(StarRating, { value: 4.2, count: 19 })
);
assert.ok(!stars.includes('<path'), 'stars must not inline the star path');
assert.equal((stars.match(/<svg/g) ?? []).length, 2);
assert.equal((stars.match(/<use /g) ?? []).length, 10);
assert.ok(stars.includes('href="#rate-icon-star"'));
assert.ok(stars.includes('aria-label="4.2 trên 5 sao, 19 đánh giá"'));
assert.ok(stars.includes('data-rating="4.2"'));
assert.match(stars, /style="width:84%"/, 'fill width is rounded');
assert.ok(stars.length < 1600, `a rating stays small (${stars.length} bytes)`);

// 2. The sprite defines every symbol the pages reference, once.
const sprite = renderToStaticMarkup(React.createElement(IconSprite));
const defined = [...sprite.matchAll(/<symbol id="(rate-icon-[A-Za-z]+)"/g)].map(
  (m) => m[1]
);
assert.deepEqual(
  [...defined].sort(),
  [
    'rate-icon-bell',
    'rate-icon-bellFill',
    'rate-icon-checkLg',
    'rate-icon-graphUpArrow',
    'rate-icon-patchCheckFill',
    'rate-icon-plusLg',
    'rate-icon-star',
  ].sort()
);
assert.ok(read('../../app/[locale]/layout.tsx').includes('<IconSprite />'));
for (const rel of [
  '../../components/product/ProductCard.tsx',
  '../../components/compare/CompareQuickToggle.tsx',
  '../../components/watchlist/WatchlistQuickToggle.tsx',
]) {
  assert.ok(!read(rel).includes("from 'react-icons/bs'"), rel);
}

// 3. Rows for the lists drop what no list reads.
const row = {
  id: 'v1',
  slug: 'iphone-duo-256gb',
  name: 'iPhone Duo',
  brand: 'Apple',
  category_id: 'c1',
  thumbnail: '/img/a.jpg',
  images: [
    '/img/a.jpg',
    '[object Object]',
    '/img/b.jpg',
    '/img/c.jpg',
  ] as string[],
  colors: ['black'],
  created_at: '2026-11-30T18:31:29.900681+00:00',
  updated_at: '2026-12-02T00:41:39.854711+00:00',
  key_specs: {
    screen: '6.9"',
    price_spread_audit: { verdict: 'tight_market_consensus', spread_pct: 0 },
  },
  specifications: { category_slug: 'smartphones' },
  metadata: { category_slug: 'smartphones' },
  item_variants: [
    {
      id: 'v1',
      variant_key: '256gb',
      variant_name: '256GB',
      storage_gb: 256,
      min_price: 64_490_000,
    },
    {
      id: 'v2',
      variant_key: '512gb',
      variant_name: '512GB',
      storage_gb: 512,
      min_price: 74_490_000,
    },
  ],
} as unknown as MasterProduct;

const slim = withoutSpecSheet(row);
assert.ok(!('price_spread_audit' in (slim.key_specs ?? {})));
assert.equal((slim.key_specs as Record<string, unknown>).screen, '6.9"');
assert.equal(slim.created_at, '');
assert.equal(slim.updated_at, '');
assert.deepEqual(slim.colors, ['black'], 'colors stay: compare shows them');

const lb = withLeaderboardRow(row) as unknown as Record<string, unknown>;
assert.deepEqual(lb.images, ['/img/a.jpg']);
assert.equal(lb.thumbnail, '/img/a.jpg');
assert.deepEqual(lb.item_variants, [
  { id: 'v1', variant_key: '256gb', storage_gb: null, min_price: 0 },
  { id: 'v2', variant_key: '512gb', storage_gb: null, min_price: 0 },
]);
assert.ok(
  JSON.stringify(lb).length < JSON.stringify(row).length,
  'a leaderboard row is smaller than the stored row'
);

// An Item with a single variant needs no chip: the explorer reads chips only
// when there are several.
const single = withLeaderboardRow({
  ...row,
  item_variants: [
    (row as unknown as { item_variants: unknown[] }).item_variants[0],
  ],
} as unknown as MasterProduct) as unknown as Record<string, unknown>;
assert.ok(!('item_variants' in single));

// The leaderboard page uses the slim row.
const lbPage = read('../../app/[locale]/leaderboard/page.tsx');
assert.ok(lbPage.includes('products.map(withLeaderboardRow)'));

console.log('payload-slimming tests passed');
