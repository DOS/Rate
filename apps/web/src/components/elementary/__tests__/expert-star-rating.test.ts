import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import ExpertStarRating from '../ExpertStarRating';
import RatingRoleIcon from '../RatingRoleIcon';
import StarRating from '../StarRating';
import {
  expertScore10ToStars5,
  formatExpertStarsText,
} from '../../../lib/rating-display';

// DOS/Rate#2062: every rating Rate shows users is stars on a 5-star scale.
// An expert / lab / criteria score stored on 0-10 is shown as score / 2 stars
// next to its "Chuyên gia" / "Expert" label, never as "6.2" or "6.2/10".

const catalogs = { vi: viMessages, en: enMessages } as const;

const Provider = NextIntlClientProvider as unknown as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function render(
  locale: keyof typeof catalogs,
  element: React.ReactElement
): string {
  return renderToStaticMarkup(
    React.createElement(
      Provider,
      { locale, messages: catalogs[locale], timeZone: 'Asia/Ho_Chi_Minh' },
      element
    )
  );
}

// The conversion: score / 2, rounded once like the buyer rating.
assert.equal(expertScore10ToStars5(6.2), 3.1);
assert.equal(expertScore10ToStars5(6.4), 3.2);
assert.equal(expertScore10ToStars5(9.2), 4.6);
assert.equal(expertScore10ToStars5(10), 5);
assert.equal(expertScore10ToStars5(12), 5);
assert.equal(expertScore10ToStars5(0), null);
assert.equal(expertScore10ToStars5(-1), null);
assert.equal(expertScore10ToStars5(null), null);
assert.equal(expertScore10ToStars5(undefined), null);
assert.equal(expertScore10ToStars5(Number.NaN), null);
assert.equal(formatExpertStarsText(6.2, 'vi'), '★ 3,1');
assert.equal(formatExpertStarsText(6.2, 'en'), '★ 3.1');
assert.equal(formatExpertStarsText(6.2, 'cs'), '★ 3,1');
assert.equal(formatExpertStarsText(0, 'vi'), null);

// The component renders borderless inline expert icon + stars with sr-only label
// and default tooltip, no legacy pill box, and no 10-point number (DOS/Rate#3838).
for (const [locale, label, stars, aria, forbidden] of [
  ['vi', 'Chuyên gia', '3.1', '3,1 trên 5 sao', ['6,2', '6.2', '/10']],
  ['en', 'Expert', '3.1', '3.1 out of 5 stars', ['6.2', '/10']],
] as const) {
  const html = render(
    locale,
    React.createElement(ExpertStarRating, { score10: 6.2 })
  );
  assert.equal(
    html.includes('rate-score-badge-expert'),
    false,
    `${locale}: ExpertStarRating omits legacy bordered pill box class`
  );
  assert.ok(
    html.includes('class="rate-expert-stars"'),
    `${locale}: ExpertStarRating uses borderless inline .rate-expert-stars`
  );
  assert.ok(
    html.includes(`title="${label}"`),
    `${locale}: ExpertStarRating defaults hover tooltip to localized label "${label}"`
  );
  assert.ok(
    html.includes('class="rate-role-ico is-expert"'),
    `${locale}: ExpertStarRating renders indigo graduation-cap role icon`
  );
  assert.equal(
    html.includes('rate-role-ico is-expert is-muted'),
    false,
    `${locale}: rated ExpertStarRating icon is not muted`
  );
  assert.ok(
    html.includes(`<span class="sr-only">${label}</span>`),
    `${locale}: expert label kept cleanly in sr-only`
  );
  assert.ok(html.includes('rate-stars-fill'), `${locale}: star icons`);
  assert.ok(html.includes('role="img"'), `${locale}: one image role`);
  assert.ok(html.includes(`data-rating="${stars}"`), `${locale}: ${stars}`);
  assert.ok(html.includes(`aria-label="${aria}"`), `${locale}: aria label`);
  assert.ok(html.includes('is-expert'), `${locale}: expert tone class`);
  assert.doesNotMatch(
    html,
    /class="[^"]*\bt[1-5]\b[^"]*"/,
    `${locale}: ExpertStarRating omits buyer star tier classes`
  );
  // The star icons' SVG path data holds digits; the text is what users read.
  const visibleHtml = html.replace(/<svg[\s\S]*?<\/svg>/g, '');
  for (const text of forbidden) {
    assert.equal(
      visibleHtml.includes(text),
      false,
      `${locale}: shows "${text}"`
    );
  }
}

