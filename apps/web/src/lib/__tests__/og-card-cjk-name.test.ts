/**
 * DOS/Rate#3002: the card font has no CJK glyphs, so a CJK-only place name used to leave the
 * title area blank. The card now shows the localized category label instead, and does not
 * repeat it as the eyebrow. Names with drawable characters are unchanged.
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildOgTruthCardElement,
  resolveOgCardName,
  resolveVersusSideNames,
  type ComboTruthCardData,
  type DealsTruthCardData,
  type ProductTruthCardData,
  type VersusTruthCardData,
} from '../og-truth-card';

const CJK = 'イースティン・グランド・ホテル・サイゴン';

// Name fallback.
assert.equal(
  resolveOgCardName('Lạc Coffee', '/cafes', 'place', 'en', 72),
  'Lạc Coffee'
);
assert.equal(resolveOgCardName(CJK, '/hotels', 'place', 'en', 72), 'Hotel');
assert.equal(resolveOgCardName(CJK, '/hotels', 'place', 'vi', 72), 'Khách sạn');
assert.equal(resolveOgCardName('酒店', '/hotels', 'place', 'cs', 72), 'Hotel');
// A mixed name keeps its drawable part.
assert.match(
  resolveOgCardName(`Eastin ${CJK}`, '/hotels', 'place', 'en', 72),
  /^Eastin/
);
// Leftover digits or punctuation is not a name; a real brand beats the category word.
assert.equal(
  resolveOgCardName('ホテル 123', '/hotels', 'place', 'en', 72),
  'Hotel'
);
assert.equal(
  resolveOgCardName(CJK, '/hotels', 'place', 'en', 72, { brand: 'Eastin' }),
  'Eastin'
);
assert.equal(
  resolveOgCardName(CJK, '/hotels', 'place', 'en', 72, {
    brand: 'Independent',
  }),
  'Hotel'
);
// #3060: the name is never empty. A retail device falls back to its slug words, then its
// category words, then Rate.vn; a hash-only place slug gives no words.
assert.equal(
  resolveOgCardName(CJK, '/smartphones', null, 'en', 72, {
    slug: 'samsung-galaxy-a07s',
  }),
  'Samsung Galaxy A07s'
);
assert.equal(
  resolveOgCardName(CJK, '/smartphones', null, 'en', 72),
  'Smartphones'
);
assert.equal(resolveOgCardName(CJK, null, null, 'en', 72), 'Rate.vn');
assert.equal(
  resolveOgCardName(CJK, '/hotels', 'place', 'en', 72, {
    slug: 'place-vn-340d434662cd',
  }),
  'Hotel'
);
// A place with a location is told apart from its category siblings.
assert.equal(
  resolveOgCardName(CJK, '/hotels', 'place', 'en', 72, {
    location: 'District 1, Ho Chi Minh City',
  }),
  'Hotel, District 1, Ho Chi Minh City'
);
// The services category has its own label in every locale, not an English slug word.
assert.equal(
  resolveOgCardName(CJK, '/services', 'service', 'vi', 60),
  'Dịch vụ'
);
assert.equal(
  resolveOgCardName(CJK, '/services', 'service', 'en', 60),
  'Services'
);
assert.equal(
  resolveOgCardName(CJK, '/services', 'service', 'cs', 60),
  'Služby'
);
// Slug and category fallbacks in vi and cs, location fallback in cs.
for (const locale of ['vi', 'cs'] as const) {
  assert.equal(
    resolveOgCardName(CJK, '/smartphones', null, locale, 72, {
      slug: 'iphone-16-pro',
    }),
    'Iphone 16 Pro'
  );
  assert.equal(resolveOgCardName(CJK, null, null, locale, 72), 'Rate.vn');
  assert.ok(
    resolveOgCardName(CJK, '/hotels', 'place', locale, 72, {
      location: 'Quận 1, TP.HCM',
    }).endsWith('Quận 1, TP.HCM')
  );
}
// Only the leading place-vn marker is dropped; a real word `place` stays.
assert.equal(
  resolveOgCardName(CJK, null, null, 'en', 72, { slug: 'market-place-cafe' }),
  'Market Place Cafe'
);
// Every category the site lists resolves to a non-empty name for a CJK-only name.
for (const cat of [
  'hotels',
  'cafes',
  'banks',
  'credit-cards',
  'vps-hosting',
  'chains',
  'smartphones',
  'laptops',
  'deals',
]) {
  for (const locale of ['vi', 'en', 'cs'] as const) {
    assert.ok(
      resolveOgCardName(CJK, `/${cat}`, null, locale, 60),
      `${cat}/${locale}`
    );
  }
}

const place = (name: string): ProductTruthCardData =>
  ({
    type: 'product',
    slug: 'place-vn-340d434662cd',
    categoryPath: '/hotels',
    entityType: 'place',
    name,
    brand: 'Independent',
    minPriceVnd: 0,
    maxPriceVnd: 0,
    sellerCount: 0,
    userScore5: 0,
    expertScore10: 8.2,
    authenticReviews: 0,
    filteredReviews: 0,
    radarKind: 'none',
    savingsPct: 0,
    fakeMarkupPct: 0,
    hasFakeSaleTrap: false,
  }) as unknown as ProductTruthCardData;

for (const locale of ['vi', 'en', 'cs'] as const) {
  for (const format of ['og', 'social'] as const) {
    const html = renderToStaticMarkup(
      buildOgTruthCardElement(place(CJK), format, locale)
    );
    const label = resolveOgCardName(CJK, '/hotels', 'place', locale, 72);
    assert.ok(label, `${locale} fallback label`);
    // The label is drawn once as the name, not again as the eyebrow.
    const hits = html.split(`>${label}<`).length - 1;
    assert.equal(
      hits,
      1,
      `${locale}/${format}: "${label}" drawn ${hits} times`
    );
  }
}

// Versus: a CJK-named side shows the label as its name.
const versus: VersusTruthCardData = {
  type: 'versus',
  versusSlug: 'a-vs-b',
  itemA: {
    slug: 'a',
    categoryPath: '/hotels',
    entityType: 'place',
    name: CJK,
    brand: 'Independent',
    score5: 4,
    minPriceVnd: 0,
    sellerCount: 0,
    criterionWins: 2,
  },
  itemB: {
    slug: 'b',
    categoryPath: '/hotels',
    entityType: 'place',
    name: 'Grand Hotel',
    brand: 'Independent',
    score5: 3,
    minPriceVnd: 0,
    sellerCount: 0,
    criterionWins: 1,
  },
  winnerSide: 'A',
  scoreDelta: null,
};
const vhtml = renderToStaticMarkup(buildOgTruthCardElement(versus, 'og', 'en'));
assert.match(vhtml, /Overall leader: Hotel/);
assert.match(vhtml, />Hotel</);
// Side A's eyebrow does not repeat its fallback name (side B keeps its own HOTEL eyebrow).
assert.equal(vhtml.split('>HOTEL<').length - 1, 1);

// Two CJK-named places of one category with no location read "Hotel A" / "Hotel B"; with
// locations they keep their own text, and the leader badge never says only "Hotel".
const twin = (locA?: string, locB?: string): VersusTruthCardData => ({
  ...versus,
  itemA: { ...versus.itemA, brand: 'Independent', locationLabel: locA },
  itemB: {
    ...versus.itemB,
    name: CJK,
    brand: 'Independent',
    locationLabel: locB,
  },
});
const names = resolveVersusSideNames(twin(), 'en', false);
assert.deepEqual(names, { a: 'Hotel A', b: 'Hotel B' });
assert.deepEqual(
  resolveVersusSideNames(
    twin('District 1, Ho Chi Minh City', 'Ba Dinh, Hanoi'),
    'en',
    false
  ),
  { a: 'Hotel, District 1, Ho Chi Minh City', b: 'Hotel, Ba Dinh, Hanoi' }
);
const twinHtml = renderToStaticMarkup(
  buildOgTruthCardElement(twin(), 'og', 'en')
);
assert.match(twinHtml, />Hotel A</);
assert.match(twinHtml, />Hotel B</);
assert.match(twinHtml, /Overall leader: Hotel A/);

// Deals and combo cards keep an item whose name cannot be drawn.
const deals: DealsTruthCardData = {
  type: 'deals',
  genuineDealCount: 1,
  fakeSaleTrapCount: 0,
  totalOffersAnalyzed: 3,
  totalClustersAnalyzed: 1,
  topDeals: [
    {
      name: CJK,
      categorySlug: 'smartphones',
      categoryPath: '/smartphones',
      minPriceVnd: 5_000_000,
      savingsPct: 12,
      offerCount: 3,
    },
  ],
} as unknown as DealsTruthCardData;
const dealsHtml = renderToStaticMarkup(
  buildOgTruthCardElement(deals, 'og', 'en')
);
assert.match(dealsHtml, />Smartphones</);
const combo = {
  type: 'combo',
  items: [
    { slug: 'samsung-galaxy-a07s', name: CJK },
    { slug: 'apple-iphone-16', name: 'iPhone 16' },
  ],
  query: { officialOnly: false, minTrust: 0, maxStores: 3, shippingVnd: 0 },
  singleStoreBest: null,
  multiStoreOptimal: null,
  savingsVsSingleStoreVnd: 0,
  savingsVsSingleStorePct: 0,
  snapshotTimestampIso: '2026-12-06T00:00:00.000Z',
} as unknown as ComboTruthCardData;
const comboHtml = renderToStaticMarkup(
  buildOgTruthCardElement(combo, 'og', 'en')
);
assert.match(comboHtml, /Samsung Galaxy A07s \+ iPhone 16/);

console.log('✅ og card cjk name suite passed');
