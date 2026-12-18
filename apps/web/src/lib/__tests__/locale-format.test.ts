import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { radarLabel } from '../deal-radar';
import { discountVerdictCopy } from '../discount-verdict-copy';
import type { OfferDiscountAnalysis } from '../rate-api';
import { radarExplanation } from '../product-detail-copy';
import { weightExplanationCopy } from '../review-display';
import { fitTitle } from '../seo';
import { localizeSpecValue } from '../spec-localizer';
import { versusPersonaLeadCopy, versusVerdictCopy } from '../versus-verdict';
import {
  NBSP,
  collapseWhitespace,
  formatDate,
  formatDecimal,
  formatDecimalMachine,
  formatNumber,
  formatPercent,
  formatPlainNumber,
  formatPriceVnd,
  localizeDecimalPoints,
  toFormatLocale,
} from '../locale-format';

// DOS/Rate#1369/#2441/#4298: Vietnamese output stays byte-identical to vi-VN,
// English uses standard English number and date formats, and unknown locales
// (including legacy cs / cs-CZ) fall back safely to vi.

// Locale normalization: anything unknown (including legacy cs) falls back to vi.
assert.equal(toFormatLocale('cs'), 'vi');
assert.equal(toFormatLocale('cs-CZ'), 'vi');
assert.equal(toFormatLocale('EN'), 'en');
assert.equal(toFormatLocale('de'), 'vi');
assert.equal(toFormatLocale(''), 'vi');
assert.equal(toFormatLocale(null), 'vi');
assert.equal(toFormatLocale(undefined), 'vi');

// Prices and grouped numbers: vi (and an unknown locale) equal the old expressions.
const prices = [1_550_000, 21_990_000, 0, -1_550_000, 999, 1000, 12.5];
for (const loc of ['vi', undefined, 'xx'] as const) {
  for (const p of prices) {
    assert.equal(formatNumber(p, loc), p.toLocaleString('vi-VN'));
    assert.equal(formatPriceVnd(p, loc), `${p.toLocaleString('vi-VN')} ₫`);
  }
  assert.equal(formatNumber(Number.NaN, loc), 'NaN');
}
assert.equal(formatPriceVnd(1_550_000, 'vi'), '1.550.000 ₫');
// en: comma thousands, dot decimals (DOS/Rate#2441).
for (const loc of ['en', 'en-US', 'EN'] as const) {
  for (const p of prices) {
    assert.equal(formatNumber(p, loc), p.toLocaleString('en-US'));
    assert.equal(formatPriceVnd(p, loc), `${p.toLocaleString('en-US')} ₫`);
  }
}
assert.equal(formatPriceVnd(1_550_000, 'en'), '1,550,000 ₫');
assert.equal(formatPriceVnd(2_690_000, 'en'), '2,690,000 ₫');
assert.equal(formatNumber(12.5, 'en'), '12.5');
assert.equal(formatNumber(-1_550_000, 'en'), '-1,550,000');
assert.equal(formatNumber(999, 'en'), '999');
assert.equal(formatPriceVnd(0, 'en'), '0 ₫');
assert.equal(formatNumber(Number.NaN, 'en'), 'NaN');
assert.equal(formatPriceVnd(1_550_000, 'cs'), '1.550.000 ₫');

// Fixed-digit decimals (ratings): en uses dot, vi (and fallback) uses comma.
const decimals: Array<[number, number]> = [
  [4.92, 2],
  [5, 1],
  [4.925, 2],
  [0, 1],
  [-3.25, 1],
  [1234.5, 1],
  [0.05, 1],
];
for (const [v, d] of decimals) {
  assert.equal(formatDecimal(v, 'en', d), v.toFixed(d));
  // vi has the decimal comma too (DOS/Rate#2413).
  assert.equal(formatDecimal(v, 'vi', d), v.toFixed(d).replace('.', ','));
  // The machine form keeps the dot on vi/en.
  assert.equal(formatDecimalMachine(v, 'vi', d), v.toFixed(d));
  assert.equal(formatDecimalMachine(v, 'en', d), v.toFixed(d));
}
assert.equal(formatDecimal(Number.NaN, 'vi', 1), 'NaN');

// Plain numbers, as a message argument prints them.
for (const loc of ['vi', 'en'] as const) {
  for (const v of [13.1, 0, -3.2, 40, 18.25]) {
    assert.equal(formatPlainNumber(v, loc), String(v));
  }
  assert.equal(formatPlainNumber('5.0', loc), '5.0');
  assert.equal(formatPlainNumber(null, loc), '');
  assert.equal(formatPlainNumber(undefined, loc), '');
}