// RatingRoleIcon renders person silhouette for buyers and graduation cap for experts,
// with optional muted gray state when unrated (DOS/Rate#3838).
const userIconHtml = renderToStaticMarkup(
  React.createElement(RatingRoleIcon, { kind: 'user' })
);
assert.ok(userIconHtml.includes('class="rate-role-ico is-user"'));
assert.ok(userIconHtml.includes('aria-hidden="true"'));
assert.ok(userIconHtml.includes('width="11" height="11" viewBox="0 0 16 16"'));
assert.equal(userIconHtml.includes('is-muted'), false);

const mutedUserIconHtml = renderToStaticMarkup(
  React.createElement(RatingRoleIcon, { kind: 'user', muted: true })
);
assert.ok(mutedUserIconHtml.includes('class="rate-role-ico is-user is-muted"'));

const expertIconHtml = renderToStaticMarkup(
  React.createElement(RatingRoleIcon, { kind: 'expert' })
);
assert.ok(expertIconHtml.includes('class="rate-role-ico is-expert"'));
assert.equal(expertIconHtml.includes('is-muted'), false);

const mutedExpertIconHtml = renderToStaticMarkup(
  React.createElement(RatingRoleIcon, { kind: 'expert', muted: true })
);
assert.ok(
  mutedExpertIconHtml.includes('class="rate-role-ico is-expert is-muted"')
);

// No score: the badge shows the caller's text, or nothing at all.
assert.equal(
  render('en', React.createElement(ExpertStarRating, { score10: null })),
  ''
);
const emptyHtml = render(
  'en',
  React.createElement(ExpertStarRating, {
    score10: 0,
    emptyLabel: 'Not rated by experts',
  })
);
assert.ok(emptyHtml.includes('Not rated by experts'));
assert.equal(emptyHtml.includes('rate-stars-fill'), false);

// DOS/Rate#3797, #3838: showEmptyStars renders borderless muted gray icon +
// 5-star tiles with zero fill and accessible empty aria-label across vi and en.
for (const [locale, expectedAria] of [
  ['vi', 'Chuyên gia: Chưa có đánh giá'],
  ['en', 'Expert: No reviews yet'],
] as const) {
  const emptyStarsHtml = render(
    locale,
    React.createElement(ExpertStarRating, {
      score10: null,
      size: 'sm',
      showEmptyStars: true,
    })
  );
  assert.ok(
    emptyStarsHtml.includes('class="rate-expert-stars is-empty"'),
    `${locale}: empty expert stars use borderless inline .rate-expert-stars.is-empty`
  );
  for (const forbiddenBoxClass of [
    'rate-score-badge-expert',
    'bg-canvas!',
    'border-border-subtle!',
    'dark:border-border-strong!',
  ]) {
    assert.equal(
      emptyStarsHtml.includes(forbiddenBoxClass),
      false,
      `${locale}: empty expert stars must omit box class "${forbiddenBoxClass}"`
    );
  }
  assert.ok(
    emptyStarsHtml.includes('class="rate-role-ico is-expert is-muted"'),
    `${locale}: empty expert stars render muted graduation-cap role icon`
  );
  assert.ok(
    emptyStarsHtml.includes(`title="${expectedAria}"`),
    `${locale}: empty expert stars expose default hover tooltip "${expectedAria}"`
  );
  assert.ok(
    emptyStarsHtml.includes('rate-stars-track'),
    `${locale}: empty expert stars render empty star track`
  );
  assert.equal(
    (emptyStarsHtml.match(/<use /g) ?? []).length,
    5,
    `${locale}: empty expert stars render exactly 5 star tiles`
  );
  assert.equal(
    emptyStarsHtml.includes('rate-stars-fill'),
    false,
    `${locale}: empty expert stars render zero filled stars`
  );
  assert.equal(
    emptyStarsHtml.includes('rate-stars-value'),
    false,
    `${locale}: empty expert stars render zero numeric score`
  );
  assert.ok(
    emptyStarsHtml.includes(`aria-label="${expectedAria}"`),
    `${locale}: empty expert stars expose accessible aria-label "${expectedAria}"`
  );
  assert.equal(
    emptyStarsHtml.includes('/10'),
    false,
    `${locale}: empty expert stars never include /10`
  );
}

