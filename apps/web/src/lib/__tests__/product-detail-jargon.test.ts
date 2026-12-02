import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { localizedSpecValue, localizeSpecValue } from '../spec-localizer';

const here = path.dirname(fileURLToPath(import.meta.url));

// DOS/Rate#2205: no analyzer symbols (sigma-w, c =) in user-facing copy.
const locales = { vi: viMessages, en: enMessages, cs: csMessages } as const;
for (const [lang, messages] of Object.entries(locales)) {
  const text = JSON.stringify(messages);
  assert.ok(!text.includes('Σ'), `${lang} messages still contain a sigma`);
  const productDetail = messages.productDetail as Record<string, string>;
  assert.match(
    productDetail.bayesianConfidencePct ?? '',
    /\{pct\}/,
    `${lang} productDetail.bayesianConfidencePct is missing`
  );
  const reviews = messages.reviews as Record<string, string>;
  assert.ok(
    !/\{weightSum\}/.test(reviews.basedOnAuthenticReviews ?? ''),
    `${lang} basedOnAuthenticReviews still prints the weight sum`
  );
}

// The product page renders the plain-language key, not the symbols.
const pageSrc = fs.readFileSync(
  path.join(here, '../../app/[locale]/smartphones/[slug]/page.tsx'),
  'utf8'
);
assert.ok(!pageSrc.includes('Σw'), 'product page still prints Σw');
assert.ok(pageSrc.includes("t('bayesianConfidencePct'"));

// Foldable and dual-screen spec text is translated whole on the vi page and
// left untouched (and marked as English) on the en page.
const inBox = 'iOS 27 in the box';
assert.equal(localizeSpecValue(inBox, 'vi'), 'iOS 27 cài sẵn');
assert.equal(localizeSpecValue(inBox, 'en'), inBox);

const panel =
  'Inner: 7.6-inch Super Retina XDR foldable OLED, nano-texture, wide-angle OLED; outer: 5.4-inch Super Retina XDR OLED; both ProMotion up to 120Hz, Always-On, HDR, 1000 nits (typ), 1600 nits (HDR peak), 3000 nits (outdoor peak), 1 nit min';
const viPanel = localizedSpecValue(panel, 'vi');
assert.equal(viPanel.lang, undefined);
assert.ok(
  viPanel.text.startsWith('Màn trong: 7.6-inch Super Retina XDR OLED gập')
);
assert.ok(viPanel.text.includes('1600 nits (HDR tối đa)'));
assert.ok(viPanel.text.endsWith('1 nit tối thiểu'));
assert.ok(!/\b(inner|outer|both|foldable|up to)\b/i.test(viPanel.text));

const features =
  'Dynamic Island on both displays, True Tone, wide colour (P3), Haptic Touch, 2,000,000:1 contrast, Apple Pencil (USB-C) support';
assert.equal(
  localizeSpecValue(features, 'vi'),
  'Dynamic Island trên cả hai màn hình, True Tone, dải màu rộng (P3), Haptic Touch, 2,000,000:1 độ tương phản, hỗ trợ Apple Pencil (USB-C)'
);
assert.equal(localizeSpecValue(features, 'en'), features);

// A value the phrase map cannot cover whole still stays in its source language.
const unknown = 'Dynamic Island with floating glass shimmer';
assert.equal(localizeSpecValue(unknown, 'vi'), unknown);

console.log('product-detail-jargon tests passed');