// Percent: en keeps dot, vi writes the decimal comma (DOS/Rate#2345).
for (const loc of ['vi', 'en'] as const) {
  const dec = (text: string) => (loc === 'vi' ? text.replace('.', ',') : text);
  assert.equal(formatPercent(13.1, loc), dec('13.1%'));
  assert.equal(formatPercent(13.1, loc), dec(`${13.1}%`));
  assert.equal(formatPercent(-3.2, loc), dec('-3.2%'));
  assert.equal(formatPercent(0, loc), '0%');
  assert.equal(formatPercent(13.1, loc, { spaced: true }), dec('13.1 %'));
  assert.equal(
    formatPercent(11.5, loc, { digits: 1 }),
    dec((11.5).toFixed(1)) + '%'
  );
  assert.equal(formatPercent(5, loc, { digits: 1 }), dec('5.0%'));
}

// Dates: vi equals toLocaleDateString('vi-VN'), en has an unambiguous month name (DOS/Rate#2441).
const date = new Date(2026, 9, 29);
for (const loc of ['vi', undefined] as const) {
  assert.equal(formatDate(date, loc), date.toLocaleDateString('vi-VN'));
  assert.equal(formatDate(date, loc), '29/10/2026');
  assert.equal(formatDate(date.getTime(), loc), '29/10/2026');
}
assert.equal(formatDate(date, 'en'), 'Oct 29, 2026');
assert.equal(formatDate(date.getTime(), 'en'), 'Oct 29, 2026');
assert.equal(formatDate(new Date(2026, 11, 3), 'en'), 'Dec 3, 2026');
assert.equal(formatDate(new Date(2026, 10, 2), 'en'), 'Nov 2, 2026');
const iso = '2026-10-17T03:00:00Z';
const opts: Intl.DateTimeFormatOptions = {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  timeZone: 'Asia/Ho_Chi_Minh',
};
assert.equal(
  formatDate(iso, 'vi', opts),
  new Date(iso).toLocaleDateString('vi-VN', opts)
);
assert.equal(formatDate(iso, 'vi', opts), '17/10/2026');
// en: a numeric or 2-digit month becomes the month name, so `12/03/2026` (read
// as March 12 by one half of the readers) never appears.
assert.equal(formatDate(iso, 'en', opts), 'Oct 17, 2026');
assert.equal(
  formatDate(iso, 'en', { timeZone: 'Asia/Ho_Chi_Minh' }),
  'Oct 17, 2026'
);
assert.equal(
  formatDate(iso, 'en', { month: 'long', day: 'numeric', year: 'numeric' }),
  'October 17, 2026',
  'an explicit month name is kept'
);
// With a time: the English 12-hour clock, after the date.
assert.equal(
  formatDate(iso, 'en', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Ho_Chi_Minh',
  }).replace(/\s/g, ' '),
  'Oct 17, 2026, 10:00 AM'
);
assert.doesNotMatch(formatDate(date, 'en'), /\d+\/\d+\/\d+/);
assert.equal(
  formatDate('not a date', 'en'),
  'Invalid Date',
  'An invalid date still prints Invalid Date'
);
assert.equal(
  formatDate('not a date', 'vi'),
  new Date('not a date').toLocaleDateString('vi-VN'),
  'An invalid date prints what toLocaleDateString printed before'
);

// Display strings that already hold numbers (crawler screen sizes).
for (const loc of ['vi', 'en'] as const) {
  assert.equal(localizeDecimalPoints('6.1" OLED', loc), '6.1" OLED');
  assert.equal(localizeDecimalPoints('6.1 inch', loc), '6.1 inch');
}
assert.equal(localizeDecimalPoints(undefined, 'vi'), '');

// Whitespace collapsing collapses U+00A0 to ASCII space on vi and en.
const spaced = `1${NBSP}550${NBSP}000${NBSP}₫  x\t y`;
assert.equal(collapseWhitespace(spaced, 'vi'), spaced.replace(/\s+/g, ' '));
assert.equal(collapseWhitespace(spaced, 'en'), spaced.replace(/\s+/g, ' '));
assert.equal(fitTitle([spaced]), spaced.replace(/\s+/g, ' ').trim());
assert.equal(localizeSpecValue('6.1 inch', 'en'), '6.1 inch');

// Copy helpers: vi and en formatting.
const echo = (key: string, values?: Record<string, string | number>) =>
  `${key}:${JSON.stringify(values ?? {})}`;
const fakeDiscount = {
  verdict: 'fake_discount',
  price_current: 19_990_000,
  price_original: 23_990_000,
  historical_median_price: 20_000_000,
  historical_max_price: 22_000_000,
  claimed_discount_pct: 18.2,
  real_discount_vs_median_pct: 0,
} as unknown as OfferDiscountAnalysis;
assert.equal(
  discountVerdictCopy(echo, fakeDiscount, 'vi').explanation,
  discountVerdictCopy(echo, fakeDiscount).explanation
);
assert.equal(
  discountVerdictCopy(echo, fakeDiscount, 'vi').explanation,
  'explainFake:' +
    JSON.stringify({
      original: `${(23_990_000).toLocaleString('vi-VN')} ₫`,
      claimed: '18,2',
      max: '22.000.000 ₫',
      median: '20.000.000 ₫',
    })
);

