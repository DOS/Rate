import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { withDealRow } from '../../../lib/hero-products';
import DealFinderWorkspace, {
  availableDealPersonas,
  rankProductsForDealFinder,
} from '../DealFinderWorkspace';

// DOS/Rate#3158: /deals sent every field of every row to the Deal Finder (329
// KB raw in the HTML). It now sends the leaderboard row shape, which keeps what
// the scores read. Ranking and the rendered page must come out the same.
console.warn('🧪 deals slim rows suite (DOS/Rate#3158)');

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function row(over: Record<string, unknown>): MasterProduct {
  return {
    id: 'id-1',
    category_id: 'c28b70ea-3dd2-4932-a57f-57b5bc4411cd',
    brand: 'Apple',
    model: 'iPhone 16',
    variant_name: '128GB',
    model_key: 'apple:iphone-16:128gb',
    name: 'Apple iPhone 16',
    slug: 'apple-iphone-16-128gb',
    description: 'a long description '.repeat(20),
    ram_gb: 8,
    storage_gb: 128,
    screen_size_inch: 6.1,
    battery_mah: 3561,
    has_5g: true,
    specifications: {
      category_slug: 'smartphones',
      camera: { main_mp: 48 },
      display: { size_inch: 6.1, refresh_hz: 60 },
      battery: { capacity_mah: 3561 },
      performance: { chip: 'A18' },
      notes: { text: 'not read by any score '.repeat(30) },
    },
    key_specs: {
      chip: 'A18',
      camera: '48MP',
      battery: '3561 mAh',
      screen: '6.1 inch OLED',
    },
    images: ['a.jpg', 'b.jpg', 'c.jpg'],
    thumbnail: 'a.jpg',
    colors: ['Black', 'White'],
    min_price: 21990000,
    max_price: 25990000,
    merchant_count: 8,
    total_reviews: 236,
    average_rating: 4.5,
    status: 'published',
    metadata: {
      category_slug: 'smartphones',
      wave: 'e1',
      extra: 'x'.repeat(80),
    },
    created_at: '2026-01-01',
    updated_at: '2026-02-01',
    entity_type: 'product',
    expert_rating: 8.6,
    expert_review_summary: 'summary '.repeat(20),
    expert_criteria_scores: { camera: 9, battery: 8, performance: 9 },
    user_rating_weighted: 4.1,
    authentic_review_count: 34,
    spec_provenance: { camera: 'gsmarena' },
    rating_score: 4.2,
    rating_weight_sum: 18.25,
    criteria_scores: { value: 4 },
    item_id: 'item-1',
    variant_key: '128gb',
    sort_order: null,
    expert_source_count: 3,
    item_slug: 'apple-iphone-16',
    item_variants: [
      {
        id: 'id-1',
        variant_key: '128gb',
        variant_name: '128GB',
        storage_gb: 128,
        min_price: 21990000,
      },
      {
        id: 'id-2',
        variant_key: '256gb',
        variant_name: '256GB',
        storage_gb: 256,
        min_price: 24990000,
      },
    ],
    ...over,
  } as unknown as MasterProduct;
}

const products: MasterProduct[] = [
  row({}),
  row({
    id: 'id-3',
    slug: 'samsung-galaxy-s25-256gb',
    item_slug: 'samsung-galaxy-s25',
    name: 'Samsung Galaxy S25',
    brand: 'Samsung',
    model: 'Galaxy S25',
    min_price: 18990000,
    max_price: 22990000,
    rating_score: null,
    user_rating_weighted: 3.9,
    expert_rating: null,
    expert_criteria_scores: {},
    item_variants: undefined,
  }),
  row({
    id: 'id-4',
    slug: 'macbook-air-m4-16gb',
    item_slug: 'macbook-air-m4',
    name: 'MacBook Air M4',
    brand: 'Apple',
    model: 'MacBook Air M4',
    category_id: 'laptops-id',
    metadata: { category_slug: 'laptops' },
    specifications: { category_slug: 'laptops', display: { size_inch: 13.6 } },
    min_price: 28990000,
    max_price: 31990000,
    thumbnail: null,
    images: [],
  }),
  row({
    id: 'id-6',
    slug: 'bank-savings-pcb-12m',
    item_slug: undefined,
    name: 'PCB savings 12 months',
    brand: 'PCB',
    model: 'Savings 12m',
    category_id: 'bank-savings-id',
    metadata: { category_slug: 'smartphones', currency: 'PCT', wave: 'e2' },
    min_price: 5.5,
    max_price: 6.2,
  }),
  row({
    id: 'id-5',
    slug: 'budget-phone-64gb',
    item_slug: undefined,
    name: 'Budget Phone',
    brand: 'Brand X',
    model: 'Budget',
    min_price: 2990000,
    max_price: 2990000,
    rating_score: null,
    user_rating_weighted: null,
    total_reviews: 0,
    average_rating: 0,
    authentic_review_count: 0,
    expert_rating: null,
    expert_criteria_scores: {},
    item_variants: [],
  }),
];

