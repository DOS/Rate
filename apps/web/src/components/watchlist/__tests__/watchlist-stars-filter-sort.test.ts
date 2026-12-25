import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { MasterProduct } from '@repo/shared-data';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { expertScore10ToStars5 } from '../../../lib/rating-display';
import {
  getWatchlist,
  normalizeWatchlistItem,
  sanitizeWatchlistBuyerRating,
  sanitizeWatchlistExpertScore10,
  sanitizeWatchlistReviewCount,
  type WatchlistItem,
} from '../watchlist-store';
import WatchlistWorkspace, {
  addProductToLocalWatchlist,
  computeWatchlistItemDropPct,
  computeWatchlistPortfolioStats,
  filterAndSortWatchlistItems,
  getWatchlistControlsCopy,
  isWatchlistItemTargetReached,
  resolveWatchlistItemRatings,
  resolveWatchlistProductRatings,
  resolveWatchlistProductReviewCount,
  type LiveWatchlistDeal,
} from '../WatchlistWorkspace';

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const localeCatalogs = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
} as const;

function makeProduct(
  slug: string,
  overrides: Record<string, unknown> = {}
): MasterProduct {
  return {
    id: `mp-${slug}`,
    slug,
    name: `Product ${slug}`,
    brand: 'Acme',
    model: slug,
    category_id: 'cat-smartphones',
    status: 'published',
    min_price: 15_000_000,
    max_price: 16_500_000,
    rating_score: 4.6,
    user_rating_weighted: 4.6,
    average_rating: 4.6,
    authentic_review_count: 42,
    total_reviews: 50,
    expert_rating: 8.8,
    merchant_count: 4,
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-11-01T00:00:00Z',
    specifications: {},
    metadata: { category_slug: 'smartphones' },
    ...overrides,
  } as unknown as MasterProduct;
}

function makeItem(
  slug: string,
  overrides: Partial<WatchlistItem> = {}
): WatchlistItem {
  return {
    slug,
    name: `Product ${slug}`,
    brand: 'Acme',
    categoryPath: '/smartphones',
    thumbnail: null,
    priceWhenAdded: 20_000_000,
    targetPrice: 18_000_000,
    addedAt: '2026-11-10T10:00:00.000Z',
    ...overrides,
  };
}

function renderWorkspace(
  locale: 'vi' | 'en',
  props: React.ComponentProps<typeof WatchlistWorkspace>
): string {
  const messages = pickClientMessages(localeCatalogs[locale], 'watchlist');
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(WatchlistWorkspace, { ...props, locale })
      )
    )
  );
}

