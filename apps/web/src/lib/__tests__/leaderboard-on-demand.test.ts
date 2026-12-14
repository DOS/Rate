import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { MasterProduct } from '@repo/shared-data';
import viMessages from '../../../locales/vi.json';
import enMessages from '../../../locales/en.json';
import csMessages from '../../../locales/cs.json';

// DOS/Rate#2229: /leaderboard shipped the top 100 of all 32 categories.
const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.join(here, rel), 'utf8');

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

async function main() {
  const nodeModule = await import('node:module');
  const extMap = (
    nodeModule.default as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }

  const {
    filteredCountsForRows,
    parseLeaderboardCategory,
    buildLeaderboardCategoryPayload,
    DEFAULT_LEADERBOARD_CATEGORY,
  } = await import('../../server/rate/leaderboard-rows');

  // 1. Category parsing: only the 32 tabs, anything else is not a tab.
  assert.equal(DEFAULT_LEADERBOARD_CATEGORY, 'smartphones');
  assert.equal(parseLeaderboardCategory('earbuds'), 'earbuds');
  assert.equal(parseLeaderboardCategory('  EARBUDS '), 'earbuds');
  assert.equal(parseLeaderboardCategory('nope'), null);
  assert.equal(parseLeaderboardCategory('all'), null);
  assert.equal(parseLeaderboardCategory(''), null);
  assert.equal(parseLeaderboardCategory(null), null);
  assert.equal(parseLeaderboardCategory('../../etc'), null);

  // 2. Only the counts a tab's own rows need are sent with it.
  const rows = [
    {
      id: 'a',
      item_variants: [{ id: 'a' }, { id: 'a2' }],
    },
    { id: 'b' },
  ] as unknown as MasterProduct[];
  const counts = filteredCountsForRows(rows, {
    a: 2,
    a2: 3,
    b: 1,
    other: 9,
  });
  assert.deepEqual(counts, { a: 5, a2: 3, b: 1 });
  assert.ok(!('other' in counts));

  // 3. The payload: slim rows, display names formatted once.
  const product = {
    id: 'p1',
    slug: 'sony-wf-1000xm6',
    name: 'Sony WF-1000XM6',
    brand: 'Sony',
    model: 'WF-1000XM6',
    category_id: 'c1',
    thumbnail: '/img/a.jpg',
    images: ['/img/a.jpg', '/img/b.jpg'],
    metadata: { category_slug: 'earbuds' },
    specifications: { category_slug: 'earbuds' },
    key_specs: { price_spread_audit: { verdict: 'x' } },
  } as unknown as MasterProduct;
  const payload = buildLeaderboardCategoryPayload('earbuds', [product], 'vi', {
    p1: 4,
  });
  assert.equal(payload.category, 'earbuds');
  assert.equal(payload.rows.length, 1);
  assert.deepEqual((payload.rows[0] as { images: string[] }).images, [
    '/img/a.jpg',
  ]);
  assert.ok(
    !('price_spread_audit' in (payload.rows[0]?.key_specs ?? {})),
    'rows from the route are the same slim rows as the page'
  );
  assert.deepEqual(payload.filteredReviewCounts, { p1: 4 });

  // 4. The route: bad category is a 400 before any data is read.
  const route = await import('../../app/api/leaderboard-rows/route');
  const bad = await route.GET(
    new Request('https://rate.vn/api/leaderboard-rows?category=nope') as never
  );
  assert.equal(bad.status, 400);
  const options = await route.OPTIONS();
  assert.equal(options.status, 204);

  // 5. The explorer: a tab whose rows are not loaded shows its count from the
  // summary, and a loading note when it is the active tab.
  const Provider = NextIntlClientProvider as React.ComponentType<{
    locale: string;
    messages: Record<string, unknown>;
    timeZone: string;
    children?: React.ReactNode;
  }>;
  const { default: LeaderboardExplorer } =
    await import('../../components/leaderboard/LeaderboardExplorer');
  const renderExplorer = (
    props: Record<string, unknown>,
    messages: Record<string, unknown>,
    locale: string
  ) =>
    renderToStaticMarkup(
      React.createElement(
        Provider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(LeaderboardExplorer as never, {
          locale,
          ...props,
        })
      )
    );
  const phone = {
    ...(product as object),
    id: 'ph1',
    slug: 'phone-1',
    name: 'Phone 1',
    rating_score: 4.5,
    average_rating: 4.5,
    user_rating_weighted: 4.5,
    total_reviews: 12,
    authentic_review_count: 12,
    min_price: 9_000_000,
    category_id: 'cat-phone',
    metadata: { category_slug: 'smartphones' },
    specifications: { category_slug: 'smartphones' },
  };
  const summary = { smartphones: 1, earbuds: 7, laptops: 3 };

  const first = renderExplorer(
    { products: [phone], categoryCounts: summary },
    viMessages,
    'vi'
  );
  assert.ok(first.includes('Phone 1'), 'the first tab is server-rendered');
  assert.ok(
    !first.includes('data-testid="leaderboard-category-loading"'),
    'no loading note on the loaded tab'
  );
  assert.ok(
    !first.includes('data-testid="category-picker-grid"'),
    'closed category picker defers mounting the 38-category popover grid (#3918)'
  );
  const expanded = renderExplorer(
    {
      products: [phone],
      categoryCounts: { ...summary, cameras: 4 },
    },
    viMessages,
    'vi'
  );
  const triggerCount = (html: string) =>
    html.match(/data-testid="category-picker-trigger"[\s\S]*?<\/button>/)?.[0];
  assert.notEqual(
    triggerCount(expanded),
    triggerCount(first),
    'picker visible category count reflects categoryCounts summary'
  );

  const { default: CategoryPickerPopover } =
    await import('../../components/leaderboard/CategoryPickerPopover');
  const openPickerHtml = renderToStaticMarkup(
    React.createElement(CategoryPickerPopover, {
      options: [
        {
          slug: 'smartphones',
          iconName: 'phone',
          label: 'Smartphones',
          count: 1,
        },
        {
          slug: 'earbuds',
          iconName: 'earbuds',
          label: 'ANC Earbuds',
          count: 7,
        },
        { slug: 'laptops', iconName: 'laptop', label: 'Laptops', count: 3 },
      ],
      hotCategories: [
        {
          slug: 'smartphones',
          iconName: 'phone',
          label: 'Smartphones',
          count: 1,
        },
      ],
      activeCategory: 'smartphones',
      showHubToggle: false,
      locale: 'en',
      defaultOpen: true,
      copy: {
        ariaLabel: 'Choose category',
        popoverRegionAria: 'Category directory',
        triggerLabel: 'Category',
        allHubLabel: 'All',
        categoriesCountLabel: '3 categories',
        searchPlaceholder: 'Search categories',
        closeAria: 'Close',
        mostViewedTitle: 'Most viewed',
        allHubBtn: 'All',
        emptySearch: 'No matches',
        rankHint: 'Ranked',
        formatViewsShort: (v: string) => v,
        groupLabels: {
          tech: 'Tech',
          appliances: 'Appliances',
          foodStays: 'Food & Stays',
          financeTelecom: 'Finance & Telecom',
          healthEducation: 'Health & Education',
          realEstateLifestyle: 'Real Estate & Lifestyle',
        },
      },
      onSelectCategory: () => {},
      onSelectHub: () => {},
    })
  );
  const earbudsButton = openPickerHtml.match(
    /<button[^>]*data-testid="category-picker-opt-earbuds"[^>]*>[\s\S]*?<\/button>/
  );
  assert.ok(
    earbudsButton?.[0].includes('>7<'),
    'tab count comes from the summary when popover opens'
  );

  const waiting = renderExplorer(
    { products: [phone], categoryCounts: summary, initialCategory: 'earbuds' },
    viMessages,
    'vi'
  );
  assert.ok(waiting.includes('data-testid="leaderboard-category-loading"'));
  assert.ok(waiting.includes('Đang tải bảng xếp hạng của ngành này'));

  // The loading note is translated in every locale.
  for (const [messages, locale] of [
    [enMessages, 'en'],
    [csMessages, 'cs'],
  ] as const) {
    const html = renderExplorer(
      {
        products: [phone],
        categoryCounts: summary,
        initialCategory: 'laptops',
      },
      messages as unknown as Record<string, unknown>,
      locale
    );
    assert.ok(html.includes('leaderboard-category-loading'), locale);
  }

  // 6. Copy parity and source guards.
  for (const [lang, messages] of Object.entries({
    vi: viMessages,
    en: enMessages,
    cs: csMessages,
  })) {
    const lb = (messages as { leaderboard: Record<string, string> })
      .leaderboard;
    for (const key of [
      'categoryLoading',
      'categoryLoadError',
      'categoryRetry',
    ]) {
      assert.ok(lb[key], `${lang} leaderboard.${key} is missing`);
      assert.ok(!/[–—]/.test(lb[key]!), `${lang} ${key} has a dash`);
    }
  }
  const page = read('../../app/[locale]/leaderboard/page.tsx');
  assert.ok(page.includes('hubPreviews={hubPreviews}'));
  assert.ok(page.includes('categoryCounts={categoryCounts}'));
  assert.ok(!page.includes('products={firstTab.rows}'));
  assert.ok(!page.includes('products.map(withLeaderboardRow)'));
  assert.ok(!page.includes('searchParams'), 'the page stays cached (#508)');
  const rowsRoute = read('../../app/api/leaderboard-rows/route.ts');
  assert.ok(rowsRoute.includes('buildLeaderboardCategoryPayload('));
  const explorer = read('../../components/leaderboard/LeaderboardExplorer.tsx');
  assert.ok(explorer.includes('/api/leaderboard-rows?category='));

  console.log('leaderboard-on-demand tests passed');
}

void main();
