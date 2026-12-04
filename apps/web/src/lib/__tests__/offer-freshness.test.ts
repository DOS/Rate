import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  OFFER_FRESHNESS_REPORT_DAYS,
  OFFER_STALE_AFTER_DAYS,
  OFFER_STALE_AFTER_DAYS_BY_PLATFORM,
  isObservationStale,
  observationAgeDays,
  offerStaleAfterDays,
} from '@repo/shared-data/rules';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { pickClientMessages } from '../client-messages';
import {
  freshItemFromStats,
  freshItemGroupStats,
  itemFromStats,
} from '../item-page';
import {
  freshMarketStats,
  isOfferCurrent,
  isOfferStale,
  productMarketStats,
  type ProductMarketStats,
} from '../product-market-stats';

const here = dirname(fileURLToPath(import.meta.url));
const DASHES = new RegExp(
  `[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`
);
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-04T00:00:00Z');
const daysAgo = (n: number) => new Date(NOW - n * DAY).toISOString();

const mkOffer = (
  id: string,
  merchantId: string,
  price: number,
  observedDaysAgo: number | null,
  availability:
    'in_stock' | 'out_of_stock' | 'discontinued' | null = 'in_stock',
  platform = 'shopee'
) => ({
  id,
  platform,
  title: `Listing ${id}`,
  price_current: price,
  price_original: null,
  stock: availability === 'in_stock' ? 5 : 0,
  rating_star: 4.9,
  rating_count: 10,
  url: `https://example.test/${id}`,
  availability,
  observed_at: observedDaysAgo === null ? null : daysAgo(observedDaysAgo),
  merchant: {
    id: merchantId,
    name: `Shop ${merchantId}`,
    platform,
    is_official: true,
    rating_star: 4.9,
    follower_count: 100,
    location: 'VN',
    risk_score: 5,
    dosafe_risk_score: 5,
    review_risk_score: 5,
    review_risk_breakdown: null,
  },
});

