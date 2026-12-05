import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// DOS/Rate#2306: a suggestion row wraps its price and compare buttons under
// the name on a phone, so no control sits outside the clipped panel.
const src = readFileSync(
  new URL('../HeroSearchInspector.tsx', import.meta.url),
  'utf8'
);
const row = src.slice(src.indexOf('<ListGroupItem'));
assert.match(row.slice(0, 500), /className="flex-wrap"/);
assert.match(row, /flex min-w-0 flex-\[1_1_12rem\] items-center/);
assert.match(row, /ml-auto flex shrink-0 items-center/);
assert.equal(
  /flex min-w-0 flex-1 items-center gap-\[16px\]/.test(src),
  false,
  'the name link has a wrap basis, not flex-1 from zero'
);

console.log('✅ hero-suggestion-wrap passed');