// StarRating showEmptyStars renders 5 muted empty stars without fill or value,
// and defaults title to emptyAriaLabel / emptyText without duplicating sr-only (DOS/Rate#4832).
const starEmptyHtml = render(
  'en',
  React.createElement(StarRating, {
    value: null,
    size: 'sm',
    showEmptyStars: true,
  })
);
assert.ok(starEmptyHtml.includes('rate-stars rate-stars-sm is-empty'));
assert.ok(starEmptyHtml.includes('role="img"'));
assert.ok(starEmptyHtml.includes('aria-label="No reviews yet"'));
assert.ok(starEmptyHtml.includes('title="No reviews yet"'));
assert.equal(starEmptyHtml.includes('sr-only'), false);
assert.equal((starEmptyHtml.match(/<use /g) ?? []).length, 5);
assert.equal(starEmptyHtml.includes('rate-stars-fill'), false);
assert.equal(starEmptyHtml.includes('rate-stars-value'), false);

// Explicit title matching emptyAriaLabel does not emit redundant sr-only,
// while a distinct title keeps its sr-only explanation for screen readers.
const starEmptySameTitleHtml = render(
  'vi',
  React.createElement(StarRating, {
    value: null,
    size: 'sm',
    showEmptyStars: true,
    emptyAriaLabel: 'Người dùng: Chưa có đánh giá',
    title: 'Người dùng: Chưa có đánh giá',
  })
);
assert.ok(
  starEmptySameTitleHtml.includes('aria-label="Người dùng: Chưa có đánh giá"')
);
assert.ok(
  starEmptySameTitleHtml.includes('title="Người dùng: Chưa có đánh giá"')
);
assert.equal(starEmptySameTitleHtml.includes('sr-only'), false);

const starEmptyCustomTitleHtml = render(
  'en',
  React.createElement(StarRating, {
    value: null,
    size: 'sm',
    showEmptyStars: true,
    emptyAriaLabel: 'User: No reviews yet',
    title: 'Weighted buyer score pending verified reviews',
  })
);
assert.ok(
  starEmptyCustomTitleHtml.includes('aria-label="User: No reviews yet"')
);
assert.ok(
  starEmptyCustomTitleHtml.includes(
    'title="Weighted buyer score pending verified reviews"'
  )
);
assert.ok(
  starEmptyCustomTitleHtml.includes(
    '<span class="sr-only">Weighted buyer score pending verified reviews</span>'
  )
);

// ExpertStarRating showEmptyStars supports title (.sr-only), compactLabel,
// custom emptyLabel, whitespace-only emptyLabel fallback, and single variant.
const emptyWithTitleAndCompact = render(
  'en',
  React.createElement(ExpertStarRating, {
    score10: null,
    size: 'sm',
    variant: 'single',
    compactLabel: true,
    showEmptyStars: true,
    emptyLabel: 'Pending lab test',
    title: 'Independent lab audit pending',
  })
);
assert.equal(
  emptyWithTitleAndCompact.includes('rate-expert-stars-label'),
  false
);
assert.ok(
  emptyWithTitleAndCompact.includes('aria-label="Expert: Pending lab test"')
);
assert.ok(
  emptyWithTitleAndCompact.includes('title="Independent lab audit pending"')
);
assert.ok(
  emptyWithTitleAndCompact.includes(
    '<span class="sr-only">Independent lab audit pending</span>'
  )
);
assert.equal((emptyWithTitleAndCompact.match(/<use /g) ?? []).length, 1);

const emptyWhitespaceLabel = render(
  'en',
  React.createElement(ExpertStarRating, {
    score10: null,
    showEmptyStars: true,
    emptyLabel: '   ',
  })
);
assert.ok(emptyWhitespaceLabel.includes('aria-label="Expert: No reviews yet"'));

const ratedWithTitle = render(
  'en',
  React.createElement(ExpertStarRating, {
    score10: 8.4,
    title: 'Verified lab benchmark',
  })
);
assert.ok(
  ratedWithTitle.includes('<span class="sr-only">Verified lab benchmark</span>')
);