async function main() {
  console.warn('🧪 Offer freshness suite (DOS/Rate#2531)');

  // 1. The shared policy: 14 days by default, an empty override map, the
  //    report buckets the PO asked for.
  assert.equal(OFFER_STALE_AFTER_DAYS, 14);
  assert.deepEqual(OFFER_STALE_AFTER_DAYS_BY_PLATFORM, {});
  assert.deepEqual([...OFFER_FRESHNESS_REPORT_DAYS], [3, 7, 14]);
  assert.equal(offerStaleAfterDays('tiki'), 14);
  assert.equal(offerStaleAfterDays(null), 14);
  assert.equal(
    offerStaleAfterDays(' Tiki ', { tiki: 21 }),
    21,
    'case and space'
  );
  assert.equal(offerStaleAfterDays('tiki', { tiki: 0 }), 14, 'a bad override');
  assert.equal(
    isObservationStale(daysAgo(14), 'shopee', NOW),
    false,
    'exactly 14 days'
  );
  assert.equal(isObservationStale(daysAgo(15), 'shopee', NOW), true);
  assert.equal(
    isObservationStale(daysAgo(15), 'tiki', NOW, { tiki: 21 }),
    false
  );
  assert.equal(
    isObservationStale(daysAgo(22), 'tiki', NOW, { tiki: 21 }),
    true
  );
  assert.equal(isObservationStale(null, 'shopee', NOW), false, 'never crawled');
  assert.equal(isObservationStale('not a date', 'shopee', NOW), false);
  assert.equal(isObservationStale(undefined, 'shopee', NOW), false);
  assert.equal(observationAgeDays(daysAgo(20), NOW), 20);
  assert.equal(observationAgeDays(null, NOW), null);

  // 2. Offers: a 20-day-old in-stock offer is stale; a 2-day-old one is not; a
  //    sold-out one is unavailable, not stale; no observation time is not stale.
  assert.equal(isOfferStale(mkOffer('a', 'm1', 100, 20), NOW), true);
  assert.equal(isOfferStale(mkOffer('b', 'm2', 100, 2), NOW), false);
  assert.equal(
    isOfferStale(mkOffer('c', 'm3', 100, 20, 'out_of_stock'), NOW),
    false
  );
  assert.equal(isOfferStale(mkOffer('d', 'm4', 100, null), NOW), false);
  assert.equal(isOfferCurrent(mkOffer('a', 'm1', 100, 20), NOW), false);
  assert.equal(isOfferCurrent(mkOffer('b', 'm2', 100, 2), NOW), true);
  assert.equal(
    isOfferCurrent(mkOffer('c', 'm3', 100, 2, 'discontinued'), NOW),
    false
  );
  assert.equal(
    isOfferCurrent({ availability: null }, NOW),
    true,
    'unknown counts'
  );

  // 3. Stats: untouched while every in-stock offer is fresh; recomputed without
  //    the stale ones otherwise.
  const stored: ProductMarketStats = {
    minPrice: 1_000_000,
    maxPrice: 1_400_000,
    sellerCount: 3,
  };
  const fresh = [
    mkOffer('f1', 'm1', 1_100_000, 1),
    mkOffer('f2', 'm2', 1_200_000, 3),
    mkOffer('f3', 'm3', 1_400_000, 0),
  ];
  assert.equal(
    freshMarketStats(stored, fresh, NOW),
    stored,
    'all fresh: same object'
  );
  const withStale = [mkOffer('s1', 'm4', 1_000_000, 20), ...fresh];
  assert.deepEqual(freshMarketStats(stored, withStale, NOW), {
    minPrice: 1_100_000,
    maxPrice: 1_400_000,
    sellerCount: 3,
  });
  assert.deepEqual(
    freshMarketStats(stored, [mkOffer('s1', 'm4', 1_000_000, 20)], NOW),
    { minPrice: 0, maxPrice: 0, sellerCount: 0 },
    'only stale offers: no current price'
  );
  assert.equal(
    freshMarketStats(
      stored,
      [mkOffer('x', 'm1', 1_000_000, 20, 'out_of_stock'), ...fresh],
      NOW
    ),
    stored,
    'a sold-out offer is not a stale one: the stored stats stand'
  );

  // 4. getMasterProductPriceHistory: a stale offer is out of currentMinPrice and
  //    earns no genuine_deal; the 2-day-old ones are unchanged.
  const supaUrlEnvKey = ['NEXT_PUBLIC_SUPABASE', 'URL'].join('_');
  const supaAnonEnvKey = ['NEXT_PUBLIC_SUPABASE', 'ANON', 'KEY'].join('_');
  process.env[supaUrlEnvKey] =
    process.env[supaUrlEnvKey] || 'https://stub.supabase.test';
  process.env[supaAnonEnvKey] =
    process.env[supaAnonEnvKey] || 'stub-public-token';
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = new Proxy(
        {},
        {
          get: (_target, prop) =>
            typeof prop === 'string' && prop !== '__esModule'
              ? prop
              : undefined,
        }
      );
    };
  }
  const { getMasterProductPriceHistory } = await import('../rate-api');
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const real = Date.now;
    Date.now = () => NOW;
    try {
      const history = await getMasterProductPriceHistory(
        'master-2531',
        [
          mkOffer('stale-cheap', 'm9', 2_600_000, 20),
          mkOffer('in-2d-a', 'm1', 3_000_000, 2),
          mkOffer('in-2d-b', 'm2', 3_100_000, 2),
          mkOffer('in-2d-c', 'm3', 3_200_000, 2),
        ] as never,
        { allTime: false, skipPoints: true }
      );
      assert.equal(
        history.currentMinPrice,
        3_000_000,
        'the 20-day-old 2.6M offer is not the current min'
      );
      const noStale = await getMasterProductPriceHistory(
        'master-2531',
        [
          mkOffer('in-2d-a', 'm1', 3_000_000, 2),
          mkOffer('in-2d-b', 'm2', 3_100_000, 2),
        ] as never,
        { allTime: false, skipPoints: true }
      );
      assert.equal(
        noStale.currentMinPrice,
        3_000_000,
        'fresh offers unchanged'
      );
    } finally {
      Date.now = real;
    }
  } finally {
    globalThis.fetch = origFetch;
  }

  // 5. The offer table: the 20-day-old offer carries the stale badge and its
  //    observation date in vi, en and cs; the 2-day-old one carries neither.
  const { default: ProductOffersExplorer } =
    await import('../../components/leaderboard/ProductOffersExplorer');
  const Provider = NextIntlClientProvider as React.ComponentType<{
    locale: string;
    messages: Record<string, unknown>;
    timeZone: string;
    children?: React.ReactNode;
  }>;
  const realNow = Date.now;
  Date.now = () => NOW;
  try {
    for (const [locale, full, badge, date] of [
      ['vi', viMessages, 'Giá có thể đã cũ', '14/11/2026'],
      ['en', enMessages, 'Price may be out of date', 'Nov 14, 2026'],
      ['cs', csMessages, 'Cena může být zastaralá', '14. 11. 2026'],
    ] as const) {
      const messages = pickClientMessages(
        full as unknown as Record<string, unknown>,
        'productDetail'
      );
      const render = (offers: unknown[]) =>
        renderToStaticMarkup(
          React.createElement(
            Provider,
            { locale, messages, timeZone: 'Asia/Ho_Chi_Minh' },
            React.createElement(ProductOffersExplorer, {
              productName: 'Galaxy Test',
              productSlug: 'galaxy-test',
              offers: offers as never,
              byOffer: {},
            })
          )
        );
      const html = render([
        mkOffer('o-stale', 'm1', 3_000_000, 20),
        mkOffer('o-fresh', 'm2', 3_100_000, 2),
      ]);
      assert.equal(
        (html.match(/data-testid="offer-stale"/g) ?? []).length,
        1,
        `${locale}: exactly one stale badge`
      );
      assert.ok(html.includes(badge), `${locale}: label "${badge}"`);
      assert.ok(
        html.includes('data-testid="offer-observed-on"') && html.includes(date),
        `${locale}: observation date ${date}`
      );
      const freshOnly = render([mkOffer('o-fresh', 'm2', 3_100_000, 2)]);
      assert.equal(
        freshOnly.includes('data-testid="offer-stale"'),
        false,
        `${locale}: a 2-day-old offer is unchanged`
      );
      assert.equal(freshOnly.includes(badge), false);
    }
  } finally {
    Date.now = realNow;
  }

  // 6. An Item page: the hero, the JSON-LD and the metadata take the same fresh
  //    "from" stats as the price strip of each size (DOS/Rate#2531).
  const size = (
    id: string,
    stored: ProductMarketStats,
    offers: ReturnType<typeof mkOffer>[]
  ) => ({
    product: {
      id,
      min_price: stored.minPrice,
      max_price: stored.maxPrice,
      merchant_count: stored.sellerCount,
    },
    offers,
  });
  const sizes = [
    // 128GB: the stored 900k belongs to an offer last crawled 20 days ago.
    size('s128', { minPrice: 900_000, maxPrice: 1_300_000, sellerCount: 3 }, [
      mkOffer('a1', 'm1', 900_000, 20),
      mkOffer('a2', 'm2', 1_200_000, 1),
      mkOffer('a3', 'm3', 1_300_000, 2),
    ]),
    size('s256', { minPrice: 1_500_000, maxPrice: 1_800_000, sellerCount: 2 }, [
      mkOffer('b1', 'm1', 1_500_000, 1),
      mkOffer('b2', 'm2', 1_800_000, 3),
    ]),
  ];
  const stripStats = sizes.map((v) =>
    freshMarketStats(productMarketStats(v.product as never), v.offers, NOW)
  );
  const hero = freshItemFromStats(sizes as never, NOW);
  assert.deepEqual(
    hero,
    itemFromStats(
      stripStats.map((s2) => ({
        min_price: s2.minPrice,
        max_price: s2.maxPrice,
        merchant_count: s2.sellerCount,
      }))
    ),
    'hero equals the Item stats built from the price strips'
  );
  assert.equal(hero.minPrice, 1_200_000, 'the stale 900k is not the hero from');
  assert.equal(hero.maxPrice, 1_800_000);
  assert.equal(
    itemFromStats(sizes.map((v) => v.product)).minPrice,
    900_000,
    'the stored stats alone would still show the stale price'
  );
  const noStale = sizes.map((v) => ({
    ...v,
    offers: v.offers.filter((o) => o.id !== 'a1'),
  }));
  assert.deepEqual(
    freshItemFromStats(noStale as never, NOW),
    itemFromStats(sizes.map((v) => v.product)),
    'with no stale offer the Item stats are the stored ones'
  );

  const pageSource = readFileSync(
    join(here, '../../app/[locale]/smartphones/[slug]/page.tsx'),
    'utf8'
  );
  assert.match(
    pageSource,
    /const heroStats = isItemGroup\s*\?\s*freshItemFromStats\(itemVariants\)\s*:\s*marketStats;/,
    'the hero uses the fresh Item stats'
  );
  assert.match(
    pageSource,
    /lowPrice: heroStats\.minPrice,/,
    'JSON-LD low price'
  );
  assert.match(
    pageSource,
    /offerCount: Math\.max\(1, heroStats\.sellerCount\)/,
    'JSON-LD offer count'
  );
  assert.match(
    pageSource,
    /freshItemFromStats\(itemPage\.variants\)/,
    'the metadata quotes the fresh Item stats'
  );
  assert.equal(
    /[^h]itemFromStats\(/.test(pageSource),
    false,
    'the page never builds Item stats from stored columns alone'
  );

  // 6b. Single-product metadata and the Item-group OG card quote the same fresh
  //     "from" as the page (DOS/Rate#2599).
  const variantRows = [
    {
      slug: 's128',
      min_price: 900_000,
      max_price: 1_300_000,
      merchant_count: 3,
    },
    {
      slug: 's256',
      min_price: 1_500_000,
      max_price: 1_800_000,
      merchant_count: 2,
    },
    {
      slug: 's512',
      min_price: 2_000_000,
      max_price: 2_100_000,
      merchant_count: 1,
    },
  ];
  const bySlug = new Map(
    sizes.map((v, i) => [variantRows[i]?.slug ?? '', v] as const)
  );
  const ogStats = await freshItemGroupStats(
    variantRows,
    async (v) => bySlug.get((v as { slug: string }).slug) ?? null,
    NOW
  );
  // 512 has no product: its stored 2.0M joins, it is not the minimum anyway.
  assert.equal(ogStats.minPrice, 1_200_000, 'OG card: the stale 900k is out');
  assert.equal(
    ogStats.maxPrice,
    2_100_000,
    'OG card: an unread size keeps its stored max'
  );
  assert.deepEqual(
    await freshItemGroupStats(
      variantRows.slice(0, 2),
      async (v) => bySlug.get((v as { slug: string }).slug) ?? null,
      NOW
    ),
    hero,
    'OG card equals the page hero for the same sizes'
  );
  // A failing read keeps that size's stored stats rather than dropping the card.
  const failing = await freshItemGroupStats(
    variantRows.slice(0, 2),
    async (v) => {
      if ((v as { slug: string }).slug === 's128')
        throw new Error('read failed');
      return bySlug.get('s256') ?? null;
    },
    NOW
  );
  assert.equal(
    failing.minPrice,
    900_000,
    'a failed read keeps the stored stats'
  );

  const metaSource = pageSource.slice(
    pageSource.indexOf('export async function generateCategoryProductMetadata'),
    pageSource.indexOf('export async function generateMetadata')
  );
  assert.match(
    metaSource,
    /freshMarketStats\(\s*productMarketStats\(product\),\s*await getCachedMasterProductOffers\(product\.id\)/,
    'single-product metadata derives its stats from the cached fresh offers'
  );
  const ogSource = readFileSync(
    join(here, '../../app/api/v1/rate/og/route.ts'),
    'utf8'
  );
  assert.equal(
    (
      ogSource.match(
        /freshItemGroupStats\(\s*variants,\s*readItemSize\s*\)/g
      ) ?? []
    ).length,
    2,
    'both Item-group paths of the OG card use the fresh stats'
  );
  assert.equal(
    /[^h]itemFromStats\(/.test(ogSource),
    false,
    'the OG card never builds Item stats from stored columns alone'
  );

  // 7. No em or en dashes in the new copy and files.
  for (const [label, src] of [
    [
      'offer-freshness.ts',
      readFileSync(
        join(
          here,
          '../../../../../packages/shared-data/src/rules/offer-freshness.ts'
        ),
        'utf8'
      ),
    ],
  ] as const) {
    assert.equal(DASHES.test(src), false, `${label}: no em or en dashes`);
  }
  for (const loc of [viMessages, enMessages, csMessages]) {
    const d = (loc as unknown as { productDetail: Record<string, string> })
      .productDetail;
    for (const k of [
      'offersStaleBadge',
      'offersStaleTitle',
      'offersStaleObservedOn',
    ]) {
      assert.ok(d[k] && !DASHES.test(d[k]!), `${k} set, no dashes`);
    }
  }

  console.warn('✅ Offer freshness suite passed (DOS/Rate#2531)');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
