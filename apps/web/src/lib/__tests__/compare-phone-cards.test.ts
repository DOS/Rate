import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// DOS/Rate#2337: below 992px the table header is clipped, so a card strip above
// the matrix carries the Replace, Remove and Add controls; the header copies
// are hidden there, and the desktop header stays as it was.
const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');
const workspace = read('../../components/compare/CompareWorkspace.tsx');
const scss = read('../../app/style/scss/style.scss');

const strip = workspace.slice(
  workspace.lastIndexOf(
    '<ul',
    workspace.indexOf('data-testid="compare-phone-cards"')
  ),
  workspace.indexOf('<div className="overflow-x-auto">')
);
assert.ok(strip.length > 200, 'the phone card strip exists before the table');

assert.match(
  strip,
  /min-\[992px\]:hidden!/,
  'the strip shows below the 992px breakpoint only'
);
assert.match(strip, /handleRemoveProduct\(p\.slug\)/, 'cards remove a product');
assert.match(strip, /handleStartReplace\(idx\)/, 'cards start a replace');
assert.match(strip, /data-compare-slot-trigger="replace"/);
assert.match(strip, /data-compare-slot-trigger="add"/);
assert.match(
  strip,
  /products\.length < MAX_COMPARE_ITEMS/,
  'add card has a cap'
);
assert.match(strip, /rate-remove-target/, 'remove keeps the 44px hit area');
assert.equal(
  strip.match(/min-h-\[44px\]/g)?.length,
  2,
  'replace and add answer taps at 44px'
);
assert.match(strip, /<StarRating/, 'ratings are stars');
assert.equal(
  /\/\s*10|toFixed\(1\)/.test(strip),
  false,
  'no bare 10-point number'
);

// The header copies are marked and hidden on phones only.
assert.equal(
  workspace.match(/rate-compare-head-actions/g)?.length,
  2,
  'the header Replace/Remove row and the header Add button are marked'
);
const phoneBlock = scss.slice(
  scss.indexOf('table thead:focus-within'),
  scss.indexOf('table tr {')
);
assert.match(
  phoneBlock,
  /table thead \.rate-compare-head-actions\s*\{[^}]*visibility:\s*hidden/
);

// The desktop table header still carries its own controls.
const thead = workspace.slice(
  workspace.indexOf('<thead className="bg-elevated">'),
  workspace.indexOf('</thead>')
);
assert.match(thead, /handleStartReplace\(idx\)/);
assert.match(thead, /handleRemoveProduct\(p\.slug\)/);
assert.match(thead, /data-compare-slot-trigger="add"/);

// Focus restore picks a visible trigger, not a hidden copy.
assert.match(workspace, /getClientRects\(\)\.length > 0/);

// Copy exists in every locale.
for (const locale of ['vi', 'en', 'cs']) {
  const json = JSON.parse(read(`../../../locales/${locale}.json`));
  assert.ok(
    typeof json.compare.phoneCardsLabel === 'string' &&
      json.compare.phoneCardsLabel.length > 0,
    `${locale} has compare.phoneCardsLabel`
  );
}

console.log('✅ compare-phone-cards passed');