// DOS/Rate#3501: StarRating emits 5-tier classes (t5..t1) alongside the 3-band
// tone for buyer ratings, and omits t1..t5 when tone="expert".
for (const [value, expectedTone, expectedTier] of [
  [4.8, 'is-good', 't5'],
  [4.26, 'is-good', 't5'],
  [4.0, 'is-good', 't4'],
  [3.76, 'is-fair', 't4'],
  [3.2, 'is-fair', 't3'],
  [2.76, 'is-poor', 't3'],
  [2.2, 'is-poor', 't2'],
  [1.76, 'is-poor', 't2'],
  [1.2, 'is-poor', 't1'],
] as const) {
  const buyerHtml = render(
    'en',
    React.createElement(StarRating, { value, count: 12 })
  );
  assert.ok(
    buyerHtml.includes(`${expectedTone} ${expectedTier}`),
    `StarRating(${value}) should include "${expectedTone} ${expectedTier}"`
  );
}
const expertStarHtml = render(
  'en',
  React.createElement(StarRating, { value: 4.8, tone: 'expert' })
);
assert.ok(
  expertStarHtml.includes('is-expert'),
  'StarRating with tone="expert" keeps is-expert'
);
assert.doesNotMatch(
  expertStarHtml,
  /class="[^"]*\bt[1-5]\b[^"]*"/,
  'StarRating with tone="expert" omits t1..t5'
);

// Screens use the component: no tsx file shows an expert score on 10, and the
// old leaderboard / product card messages are gone from every locale.
const srcDir = join(__dirname, '..', '..', '..');
const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === '__tests__' || name === 'node_modules') continue;
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith('.tsx')) files.push(p);
  }
};
walk(srcDir);
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(
    text,
    /expertScoreShort|t\('expertScore'|expertScoreBox[^;]*\/10/,
    `${file} still prints an expert score on 10`
  );
  assert.doesNotMatch(
    text,
    /formatDecimal\(\s*(?:\w+\.)?(?:expertScore10|expertRating10|masterExpertRating10|expertRating)\b/,
    `${file} prints an expert score as a number`
  );
}
for (const [name, catalog] of Object.entries(catalogs)) {
  const messages = catalog as unknown as Record<
    string,
    Record<string, unknown>
  >;
  assert.equal(
    messages.leaderboard?.expertScoreShort,
    undefined,
    `${name}: leaderboard.expertScoreShort is unused`
  );
  assert.equal(
    messages.productCard?.expertScore,
    undefined,
    `${name}: productCard.expertScore is unused`
  );
  assert.ok(
    messages.starRating?.expertLabel,
    `${name}: starRating.expertLabel`
  );
  assert.doesNotMatch(
    String(messages.productDetail?.expertScoreHint),
    /\b10\b/,
    `${name}: expertScoreHint names no 10-point scale`
  );
}

// DOS/Rate#4125: StarRating and ExpertStarRating conditionally omit title and
// data-testid prop keys when undefined so React Server Components never
// serialize `"title":"$undefined"` or `"data-testid":"$undefined"`.
const starRatingSrc = readFileSync(
  join(__dirname, '..', 'StarRating.tsx'),
  'utf8'
);
const expertStarRatingSrc = readFileSync(
  join(__dirname, '..', 'ExpertStarRating.tsx'),
  'utf8'
);
assert.doesNotMatch(
  starRatingSrc,
  /\b(?:title|data-testid)=\{(?:safeTitle|emptyTitle|safeTestId)\}/,
  'StarRating.tsx must not unconditionally pass potentially-undefined title or data-testid props'
);
assert.equal(
  (
    starRatingSrc.match(
      /\.\.\.\((?:safeTitle|emptyTitle) !== undefined \? \{ title: (?:safeTitle|emptyTitle) \} : \{\}\)/g
    ) ?? []
  ).length,
  3,
  'StarRating.tsx must conditionally spread title across all 3 span branches'
);
assert.equal(
  (
    starRatingSrc.match(
      /\.\.\.\(safeTestId !== undefined \? \{ 'data-testid': safeTestId \} : \{\}\)/g
    ) ?? []
  ).length,
  3,
  'StarRating.tsx must conditionally spread data-testid across all 3 span branches'
);
assert.doesNotMatch(
  expertStarRatingSrc,
  /\b(?:title|data-testid)=\{(?:emptyTitle|emptyTextTitle|ratedTitle|safeTestId)\}/,
  'ExpertStarRating.tsx must not unconditionally pass potentially-undefined title or data-testid props'
);
assert.equal(
  (
    expertStarRatingSrc.match(
      /\.\.\.\(safeTestId !== undefined \? \{ 'data-testid': safeTestId \} : \{\}\)/g
    ) ?? []
  ).length,
  3,
  'ExpertStarRating.tsx must conditionally spread data-testid across all 3 span branches'
);
console.warn('expert-star-rating.test.ts passed');