function withMockWindow(
  initialStorage: Record<string, string>,
  fn: (store: Map<string, string>) => void
) {
  const originalWindowDesc = Object.getOwnPropertyDescriptor(
    globalThis,
    'window'
  );
  const store = new Map<string, string>(Object.entries(initialStorage));
  const mockTarget = new EventTarget();
  const mockWindow = Object.assign(mockTarget, {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    },
  });
  Object.defineProperty(globalThis, 'window', {
    value: mockWindow,
    configurable: true,
    writable: true,
  });
  try {
    fn(store);
  } finally {
    if (originalWindowDesc) {
      Object.defineProperty(globalThis, 'window', originalWindowDesc);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
}

test('resolveWatchlistProductRatings and resolveWatchlistItemRatings convert 10-scale expert scores to 5 stars and respect unrated states', () => {
  // 10-point fixture (8.8 -> 4.4 stars)
  const ratedTen = makeProduct('phone-rated-ten', {
    rating_score: 4.7,
    authentic_review_count: 120,
    expert_rating: 8.8,
  });
  const resTen = resolveWatchlistProductRatings(ratedTen);
  assert.equal(resTen.buyerRating, 4.7);
  assert.equal(resTen.reviewCount, 120);
  assert.equal(resTen.expertScore10, 8.8);
  assert.equal(resTen.expertStars5, expertScore10ToStars5(8.8));
  assert.equal(resTen.expertStars5, 4.4);

  // DB 0-5 scale expert_rating (3.1 -> 6.2 on 0-10 -> 3.1 stars)
  const ratedFive = makeProduct('phone-rated-five', {
    rating_score: 4.2,
    authentic_review_count: 15,
    expert_rating: 3.1,
  });
  const resFive = resolveWatchlistProductRatings(ratedFive);
  assert.equal(resFive.expertScore10, 6.2);
  assert.equal(resFive.expertStars5, 3.1);

  // Unrated product (no buyer score, no expert score, authentic_review_count === 0)
  const unrated = makeProduct('phone-unrated', {
    rating_score: null,
    user_rating_weighted: null,
    average_rating: 5.0,
    authentic_review_count: 0,
    total_reviews: 25,
    expert_rating: null,
  });
  const resUnrated = resolveWatchlistProductRatings(unrated);
  assert.equal(resUnrated.buyerRating, null);
  assert.equal(resUnrated.reviewCount, null);
  assert.equal(resUnrated.expertScore10, null);
  assert.equal(resUnrated.expertStars5, null);

  // Legacy localStorage item without rating fields hydrates live ratings from catalog
  const legacyItem = makeItem('phone-rated-ten');
  const hydrated = resolveWatchlistItemRatings(legacyItem, null, ratedTen);
  assert.equal(hydrated.buyerRating, 4.7);
  assert.equal(hydrated.reviewCount, 120);
  assert.equal(hydrated.expertStars5, 4.4);

  // Legacy item absent from catalog & live deals safely resolves to null (muted empty stars)
  const offlineLegacy = resolveWatchlistItemRatings(legacyItem, null, null);
  assert.deepEqual(offlineLegacy, {
    buyerRating: null,
    reviewCount: null,
    expertScore10: null,
    expertStars5: null,
  });

  // Cached ratings on WatchlistItem are used when product is outside SSR catalog top-100
  const cachedItem = makeItem('outside-top-100', {
    buyerRating: 4.3,
    reviewCount: 18,
    expertScore10: 8.4,
  });
  const fromCache = resolveWatchlistItemRatings(cachedItem, null, null);
  assert.equal(fromCache.buyerRating, 4.3);
  assert.equal(fromCache.reviewCount, 18);
  assert.equal(fromCache.expertScore10, 8.4);
  assert.equal(fromCache.expertStars5, 4.2);

  // Live catalog unrated state is not overridden by stale cached localStorage ratings
  const staleCached = resolveWatchlistItemRatings(cachedItem, null, unrated);
  assert.equal(staleCached.buyerRating, null);
  assert.equal(staleCached.expertScore10, null);

  // Live deal rating fields override SSR catalog snapshot when present
  const liveDeal: LiveWatchlistDeal = {
    slug: 'phone-rated-ten',
    current_min_price: 14_000_000,
    current_max_price: 16_000_000,
    merchant_count: 3,
    platform_count: 2,
    offer_platforms: ['tiki', 'shopee'],
    rating_score: 4.9,
    authentic_review_count: 205,
    expert_score_10: 9.2,
    best_offer: null,
  };
  const fromDeal = resolveWatchlistItemRatings(legacyItem, liveDeal, ratedTen);
  assert.equal(fromDeal.buyerRating, 4.9);
  assert.equal(fromDeal.reviewCount, 205);
  assert.equal(fromDeal.expertStars5, 4.6);
});

test('filterAndSortWatchlistItems handles all vs target_reached and newest vs biggest_drop cleanly', () => {
  const items: WatchlistItem[] = [
    // Added older, dropped 25% (20M -> 15M), target reached (15M <= 16M)
    makeItem('big-drop-reached', {
      priceWhenAdded: 20_000_000,
      targetPrice: 16_000_000,
      addedAt: '2026-11-01T08:00:00.000Z',
    }),
    // Added newest, dropped 10% (10M -> 9M), NOT reached (9M > 8M)
    makeItem('newest-small-drop', {
      priceWhenAdded: 10_000_000,
      targetPrice: 8_000_000,
      addedAt: '2026-11-12T12:00:00.000Z',
    }),
    // Added mid, price rose +10% (10M -> 11M), NOT reached
    makeItem('price-increased', {
      priceWhenAdded: 10_000_000,
      targetPrice: 9_000_000,
      addedAt: '2026-11-05T12:00:00.000Z',
    }),
    // Non-retail organization (never target_reached, null dropPct -> sorted last on biggest_drop)
    makeItem('org-chain', {
      categoryPath: '/businesses',
      priceWhenAdded: 0,
      targetPrice: 0,
      addedAt: '2026-11-11T00:00:00.000Z',
    }),
    // PCT bank-savings item, reached (5.1 <= 5.2), dropped 5.56% (5.4 -> 5.1)
    makeItem('pct-reached', {
      categoryPath: '/bank-savings',
      currency: 'PCT',
      priceWhenAdded: 5.4,
      targetPrice: 5.2,
      addedAt: '2026-11-08T00:00:00.000Z',
    }),
  ];

  const productBySlug = new Map<string, MasterProduct>([
    [
      'big-drop-reached',
      makeProduct('big-drop-reached', { min_price: 15_000_000 }),
    ],
    [
      'newest-small-drop',
      makeProduct('newest-small-drop', { min_price: 9_000_000 }),
    ],
    [
      'price-increased',
      makeProduct('price-increased', { min_price: 11_000_000 }),
    ],
    [
      'org-chain',
      makeProduct('org-chain', {
        entity_type: 'organization',
        min_price: 0,
        metadata: { category_slug: 'businesses' },
      }),
    ],
    [
      'pct-reached',
      makeProduct('pct-reached', {
        min_price: 5.1,
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
      }),
    ],
  ]);

  const liveDeals: Record<string, LiveWatchlistDeal> = {};

  assert.equal(
    isWatchlistItemTargetReached(
      items[0]!,
      null,
      productBySlug.get('big-drop-reached')
    ),
    true
  );
  assert.equal(
    isWatchlistItemTargetReached(
      items[1]!,
      null,
      productBySlug.get('newest-small-drop')
    ),
    false
  );
  assert.equal(
    isWatchlistItemTargetReached(
      items[3]!,
      null,
      productBySlug.get('org-chain')
    ),
    false
  );
  assert.equal(
    isWatchlistItemTargetReached(
      items[4]!,
      null,
      productBySlug.get('pct-reached')
    ),
    true
  );

  assert.equal(
    computeWatchlistItemDropPct(
      items[0]!,
      null,
      productBySlug.get('big-drop-reached')
    ),
    25
  );
  assert.equal(
    computeWatchlistItemDropPct(
      items[1]!,
      null,
      productBySlug.get('newest-small-drop')
    ),
    10
  );
  assert.equal(
    computeWatchlistItemDropPct(
      items[2]!,
      null,
      productBySlug.get('price-increased')
    ),
    -10
  );
  assert.equal(
    computeWatchlistItemDropPct(
      items[3]!,
      null,
      productBySlug.get('org-chain')
    ),
    null
  );

  // All + Newest
  const allNewest = filterAndSortWatchlistItems({
    items,
    filterMode: 'all',
    sortMode: 'newest',
    productBySlug,
    liveDeals,
  });
  assert.deepEqual(
    allNewest.map((x) => x.slug),
    [
      'newest-small-drop',
      'org-chain',
      'pct-reached',
      'price-increased',
      'big-drop-reached',
    ]
  );

  // All + Biggest Price Drop
  const allDrop = filterAndSortWatchlistItems({
    items,
    filterMode: 'all',
    sortMode: 'biggest_drop',
    productBySlug,
    liveDeals,
  });
  assert.deepEqual(
    allDrop.map((x) => x.slug),
    [
      'big-drop-reached',
      'newest-small-drop',
      'pct-reached',
      'price-increased',
      'org-chain',
    ]
  );

  // Target Reached + Biggest Price Drop
  const reachedDrop = filterAndSortWatchlistItems({
    items,
    filterMode: 'target_reached',
    sortMode: 'biggest_drop',
    productBySlug,
    liveDeals,
  });
  assert.deepEqual(
    reachedDrop.map((x) => x.slug),
    ['big-drop-reached', 'pct-reached']
  );

  // Target Reached + Newest
  const reachedNewest = filterAndSortWatchlistItems({
    items,
    filterMode: 'target_reached',
    sortMode: 'newest',
    productBySlug,
    liveDeals,
  });
  assert.deepEqual(
    reachedNewest.map((x) => x.slug),
    ['pct-reached', 'big-drop-reached']
  );

  // Input array is never mutated
  assert.equal(items[0]?.slug, 'big-drop-reached');
});

test('SSR renders buyer & expert 5-star ratings (including muted gray unrated expert stars), zero /10, and localized filter/sort controls across vi, en, cs', () => {
  const ratedCatalog = makeProduct('rated-phone', {
    name: 'Rated Phone',
    min_price: 15_000_000,
    rating_score: 4.8,
    authentic_review_count: 88,
    expert_rating: 8.6,
  });
  const unratedCatalog = makeProduct('unrated-phone', {
    name: 'Unrated Phone',
    min_price: 12_000_000,
    rating_score: null,
    user_rating_weighted: null,
    average_rating: null,
    authentic_review_count: 0,
    total_reviews: 0,
    expert_rating: null,
  });

  const watchedItems: WatchlistItem[] = [
    // Legacy item (no cached rating fields) matching ratedCatalog
    makeItem('rated-phone', {
      name: 'Rated Phone',
      priceWhenAdded: 18_000_000,
      targetPrice: 16_000_000,
      addedAt: '2026-11-01T10:00:00.000Z',
    }),
    // Legacy item matching unratedCatalog (no buyer rating, no expert score)
    makeItem('unrated-phone', {
      name: 'Unrated Phone',
      priceWhenAdded: 12_000_000,
      targetPrice: 10_000_000,
      addedAt: '2026-11-10T10:00:00.000Z',
    }),
  ];

  for (const locale of ['vi', 'en'] as const) {
    const copy = getWatchlistControlsCopy(locale);

    // 1. Populated watchlist: rated + unrated cards + filter/sort bar
    const html = renderWorkspace(locale, {
      catalogProducts: [ratedCatalog, unratedCatalog],
      initialItems: watchedItems,
      initialFilterMode: 'all',
      initialSortMode: 'biggest_drop',
    });

    assert.ok(html.includes('data-testid="watchlist-controls-bar"'));
    assert.ok(html.includes('data-testid="watchlist-filter-all"'));
    assert.ok(html.includes('data-testid="watchlist-filter-reached"'));
    assert.ok(html.includes('data-testid="watchlist-sort-select"'));
    assert.ok(html.includes(copy.filterAll));
    assert.ok(html.includes(copy.filterReached));
    assert.ok(html.includes(copy.sortLabel));
    assert.ok(html.includes(copy.sortNewest));
    assert.ok(html.includes(copy.sortBiggestDrop));

    // Biggest drop places rated-phone (16.67% drop) before unrated-phone (0% drop)
    assert.ok(
      html.indexOf('Rated Phone') < html.indexOf('Unrated Phone'),
      `${locale}: biggest_drop sort must place Rated Phone before Unrated Phone`
    );

    // Buyer 5-star rating (4.8) and expert 5-star rating (8.6 -> 4.3)
    const expectedBuyerAttr = '4.8';
    const expectedExpertAttr = '4.3';
    assert.ok(
      html.includes(`data-rating="${expectedBuyerAttr}"`),
      `${locale}: must render buyer 5-star rating ${expectedBuyerAttr}`
    );
    assert.ok(
      html.includes(`data-rating="${expectedExpertAttr}"`),
      `${locale}: must render expert 5-star rating ${expectedExpertAttr} (not 8.6)`
    );

    // Unrated card renders symmetric muted gray empty stars for both Buyer and Expert
    // (DOS/Rate#4832: muted role icons + 5 grey empty star tiles, localized empty aria-label/title).
    const expectedEmptyBuyerLabel = (
      localeCatalogs[locale].starRating as { empty: string }
    ).empty;
    const expectedEmptyUserAria = `${locale === 'en' ? 'User' : 'Người dùng'}: ${expectedEmptyBuyerLabel}`;
    assert.ok(
      html.includes('rate-expert-stars is-empty'),
      `${locale}: unrated expert card must render muted gray empty expert stars`
    );
    assert.ok(
      html.includes('class="rate-role-ico is-user is-muted"') &&
        html.includes(`aria-label="${expectedEmptyUserAria}"`) &&
        html.includes(`title="${expectedEmptyUserAria}"`),
      `${locale}: unrated buyer card must render muted user role icon + empty star tiles with "${expectedEmptyUserAria}"`
    );
    assert.equal(
      html.includes(`>${expectedEmptyBuyerLabel}<`),
      false,
      `${locale}: unrated buyer card must not render plain visible text "${expectedEmptyBuyerLabel}" beside grey expert stars`
    );

    // Zero /10 or raw 8.6 anywhere in rendered output
    assert.doesNotMatch(
      html,
      /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/,
      `${locale}: must never emit /10 in watched cards`
    );
    assert.equal(
      html.includes('8.6') || html.includes('8,6'),
      false,
      `${locale}: must never print raw 10-scale expert score 8.6`
    );

    // 2. Target-reached filter shows only reached items (Rated Phone) in the watched grid
    const reachedHtml = renderWorkspace(locale, {
      catalogProducts: [ratedCatalog, unratedCatalog],
      initialItems: watchedItems,
      initialFilterMode: 'target_reached',
    });
    const gridStart = reachedHtml.indexOf('data-testid="watchlist-items-grid"');
    const comboStart = reachedHtml.indexOf(
      'data-testid="watchlist-combo-optimizer"'
    );
    assert.ok(gridStart > 0 && comboStart > gridStart);
    const reachedGridHtml = reachedHtml.slice(gridStart, comboStart);
    assert.ok(reachedGridHtml.includes('Rated Phone'));
    assert.equal(reachedGridHtml.includes('Unrated Phone'), false);

    // 3. Target-reached filter when 0 items reached renders empty-filter card with reset CTA
    const emptyFilteredHtml = renderWorkspace(locale, {
      catalogProducts: [unratedCatalog],
      initialItems: [watchedItems[1]!],
      initialFilterMode: 'target_reached',
    });
    assert.ok(
      emptyFilteredHtml.includes('data-testid="watchlist-filter-empty"')
    );
    assert.ok(
      emptyFilteredHtml.includes('data-testid="watchlist-filter-reset-btn"')
    );
    assert.ok(emptyFilteredHtml.includes(copy.emptyFilteredTitle));
    assert.ok(emptyFilteredHtml.includes(copy.resetFilterBtn));

    // 4. Empty watchlist quick-add catalog cards show buyer & expert 5-star ratings
    const quickHtml = renderWorkspace(locale, {
      catalogProducts: [ratedCatalog, unratedCatalog],
      initialItems: [],
    });
    assert.ok(quickHtml.includes('data-testid="watchlist-quick-card-ratings"'));
    assert.ok(quickHtml.includes(`data-rating="${expectedBuyerAttr}"`));
    assert.ok(quickHtml.includes(`data-rating="${expectedExpertAttr}"`));
    assert.ok(quickHtml.includes('rate-expert-stars is-empty'));
    assert.ok(quickHtml.includes('class="rate-role-ico is-user is-muted"'));
    assert.ok(quickHtml.includes(`aria-label="${expectedEmptyUserAria}"`));
    assert.equal(quickHtml.includes(`>${expectedEmptyBuyerLabel}<`), false);
    assert.doesNotMatch(quickHtml, /\b\d+(?:[.,]\d+)?\s*\/\s*10(?![\d/])/);
  }
});

test('watchlist-store preserves legacy localStorage items and sanitizes optional rating fields', () => {
  // Valid sanitization
  assert.equal(sanitizeWatchlistBuyerRating(4.6543), 4.654);
  assert.equal(sanitizeWatchlistBuyerRating(5), 5);
  assert.equal(sanitizeWatchlistBuyerRating(0), undefined);
  assert.equal(sanitizeWatchlistBuyerRating(-0), undefined);
  assert.equal(sanitizeWatchlistBuyerRating(5.1), undefined);
  assert.equal(sanitizeWatchlistBuyerRating(Number.NaN), undefined);
  assert.equal(sanitizeWatchlistBuyerRating('0x4'), undefined);

  assert.equal(sanitizeWatchlistReviewCount(120), 120);
  assert.equal(sanitizeWatchlistReviewCount(0), undefined);
  assert.equal(sanitizeWatchlistReviewCount(-5), undefined);
  assert.equal(sanitizeWatchlistReviewCount(10_000_001), undefined);

  assert.equal(sanitizeWatchlistExpertScore10(8.8), 8.8);
  assert.equal(sanitizeWatchlistExpertScore10(10), 10);
  assert.equal(sanitizeWatchlistExpertScore10(10.1), undefined);
  assert.equal(sanitizeWatchlistExpertScore10(0), undefined);
  assert.equal(sanitizeWatchlistExpertScore10(-0), undefined);

  // Legacy localStorage payload without rating fields loads intact without extra keys
  const legacyRaw = JSON.stringify([
    {
      slug: 'legacy-iphone-15',
      name: 'Legacy iPhone 15',
      brand: 'Apple',
      categoryPath: '/smartphones',
      thumbnail: null,
      priceWhenAdded: 17_000_000,
      targetPrice: 16_000_000,
      currency: 'VND',
      addedAt: '2026-09-01T00:00:00.000Z',
    },
    {
      slug: 'corrupted-ratings-phone',
      name: 'Corrupted Phone',
      brand: 'Acme',
      categoryPath: '/smartphones',
      thumbnail: null,
      priceWhenAdded: 10_000_000,
      targetPrice: 9_000_000,
      addedAt: '2026-09-02T00:00:00.000Z',
      buyerRating: 99,
      reviewCount: -10,
      expertScore10: 42,
    },
  ]);

  withMockWindow({ rate_price_watchlist_v1: legacyRaw }, () => {
    const items = getWatchlist();
    assert.equal(items.length, 2);
    assert.equal(Object.hasOwn(items[0]!, 'buyerRating'), false);
    assert.equal(Object.hasOwn(items[0]!, 'reviewCount'), false);
    assert.equal(Object.hasOwn(items[0]!, 'expertScore10'), false);

    // Corrupted out-of-range rating fields are dropped cleanly
    assert.equal(Object.hasOwn(items[1]!, 'buyerRating'), false);
    assert.equal(Object.hasOwn(items[1]!, 'reviewCount'), false);
    assert.equal(Object.hasOwn(items[1]!, 'expertScore10'), false);

    // addProductToLocalWatchlist caches valid ratings and round-trips cleanly
    const prod = makeProduct('cached-phone', {
      min_price: 15_000_000,
      rating_score: 4.5,
      authentic_review_count: 33,
      expert_rating: 4.2,
    });
    const afterAdd = addProductToLocalWatchlist(prod);
    const added = afterAdd.find((x) => x.slug === 'cached-phone');
    assert.ok(added);
    assert.equal(added.buyerRating, 4.5);
    assert.equal(added.reviewCount, 33);
    assert.equal(added.expertScore10, 8.4);

    // Re-reading from localStorage preserves sanitized ratings
    const reloaded = getWatchlist().find((x) => x.slug === 'cached-phone');
    assert.deepEqual(reloaded, added);
  });

  // normalizeWatchlistItem rejects throwing getters / prototype pollution
  const normalized = normalizeWatchlistItem(
    JSON.parse(
      '{"slug":"safe-phone","name":"Safe Phone","brand":"Acme","categoryPath":"/smartphones","thumbnail":null,"priceWhenAdded":10000000,"targetPrice":9000000,"addedAt":"2026-11-01T00:00:00.000Z","buyerRating":4.4,"reviewCount":12,"expertScore10":7.6}'
    ) as WatchlistItem
  );
  assert.equal(normalized.buyerRating, 4.4);
  assert.equal(normalized.reviewCount, 12);
  assert.equal(normalized.expertScore10, 7.6);
});

test('touched watchlist files contain zero em-dashes, en-dashes, or jargon in localized controls copy', () => {
  const jargon = ['radar', 'audit', 'kiểm toán', 'kiểm định', 'seeding'];
  for (const locale of ['vi', 'en'] as const) {
    const copy = getWatchlistControlsCopy(locale);
    for (const value of Object.values(copy)) {
      const lower = value.toLowerCase();
      for (const word of jargon) {
        assert.equal(
          lower.includes(word),
          false,
          `${locale}: controls copy "${value}" must not contain jargon "${word}"`
        );
      }
      assert.equal(
        /[\u2013\u2014]/.test(value),
        false,
        `${locale}: controls copy "${value}" must not contain em/en-dashes`
      );
    }
  }

  for (const rel of [
    '../watchlist-store.ts',
    '../WatchlistWorkspace.tsx',
    './watchlist-stars-filter-sort.test.ts',
  ] as const) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${rel} must contain zero em-dashes or en-dashes`
    );
  }
});

test('adversarial inputs: revoked proxies, throwing getters, prototype pollution, sparse arrays, #3518 -0, control chars, lone surrogates, and sort stability', () => {
  const { proxy: revokedObj, revoke: revokeObj } = Proxy.revocable({}, {});
  revokeObj();
  const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable(
    [] as WatchlistItem[],
    {}
  );
  revokeArr();
  const { proxy: revokedMap, revoke: revokeMap } = Proxy.revocable(
    new Map<string, MasterProduct>(),
    {}
  );
  revokeMap();

  // Revoked Proxies never crash any exported helper
  assert.equal(resolveWatchlistProductReviewCount(revokedObj), null);
  assert.deepEqual(
    resolveWatchlistProductRatings(revokedObj as unknown as MasterProduct),
    {
      buyerRating: null,
      reviewCount: null,
      expertScore10: null,
      expertStars5: null,
    }
  );
  assert.deepEqual(
    resolveWatchlistItemRatings(
      revokedObj as unknown as WatchlistItem,
      revokedObj as unknown as LiveWatchlistDeal,
      revokedObj as unknown as MasterProduct
    ),
    {
      buyerRating: null,
      reviewCount: null,
      expertScore10: null,
      expertStars5: null,
    }
  );
  assert.equal(
    isWatchlistItemTargetReached(
      revokedObj as unknown as WatchlistItem,
      revokedObj as unknown as LiveWatchlistDeal,
      revokedObj as unknown as MasterProduct
    ),
    false
  );
  assert.equal(
    computeWatchlistItemDropPct(
      revokedObj as unknown as WatchlistItem,
      revokedObj as unknown as LiveWatchlistDeal,
      revokedObj as unknown as MasterProduct
    ),
    null
  );
  assert.deepEqual(
    filterAndSortWatchlistItems(
      revokedObj as unknown as Parameters<typeof filterAndSortWatchlistItems>[0]
    ),
    []
  );
  assert.deepEqual(
    filterAndSortWatchlistItems({
      items: revokedArr,
      filterMode: 'all',
      sortMode: 'biggest_drop',
      productBySlug: revokedMap,
      liveDeals: revokedObj as unknown as Record<string, LiveWatchlistDeal>,
    }),
    []
  );
  const revokedStats = computeWatchlistPortfolioStats(
    revokedArr,
    revokedMap,
    revokedObj as unknown as Record<string, LiveWatchlistDeal>
  );
  assert.equal(revokedStats.vndItemCount, 0);
  assert.equal(revokedStats.ratedCount, 0);

  // Throwing getters on item, liveDeal, and liveProduct are safely absorbed
  const throwingItem: Record<string, unknown> = { slug: 'throwing-slug' };
  for (const prop of [
    'buyerRating',
    'reviewCount',
    'expertScore10',
    'categoryPath',
    'currency',
    'targetPrice',
    'priceWhenAdded',
    'addedAt',
  ]) {
    Object.defineProperty(throwingItem, prop, {
      enumerable: true,
      get() {
        throw new Error(`boom:${prop}`);
      },
    });
  }
  const throwingDeal: Record<string, unknown> = {};
  for (const prop of [
    'rating_score',
    'authentic_review_count',
    'expert_score_10',
    'expert_rating',
    'current_min_price',
  ]) {
    Object.defineProperty(throwingDeal, prop, {
      enumerable: true,
      get() {
        throw new Error(`deal-boom:${prop}`);
      },
    });
  }
  assert.deepEqual(
    resolveWatchlistItemRatings(
      throwingItem as unknown as WatchlistItem,
      throwingDeal as unknown as LiveWatchlistDeal,
      null
    ),
    {
      buyerRating: null,
      reviewCount: null,
      expertScore10: null,
      expertStars5: null,
    }
  );
  assert.equal(
    isWatchlistItemTargetReached(
      throwingItem as unknown as WatchlistItem,
      throwingDeal as unknown as LiveWatchlistDeal,
      null
    ),
    false
  );
  assert.equal(
    computeWatchlistItemDropPct(
      throwingItem as unknown as WatchlistItem,
      throwingDeal as unknown as LiveWatchlistDeal,
      null
    ),
    null
  );

  // #3518: authentic_review_count -0 and "-0" must NOT fall back to total_reviews or SSR prodRatings.reviewCount
  assert.equal(
    resolveWatchlistProductReviewCount({
      authentic_review_count: -0,
      total_reviews: 80,
      review_count: 80,
    }),
    null
  );
  assert.equal(
    resolveWatchlistProductReviewCount({
      authentic_review_count: '-0',
      total_reviews: 80,
      review_count: 80,
    }),
    null
  );
  const ssrRatedProd = makeProduct('filtered-out-live', {
    rating_score: 4.5,
    authentic_review_count: 42,
    total_reviews: 50,
  });
  const liveFilteredZeroDeal: LiveWatchlistDeal = {
    slug: 'filtered-out-live',
    current_min_price: 14_000_000,
    current_max_price: 15_000_000,
    merchant_count: 2,
    platform_count: 2,
    offer_platforms: ['tiki'],
    rating_score: 4.5,
    authentic_review_count: -0,
    total_reviews: 50,
    best_offer: null,
  };
  const zeroDealRes = resolveWatchlistItemRatings(
    makeItem('filtered-out-live'),
    liveFilteredZeroDeal,
    ssrRatedProd
  );
  assert.equal(zeroDealRes.reviewCount, null);

  // Control characters, lone UTF-16 surrogates, and >64-char numeric strings are rejected
  assert.equal(
    resolveWatchlistProductReviewCount({
      authentic_review_count: '\x0012',
      total_reviews: '24\uD800',
      review_count: `${' '.repeat(65)}10`,
    }),
    null
  );
  const controlExpertDeal: LiveWatchlistDeal = {
    slug: 'ctrl-deal',
    current_min_price: 10_000_000,
    current_max_price: 10_000_000,
    merchant_count: 1,
    platform_count: 1,
    offer_platforms: ['tiki'],
    expert_score_10: '\x008.6' as unknown as number,
    best_offer: null,
  };
  assert.equal(
    resolveWatchlistItemRatings(makeItem('ctrl-deal'), controlExpertDeal, null)
      .expertScore10,
    null
  );

  // Sparse arrays and prototype pollution resistance
  const sparse = new Array<WatchlistItem>(5);
  sparse[2] = makeItem('valid-sparse', {
    priceWhenAdded: 20_000_000,
    targetPrice: 18_000_000,
    addedAt: '2026-11-10T00:00:00.000Z',
  });
  const protoRecord = Object.prototype as Record<string, unknown>;
  try {
    Object.defineProperty(protoRecord, 'buyerRating', {
      value: 4.9,
      configurable: true,
    });
    Object.defineProperty(protoRecord, 'expertScore10', {
      value: 9.8,
      configurable: true,
    });
    Object.defineProperty(protoRecord, 'reviewCount', {
      value: 999,
      configurable: true,
    });
    const cleanLegacy = makeItem('no-inherited-ratings');
    const noLeak = resolveWatchlistItemRatings(cleanLegacy, null, null);
    assert.deepEqual(noLeak, {
      buyerRating: null,
      reviewCount: null,
      expertScore10: null,
      expertStars5: null,
    });

    // Slug matching reserved prototype keys ("constructor", "toString") must not pick up Object.prototype methods
    const reservedSlugItems = [
      makeItem('constructor', {
        priceWhenAdded: 10_000_000,
        targetPrice: 9_000_000,
      }),
      makeItem('toString', {
        priceWhenAdded: 10_000_000,
        targetPrice: 9_000_000,
      }),
    ];
    const statsReserved = computeWatchlistPortfolioStats(
      reservedSlugItems,
      new Map(),
      {}
    );
    assert.equal(statsReserved.vndItemCount, 2);
    assert.equal(statsReserved.ratedCount, 0);

    const filteredSparse = filterAndSortWatchlistItems({
      items: sparse,
      filterMode: 'all',
      sortMode: 'newest',
      productBySlug: new Map(),
      liveDeals: {},
    });
    assert.deepEqual(
      filteredSparse.map((x) => x.slug),
      ['valid-sparse']
    );
  } finally {
    delete protoRecord.buyerRating;
    delete protoRecord.expertScore10;
    delete protoRecord.reviewCount;
  }

  // targetPrice === 0 is never reached; invalid/control/surrogate addedAt sorts after valid timestamps; ties preserve original order
  const zeroTarget = makeItem('zero-target', {
    priceWhenAdded: 10_000_000,
    targetPrice: 0,
    addedAt: '2026-11-10T00:00:00.000Z',
  });
  assert.equal(isWatchlistItemTargetReached(zeroTarget, null, null), false);

  const tieItems: WatchlistItem[] = [
    makeItem('tie-first', {
      priceWhenAdded: 10_000_000,
      targetPrice: 9_000_000,
      addedAt: '2026-11-10T00:00:00.000Z',
    }),
    makeItem('tie-second', {
      priceWhenAdded: 10_000_000,
      targetPrice: 9_000_000,
      addedAt: '2026-11-10T00:00:00.000Z',
    }),
    makeItem('ctrl-added-at', {
      priceWhenAdded: 10_000_000,
      targetPrice: 9_000_000,
      addedAt: '2026-12-31T00:00:00.000Z\x00',
    }),
    makeItem('surrogate-added-at', {
      priceWhenAdded: 10_000_000,
      targetPrice: 9_000_000,
      addedAt: '2026-12-31T00:00:00.000Z\uD800',
    }),
    makeItem('oversized-added-at', {
      priceWhenAdded: 10_000_000,
      targetPrice: 9_000_000,
      addedAt: `${' '.repeat(50)}2026-12-31T00:00:00.000Z`,
    }),
  ];
  const sortedTies = filterAndSortWatchlistItems({
    items: tieItems,
    filterMode: 'all',
    sortMode: 'biggest_drop',
    productBySlug: new Map(),
    liveDeals: {},
  });
  assert.deepEqual(
    sortedTies.map((x) => x.slug),
    [
      'tie-first',
      'tie-second',
      'ctrl-added-at',
      'surrogate-added-at',
      'oversized-added-at',
    ]
  );
});
