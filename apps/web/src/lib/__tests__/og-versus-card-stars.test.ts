/**
 * DOS/Rate#3004: the versus OG card shows each score as its stars (`4.9 / 5 stars`), never a bare number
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

// The score text is a number of stars with the locale's decimal sign and word.
assert.equal(formatOgVersusScore(4.9, 'en'), '4.9 / 5 stars');
assert.equal(formatOgVersusScore(4.9, 'vi'), '4,9 / 5 sao');
assert.equal(formatOgVersusScore(0, 'en'), '');

// Leader rule.
assert.equal(versusHasLeader(card(0, 0)), false);
assert.equal(versusHasLeader(card(2, 1)), true);
assert.equal(versusHasLeader(card(2, 1, 'tie')), false);

for (const locale of ['vi', 'en', 'cs'] as const) {
  for (const format of ['og', 'social'] as const) {
    const withWins = html(card(3, 1), locale, format);
    // No bare score: both scores sit right after a star.
    assert.match(
      withWins,
      /4[.,]9 \/ 5 (stars|sao|hvězd)/,
      `${locale}/${format} star score A`
    );
    assert.match(
      withWins,
      /4[.,]8 \/ 5 (stars|sao|hvězd)/,
      `${locale}/${format} star score B`
    );
    assert.doesNotMatch(
      withWins,
      />4[.,][89]</,
      `${locale}/${format} bare score`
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
    assert.match(noWins, /4[.,]9 \/ 5 (stars|sao|hvězd)/);
  }
}

console.log('✅ og versus card stars suite passed');