const genuineSignal = {
  verdict: 'genuine_deal',
  savingsPct: 13.1,
  fakeMarkupPct: 0,
  spreadPct: 0,
  genuineDeal: {
    verdict: 'genuine_all_time_low',
    savingsVsMedianVnd: 1_550_000,
    savingsVsMedianPct: 13.1,
    merchantName: 'Shop',
    platform: 'shopee',
    marketOfferCount: 3,
  },
  fakeSaleTrap: null,
  priceSpread: null,
} as never;
assert.deepEqual(
  radarExplanation(genuineSignal, 'vi'),
  radarExplanation(genuineSignal)
);
assert.deepEqual(radarExplanation(genuineSignal, 'vi')?.values, {
  savings: '1.550.000',
  pct: '13,1',
  merchant: 'Shop',
  platform: 'SHOPEE',
  count: '3',
});
const enDeal = radarExplanation(genuineSignal, 'en');
assert.equal(enDeal?.key, 'radarExplanationGenuineDeal');
if (enDeal?.key === 'radarExplanationGenuineDeal') {
  assert.equal(enDeal.values.pct, '13.1');
}

assert.equal(radarLabel(genuineSignal, 0, 'vi'), '🔥 Đáy giá đa sàn (-13,1%)');
assert.equal(radarLabel(genuineSignal, 0), '🔥 Đáy giá đa sàn (-13,1%)');
assert.equal(
  radarLabel(genuineSignal, 0, 'en'),
  '🔥 Cross-platform low (-13.1%)'
);
assert.equal(
  radarLabel(
    {
      ...(genuineSignal as object),
      genuineDeal: {
        ...(genuineSignal as { genuineDeal: object }).genuineDeal,
        verdict: 'best_market_deal',
      },
    } as never,
    0,
    'en'
  ),
  '✅ Below median (-13.1%)'
);

const breakdown = {
  weight: 1.25,
  explanationVi: 'x',
  explanationKind: 'filler' as const,
};
assert.deepEqual(
  weightExplanationCopy(breakdown, 'vi'),
  weightExplanationCopy(breakdown)
);
assert.deepEqual(weightExplanationCopy(breakdown, 'vi'), {
  key: 'weightExplanationFiller',
  values: { weight: '1,25' },
});
assert.deepEqual(weightExplanationCopy(breakdown, 'en'), {
  key: 'weightExplanationFiller',
  values: { weight: '1.25' },
});

const versusInput = {
  tie: false,
  score: 4.92,
  winnerName: 'A',
  winnerExpertScore10: 9.1,
  weightsLabel: null,
};
assert.deepEqual(
  versusVerdictCopy(versusInput, 'vi'),
  versusVerdictCopy(versusInput)
);
assert.deepEqual(versusVerdictCopy(versusInput, 'vi').values, {
  winner: 'A',
  // One decimal, like every rating on the site (DOS/Rate#1470).
  score: '★ 4,9',
  expertSuffix: ' (Chuyên gia ★ 4,6)',
});
assert.deepEqual(versusVerdictCopy(versusInput, 'en').values, {
  winner: 'A',
  score: '★ 4.9',
  expertSuffix: ' (Expert ★ 4.6)',
});
assert.deepEqual(
  versusVerdictCopy({ ...versusInput, tie: true }, 'vi').values,
  { score: '★ 4,9' }
);
// Neither model has a score: no "0.0" tie (DOS/Rate#1545).
assert.equal(
  versusVerdictCopy({ ...versusInput, tie: true, score: 0 }).key,
  'versusAutoVerdictNoScore'
);

// The lead under a preset is shown apart from the verdict (DOS/Rate#1647):
// named by the preset, with the leader's score; none with the default
// weights or without a score.
const leadLabels = { photography: 'Camera / Audio', custom: 'Custom weights' };
const leadResult = {
  tie: false,
  finalA: 4.067,
  finalB: 4.3975,
  winner: { slug: 'b', name: 'Model B' },
};
assert.deepEqual(
  versusPersonaLeadCopy(leadResult, 'a', 'photography', leadLabels, 'vi'),
  {
    key: 'versusPersonaLead',
    values: { weights: 'Camera / Audio', winner: 'Model B', score: '★ 4,4' },
  }
);
assert.deepEqual(
  versusPersonaLeadCopy(
    { ...leadResult, tie: true },
    'a',
    'business',
    leadLabels
  ),
  {
    key: 'versusPersonaTie',
    values: { weights: 'Custom weights', score: '★ 4,1' },
  }
);
assert.equal(
  versusPersonaLeadCopy(leadResult, 'a', 'default', leadLabels),
  null
);
assert.equal(versusPersonaLeadCopy(null, 'a', 'photography', leadLabels), null);
assert.equal(
  versusPersonaLeadCopy(
    { ...leadResult, tie: true, finalA: 0, finalB: 0 },
    'a',
    'photography',
    leadLabels
  ),
  null
);

console.log('locale-format tests passed');
