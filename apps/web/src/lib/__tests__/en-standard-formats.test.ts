/**
 * Standard English formats in the en locale (DOS/Rate#2441).
 *
 * en prices group with commas (`2,690,000 ₫`) and en dates carry a month name
 * (`Dec 3, 2026`); vi and cs keep their forms. Everything a visitor reads goes
 * through the shared formatters in `locale-format.ts`, so this suite checks the
 * surfaces that sit on top of them and guards against a new ad-hoc
 * `toLocaleString('vi-VN')`, a hard-coded Vietnamese-formatted number in an en
 * string, and a formatted value leaking into JSON-LD.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  NBSP,
  formatDate,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPriceVnd,
} from '../locale-format';
import { formatOgListingPrice } from '../og-truth-card';

const webRoot = path.resolve(import.meta.dirname, '../../..');
const srcRoot = path.join(webRoot, 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__' || name === '.next') {
      continue;
    }
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

// 1. The same price in the three locales: only en changes.
assert.equal(formatPriceVnd(2_690_000, 'en'), '2,690,000 ₫');
assert.equal(formatPriceVnd(2_690_000, 'vi'), '2.690.000 ₫');
assert.equal(formatPriceVnd(2_690_000, 'cs'), `2${NBSP}690${NBSP}000${NBSP}₫`);
assert.equal(formatNumber(1_234_567.5, 'en'), '1,234,567.5');

// 2. Listing prices keep their unit suffix next to the English grouping.
assert.equal(
  formatListingPrice(180_000, 'VND', 'en', { categorySlug: 'vps-hosting' }),
  '180,000 ₫/mo'
);
assert.equal(
  formatListingPrice(5_500_000, 'VND', 'en', { categorySlug: 'hotels' }),
  '5,500,000 ₫/night'
);
assert.equal(
  formatListingPrice(85_000, 'VND', 'vi', { categorySlug: 'cafes' }),
  '85.000 ₫/người'
);
assert.equal(
  formatListingPrice(5.4, 'PCT', 'en', { categorySlug: 'bank-savings' }),
  '5.4%/yr'
);
assert.equal(formatPercent(13.1, 'en'), '13.1%');

// 3. Dates: month name in en, unchanged in vi and cs.
const when = new Date(2026, 11, 3);
assert.equal(formatDate(when, 'en'), 'Dec 3, 2026');
assert.equal(formatDate(when, 'vi'), '3/12/2026');
assert.equal(formatDate(when, 'cs').replace(/\s/g, ''), '3.12.2026');

// 4. OG images format through the same helper: `2,690,000 VND`, vi keeps `đ`.
assert.equal(formatOgListingPrice(2_690_000, 'en'), '2,690,000 VND');
assert.equal(formatOgListingPrice(2_690_000, 'vi'), '2.690.000 đ');
assert.equal(
  formatOgListingPrice(195_000, 'en', {
    currency: 'VND',
    categorySlug: 'internet-telecom',
  }),
  '195,000 VND/mo'
);

// 5. Guard: page text never groups or dates by hand. Any `toLocale*String` or
//    `Intl.NumberFormat`/`DateTimeFormat` with a `vi-VN` tag outside
//    locale-format.ts is on this allow-list, each for a stated reason.
const VI_TAG =
  /(?:toLocale(?:Date|Time)?String|Intl\.(?:NumberFormat|DateTimeFormat))\(\s*['"]vi(?:-VN)?['"]/;
const VI_TAG_ALLOWED: Record<string, string> = {
  'lib/locale-format.ts': 'the shared formatter itself (vi branch)',
  'lib/sold-count.ts': 'vi branch of the sold-count label',
  'lib/custom-fields-display.ts': 'per-locale formatter table, vi entry',
  'lib/rate-api.ts': 'Vietnamese-only price-audit reason text',
  'server/rate/extension.ts': 'Vietnamese-only extension verdict reason text',
  'lib/product-display-title.ts':
    'matches both groupings when de-duplicating a title',
  'lib/rating-display.ts': 'per-locale tag table, vi entry',
};
for (const file of walk(srcRoot)) {
  const rel = path.relative(srcRoot, file).split(path.sep).join('/');
  const text = readFileSync(file, 'utf8');
  if (!VI_TAG.test(text)) continue;
  assert.ok(
    rel in VI_TAG_ALLOWED,
    `${rel}: a vi-VN toLocale/Intl call outside the allow-list. Page text goes through lib/locale-format.ts (en must print 2,690,000 and Dec 3, 2026).`
  );
}
// A date formatted by hand never reaches a page: components use formatDate.
for (const file of walk(srcRoot)) {
  const rel = path.relative(srcRoot, file).split(path.sep).join('/');
  if (rel === 'lib/locale-format.ts') continue;
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(
    text,
    /\.toLocaleDateString\(/,
    `${rel}: use formatDate from lib/locale-format.ts, not toLocaleDateString`
  );
}

// 6. Guard: the en strings hold no Vietnamese-formatted number or a numeric
//    day-first date. Amounts arrive as {price}/{amount} arguments that the
//    formatters fill in.
const enMessages = readFileSync(path.join(webRoot, 'locales/en.json'), 'utf8');
const enText = JSON.stringify(JSON.parse(enMessages));
const dotGrouped = enText.match(
  /(?<![\d.\w/-])\d{1,3}(?:\.\d{3}){2,}(?![\d.])/g
);
assert.equal(
  dotGrouped,
  null,
  `en.json holds a dot-grouped number: ${dotGrouped?.join(', ')}`
);
const numericDate = enText.match(
  /(?<![\d./-])\d{1,2}\/\d{1,2}\/\d{4}(?![\d/])/g
);
assert.equal(
  numericDate,
  null,
  `en.json holds a numeric date: ${numericDate?.join(', ')}`
);

// 7. Guard: JSON-LD keeps machine formats. The structured-data fields that
//    carry a price, a date or a rating take the raw value, never a formatter.
const MACHINE_FIELD =
  /\b(?:lowPrice|highPrice|price|dateModified|datePublished|dateCreated|ratingValue|bestRating|worstRating|ratingCount|reviewCount)\s*:\s*[^,\n]*\bformat(?:Number|Date|PriceVnd|ListingPrice|Decimal|PlainNumber|Percent)\(/;
const JSON_LD_FILES = [
  'lib/seo.ts',
  'lib/place-details.ts',
  'components/seo/JsonLd.tsx',
  'app/[locale]/smartphones/[slug]/page.tsx',
  'app/[locale]/merchants/[id]/page.tsx',
];
for (const rel of JSON_LD_FILES) {
  const text = readFileSync(path.join(srcRoot, rel), 'utf8');
  // Only look at the structured-data blocks: lines near an `@type`/schema.org
  // marker, which is where the machine fields live.
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    const nearSchema = lines
      .slice(Math.max(0, index - 40), index + 1)
      .some((l) => /schema\.org|'@type'|"@type"|@context/.test(l));
    if (!nearSchema) return;
    assert.doesNotMatch(
      line,
      MACHINE_FIELD,
      `${rel}:${index + 1}: a JSON-LD machine field is formatted for display`
    );
  });
}

// 8. Extension popup: the en package groups like the site (the extension is
//    its own package, so it keeps its own formatter, checked in its suite).
const extensionGuards = readFileSync(
  path.resolve(webRoot, '../extension/src/security-guards.ts'),
  'utf8'
);
assert.match(
  extensionGuards,
  /isEnglishExtensionLocale\(locale\) \? 'en-US' : 'vi-VN'/,
  'formatSafeExtensionVnd must group en with commas (DOS/Rate#2441)'
);

console.warn('✅ en standard formats suite passed (DOS/Rate#2441)');