// The ranked item embeds its source row (`product`); the Deal Finder never
// reads it, so it is the one key allowed to differ.
function ranked(
  rows: readonly MasterProduct[],
  options: Parameters<typeof rankProductsForDealFinder>[1]
) {
  return rankProductsForDealFinder(rows, options).map((item) => {
    const { product: _product, ...rest } = item as unknown as Record<
      string,
      unknown
    >;
    return rest;
  });
}

function main() {
  const slim = products.map(withDealRow);
  assert.ok(
    JSON.stringify(slim).length < JSON.stringify(products).length / 1.5,
    'slim rows are a fraction of the full ones'
  );
  assert.doesNotMatch(
    JSON.stringify(slim),
    /a long description|not read by any score|summary summary/,
    'description, notes and the review summary stay out'
  );

  const pct = slim.find((p) => p.slug === 'bank-savings-pcb-12m');
  assert.equal(
    (pct?.metadata as { currency?: string } | undefined)?.currency,
    'PCT',
    'the metadata currency survives'
  );
  assert.ok(
    rankProductsForDealFinder(slim, {
      categoryFilter: 'all',
      persona: 'default',
      maxBudgetVnd: 1e12,
      searchQuery: '',
    }).some((d) => d.slug === 'bank-savings-pcb-12m' && d.currency === 'PCT'),
    'a PCT row ranks as PCT'
  );

  // 1. Ranking and personas: every persona, category and filter.
  const personas = [
    'default',
    'value_hunter',
    'photography',
    'gaming',
    'endurance',
  ] as const;
  for (const categoryFilter of ['all', 'smartphones', 'laptops'] as const) {
    assert.deepEqual(
      availableDealPersonas(slim, categoryFilter),
      availableDealPersonas(products, categoryFilter),
      `${categoryFilter}: personas`
    );
    for (const persona of personas) {
      for (const [maxBudgetVnd, searchQuery] of [
        [1e12, ''],
        [20_000_000, ''],
        [1e12, 'iphone'],
      ] as const) {
        const options = { categoryFilter, persona, maxBudgetVnd, searchQuery };
        const a = ranked(slim, options);
        const b = ranked(products, options);
        assert.deepEqual(
          a,
          b,
          `${categoryFilter} ${persona} ${maxBudgetVnd} "${searchQuery}"`
        );
      }
    }
  }
  assert.ok(
    ranked(products, {
      categoryFilter: 'all',
      persona: 'default',
      maxBudgetVnd: 1e12,
      searchQuery: '',
    }).length >= 3,
    'the fixture ranks several products'
  );

  // 2. The rendered Deal Finder, in two locales, is the same markup.
  for (const [locale, catalog] of [
    ['vi', viMessages],
    ['en', enMessages],
  ] as const) {
    const messages = pickClientMessages(
      catalog as unknown as Record<string, unknown>,
      'deals'
    );
    const render = (rows: MasterProduct[]) =>
      renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
          React.createElement(DealFinderWorkspace, {
            products: rows,
            dealRadar: null,
          })
        )
      );
    assert.equal(render(slim), render(products), `${locale}: same markup`);
  }

  // 3. The pages' secondary links prefetch on intent: a breadcrumb Home link
  // prefetched the whole home page (35 KB, twice) on load, and the deals
  // Leaderboard button the leaderboard (37 KB, twice).
  const here = path.dirname(fileURLToPath(import.meta.url));
  const page = (rel: string) =>
    readFileSync(path.join(here, '../../../app/[locale]', rel), 'utf8');
  for (const rel of [
    'leaderboard/page.tsx',
    'merchants/page.tsx',
    'merchants/[id]/page.tsx',
    'compare/page.tsx',
    'smartphones/[slug]/page.tsx',
  ]) {
    const src = page(rel);
    const start = src.indexOf('data-testid="breadcrumb"');
    assert.ok(start > 0, `${rel}: has a breadcrumb`);
    const crumb = src.slice(start, src.indexOf('</nav>', start));
    assert.doesNotMatch(
      crumb,
      /<Link[\s>]/,
      `${rel}: breadcrumb is intent-prefetched`
    );
    assert.match(crumb, /<IntentLink[\s>]/, `${rel}: breadcrumb IntentLink`);
  }
  assert.match(
    page('deals/page.tsx'),
    /<IntentLink href="\/leaderboard">/,
    'deals page: Leaderboard button prefetches on intent'
  );

  console.warn('✅ deals slim rows suite passed (DOS/Rate#3158)');
}

main();
