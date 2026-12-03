/**
 * DOS/Rate#2413: a Vietnamese reader sees a decimal comma in every percent and
 * every rating (`17,6%`, `3,3`), never `17.6%` or `3.3`. English keeps the dot.
 * Machine attributes (`data-rating`) keep the dot so code can parse them.
 */
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import RadarBadge from '../../components/radar/RadarBadge';
import StarRating from '../../components/elementary/StarRating';
import type { RadarSignal } from '../deal-radar';
import { formatStandingScore } from '../../components/leaderboard/ProductLeaderboardBadges';
import { buildCustomFieldDisplayRows } from '../custom-fields-display';
import { discountVerdictCopy } from '../discount-verdict-copy';
import { formatDecimal, formatDecimalMachine } from '../locale-format';
import { formatRatingAttr, formatRatingValue } from '../rating-display';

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

/** What a visitor reads: tags and the SVG path data are not text. */
const visibleText = (html: string): string =>
  html
    .replace(/<svg[\s\S]*?<\/svg>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');

const signal = (patch: Partial<RadarSignal>): RadarSignal => ({
  verdict: 'none',
  savingsPct: 0,
  fakeMarkupPct: 0,
  spreadPct: 0,
  genuineDeal: null,
  fakeSaleTrap: null,
  priceSpread: null,
  ...patch,
});

// 1. The shared formatters.
assert.equal(formatDecimal(17.6, 'vi', 1), '17,6');
assert.equal(formatDecimal(17.6, 'en', 1), '17.6');
assert.equal(formatDecimalMachine(17.6, 'vi', 1), '17.6');
assert.equal(formatRatingValue(3.3, 'vi'), '3,3');
assert.equal(formatRatingValue(3.3, 'en'), '3.3');
assert.equal(formatRatingAttr(3.3, 'vi'), '3.3');

// 2. Radar badges on every listing card.
for (const [verdict, patch, viText, enText] of [
  [
    'below median',
    { verdict: 'genuine_deal', savingsPct: 17.6 },
    '-17,6%',
    '-17.6%',
  ],
  [
    'fake markup',
    { verdict: 'fake_sale_trap', fakeMarkupPct: 12.5 },
    '+12,5%',
    '+12.5%',
  ],
  ['spread', { spreadPct: 18.2 }, '+18,2%', '+18.2%'],
] as const) {
  const viHtml = visibleText(
    render(
      'vi',
      React.createElement(RadarBadge, {
        signal: signal(patch as Partial<RadarSignal>),
      })
    )
  );
  const enHtml = visibleText(
    render(
      'en',
      React.createElement(RadarBadge, {
        signal: signal(patch as Partial<RadarSignal>),
      })
    )
  );
  assert.ok(viHtml.includes(viText), `vi radar badge (${verdict}): ${viHtml}`);
  assert.ok(enHtml.includes(enText), `en radar badge (${verdict}): ${enHtml}`);
  assert.doesNotMatch(
    viHtml,
    /\d\.\d/,
    `vi radar badge (${verdict}) has a dot`
  );
}

// 3. The discount verdict sentences (the /inspect verdict, product pages).
const suspicious = {
  verdict: 'suspicious_discount',
  price_current: 19_990_000,
  price_original: 23_990_000,
  historical_median_price: 20_500_000,
  historical_max_price: 22_000_000,
  claimed_discount_pct: 16.7,
  real_discount_vs_median_pct: 2.5,
} as unknown as Parameters<typeof discountVerdictCopy>[1];
const echo = (key: string, values?: Record<string, string | number>) =>
  `${key}:${JSON.stringify(values ?? {})}`;
const viVerdict = discountVerdictCopy(echo, suspicious, 'vi').explanation;
assert.match(viVerdict, /"claimed":"16,7"/);
assert.match(viVerdict, /"real":"2,5"/);
assert.match(
  discountVerdictCopy(echo, suspicious, 'en').explanation,
  /"claimed":"16\.7"/
);

// 4. A rating is stars, and the number only sits next to visible stars.
for (const [locale, text, aria] of [
  ['vi', '3,3', '3,3 trên 5 sao'],
  ['en', '3.3', '3.3 out of 5 stars'],
] as const) {
  const html = render(
    locale,
    React.createElement(StarRating, { value: 3.3, size: 'sm' })
  );
  assert.ok(html.includes('rate-stars-fill'), `${locale}: star glyphs`);
  assert.ok(html.includes('rate-stars-track'), `${locale}: star track`);
  assert.equal((html.match(/<use /g) ?? []).length, 10, `${locale}: 2x5 stars`);
  assert.ok(html.includes('role="img"'), `${locale}: one image role`);
  assert.ok(html.includes(`aria-label="${aria}"`), `${locale}: ${aria}`);
  assert.ok(
    html.includes(
      `<span class="rate-stars-value" aria-hidden="true">${text}</span>`
    ),
    `${locale}: visible value ${text}`
  );
  assert.ok(html.includes('data-rating="3.3"'), `${locale}: parseable attr`);
}

// 5. Static vi messages: no dot decimal next to a percent, a multiplier, a
// star count or the 5-point scale. (`3.5mm`, `OpenAPI 3.1` and `6.2"` are not
// numbers a reader compares.)
const dotNumber = String.raw`\d+\.\d+`;
const forbidden = [
  new RegExp(`${dotNumber}\\s?%`),
  new RegExp(`${dotNumber}x\\b`),
  new RegExp(`${dotNumber}\\s?sao`),
  new RegExp(`/\\s?${dotNumber}\\b`),
  new RegExp(`★\\s?${dotNumber}`),
];
const offenders: string[] = [];
const walk = (value: unknown, path: string) => {
  if (typeof value === 'string') {
    if (/https?:\/\//.test(value)) return;
    for (const rx of forbidden) {
      if (rx.test(value)) offenders.push(`${path}: ${value}`);
    }
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      walk(child, path ? `${path}.${key}` : key);
    }
  }
};
walk(viMessages, '');
// A path and a version number (`/api/v1/rate`, `/openapi.json`) are not decimals.
const real = offenders.filter((line) => !/\/api\/|openapi|\.json/.test(line));
assert.deepEqual(
  real,
  [],
  `vi.json decimals written with a dot:\n${real.join('\n')}`
);

// 6. The standing pill score is stars with the locale's decimal sign, never a
// bare number (DOS/Rate#2425).
assert.equal(formatStandingScore(4.13, 'vi', 'service_quality'), '★ 4,13');
assert.equal(formatStandingScore(4.13, 'en', 'service_quality'), '★ 4.13');
assert.equal(formatStandingScore(4.13, 'cs', 'service_quality'), '★ 4,13');
assert.equal(formatStandingScore(4.26, 'vi', 'combined'), '★ 4,3');
assert.equal(formatStandingScore(4.26, 'en', 'combined'), '★ 4.3');

// 7. The chain profile card has vi/en/cs labels for its keys, and the internal
// slug is not a row (DOS/Rate#2425).
const chainFields = {
  branch_count: 3,
  primary_sector: 'Trung tâm Anh ngữ',
  provinces: ['TP.HCM'],
  sectors: ['Trung tâm Anh ngữ'],
  sector_slug: 'english-centers',
};
const chainLabels = (locale: string) =>
  buildCustomFieldDisplayRows(chainFields, 'chains', locale).map(
    (row) => row.label
  );
assert.deepEqual(chainLabels('vi'), [
  'Số chi nhánh',
  'Ngành chính',
  'Ngành hoạt động',
  'Tỉnh thành',
]);
assert.deepEqual(chainLabels('en'), [
  'Branch count',
  'Primary sector',
  'Sectors',
  'Provinces',
]);
assert.deepEqual(chainLabels('cs'), [
  'Počet poboček',
  'Hlavní odvětví',
  'Odvětví',
  'Kraje a města',
]);
for (const label of chainLabels('vi')) {
  assert.doesNotMatch(label, /Branch|sector|Provinces|slug/i);
}

console.log('vi-decimal-comma-guard tests passed');
