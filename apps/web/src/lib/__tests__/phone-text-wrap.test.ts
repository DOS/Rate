import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// DOS/Rate#2346: below md, one-line ellipsis rows for specs, product names and
// branch names wrap (three lines at most) instead of hiding their tail.
const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');

const scss = read('../../app/style/scss/_custom.scss');
const block = scss.slice(scss.indexOf('Phone text wrapping (DOS/Rate#2346)'));
assert.match(block, /@media \(max-width: 767\.98px\)/, 'phones only');
assert.match(block, /\.rate-wrap-phone\.rate-wrap-phone\s*\{/);
assert.match(block, /-webkit-line-clamp:\s*3/);
assert.match(block, /white-space:\s*normal\s*!important/);
assert.match(block, /text-overflow:\s*clip\s*!important/);
assert.match(block, /overflow-wrap:\s*anywhere/);

const marked: Array<[string, RegExp]> = [
  [
    '../../components/product/ProductCard.tsx',
    /className="rate-product-card-title"/,
  ],
  [
    '../../app/[locale]/page.tsx',
    /href=\{gHref\}[\s\S]*?className="truncate rate-wrap-phone/,
  ],
  [
    '../../app/[locale]/smartphones/page.tsx',
    /rate-radar-item-meta truncate rate-wrap-phone/,
  ],
  [
    '../../components/item/ChainBranchesSection.tsx',
    /truncate rate-wrap-phone font-semibold/,
  ],
  [
    '../../components/leaderboard/LeaderboardExplorer.tsx',
    /truncate rate-wrap-phone text-\[13px\] font-bold text-fg-primary/,
  ],
];
for (const [file, re] of marked) {
  assert.match(read(file), re, `${file} wraps on phones`);
}
assert.equal(
  read('../../components/product/ProductCard.tsx').includes(
    'rate-product-card-desc'
  ),
  false,
  'ProductCard.tsx must omit .rate-product-card-desc (DOS/Rate#4339)'
);

console.log('✅ phone-text-wrap passed');
