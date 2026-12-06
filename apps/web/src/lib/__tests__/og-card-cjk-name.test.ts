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
  resolveOgCardName(CJK, '/hotels', 'place', 'en', 72, 'Eastin'),
  'Eastin'
);
assert.equal(
  resolveOgCardName(CJK, '/hotels', 'place', 'en', 72, 'Independent'),
  'Hotel'
);
// A device with no drawable name stays empty (no category word to borrow).
assert.equal(resolveOgCardName(CJK, '/smartphones', null, 'en', 72), '');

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

console.log('✅ og card cjk name suite passed');
