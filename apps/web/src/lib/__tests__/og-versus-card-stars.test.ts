/**
 * DOS/Rate#3004: the versus OG card shows each score as its stars (`★ 4.9`, the star drawn as inline SVG because the card font has no ★ glyph), never a bare number
 * (AGENTS.md 0.8), and names no "leader" when neither side wins a criterion.
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildOgTruthCardElement,
  formatOgVersusScore,
  versusHasLeader,
  type VersusTruthCardData,
} from '../og-truth-card';

const STAR_PATH = '<path d="M3.612 15.443';
const STAR_THEN_4_9 = new RegExp(
  `${STAR_PATH}[^>]*></path></svg><div[^>]*>4[.,]9<`
);
const STAR_THEN_4_8 = new RegExp(
  `${STAR_PATH}[^>]*></path></svg><div[^>]*>4[.,]8<`
);

const side = (name: string, score5: number, criterionWins: number) => ({
  slug: name.toLowerCase().replace(/\s+/g, '-'),
  categoryPath: '/smartphones',
  name,
  brand: 'Acme',
  score5,
  minPriceVnd: 10_000_000,
  sellerCount: 5,
  criterionWins,
});

const card = (
  winsA: number,
  winsB: number,
  winnerSide: 'A' | 'B' | 'tie' = 'A'
): VersusTruthCardData => ({
  type: 'versus',
  versusSlug: 'a-vs-b',
  itemA: side('Phone A', 4.9, winsA),
  itemB: side('Phone B', 4.8, winsB),
  winnerSide,
  scoreDelta: null,
});

const html = (
  c: VersusTruthCardData,
  locale: 'vi' | 'en' | 'cs',
  f: 'og' | 'social' = 'og'
) => renderToStaticMarkup(buildOgTruthCardElement(c, f, locale));

// The number beside the star takes the locale's decimal sign.
assert.equal(formatOgVersusScore(4.9, 'en'), '4.9');
assert.equal(formatOgVersusScore(4.9, 'vi'), '4,9');
assert.equal(formatOgVersusScore(0, 'en'), '');

// Leader rule.
assert.equal(versusHasLeader(card(0, 0)), false);
assert.equal(versusHasLeader(card(2, 1)), true);
assert.equal(versusHasLeader(card(2, 1, 'tie')), false);

for (const locale of ['vi', 'en', 'cs'] as const) {
  for (const format of ['og', 'social'] as const) {
    const withWins = html(card(3, 1), locale, format);
    // Each score is a drawn star right before its number (`★ 4.9`), never a bare number.
    assert.match(withWins, STAR_THEN_4_9, `${locale}/${format} star score A`);
    assert.match(withWins, STAR_THEN_4_8, `${locale}/${format} star score B`);
    assert.doesNotMatch(
      withWins,
      /\/ 5 (stars|sao|hvězd)/,
      `${locale}/${format} old wording`
    );
    // A leader with wins keeps its badge and tag.
    assert.match(withWins, /Overall leader|Dẫn điểm tổng|Celkový vítěz/);
    assert.match(withWins, /LEADER|DẪN ĐẦU|VÍTĚZ/);

    const noWins = html(card(0, 0), locale, format);
    assert.doesNotMatch(
      noWins,
      /Overall leader|Dẫn điểm tổng|Celkový vítěz/,
      `${locale}/${format} leader badge`
    );
    assert.doesNotMatch(
      noWins,
      /LEADER|DẪN ĐẦU|VÍTĚZ/,
      `${locale}/${format} leader tag`
    );
    assert.doesNotMatch(
      noWins,
      /criterion win|tiêu chí|kritéri/,
      `${locale}/${format} wins line`
    );
    assert.match(noWins, STAR_THEN_4_9);
  }
}

// An organization side with only an expert score shows Expert + drawn star + score, never worded "/ 5 stars" (#3013).
const EXPERT_LABEL_STAR_4_2 = new RegExp(
  `<div[^>]*>(Chuyên gia|Expert|Experti)</div><svg[^>]*>${STAR_PATH}[^>]*></path></svg><div[^>]*>4[.,]2<`
);
for (const locale of ['vi', 'en', 'cs'] as const) {
  const org = card(2, 1);
  const orgCard: VersusTruthCardData = {
    ...org,
    itemA: {
      ...org.itemA,
      entityType: 'organization',
      categoryPath: '/banks',
      expertScore10: 8.4,
    },
  };
  const orgHtml = html(orgCard, locale);
  assert.match(
    orgHtml,
    EXPERT_LABEL_STAR_4_2,
    `${locale} org expert score renders Expert label + star icon beside number`
  );
  assert.doesNotMatch(
    orgHtml,
    /\/ 5 (stars|sao|hvězd)/,
    `${locale} org expert score must not use worded "/ 5 stars"`
  );
}

// A tie with wins keeps the dead-heat badge and the wins lines, with no leader tag.
for (const locale of ['vi', 'en', 'cs'] as const) {
  const tie = html(card(2, 2, 'tie'), locale);
  assert.match(
    tie,
    /Dead heat|Cân tài cân sức|Vyrovnaný souboj/,
    `${locale} tie badge`
  );
  assert.doesNotMatch(
    tie,
    /LEADER|DẪN ĐẦU|VÍTĚZ/,
    `${locale} tie has no leader tag`
  );
  assert.match(
    tie,
    /criterion win|tiêu chí|kritéri/,
    `${locale} tie keeps wins`
  );
}

// An unrated side shows "Unrated", not a star score.
assert.match(
  html({ ...card(1, 0), itemB: { ...card(1, 0).itemB, score5: 0 } }, 'en'),
  /Unrated/
);

console.log('✅ og versus card stars suite passed');
