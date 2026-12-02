import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// DOS/Rate#2300: the clipped (1px) table header on phones keeps no focusable
// control. DOS/Rate#2310: the empty compare state is an h2, not an h4.
const scss = readFileSync(
  new URL('../../app/style/scss/style.scss', import.meta.url),
  'utf8'
);
const clipped = scss.indexOf('table thead {');
assert.ok(clipped > 0, 'the clipped table header rule exists');
const after = scss.slice(clipped, clipped + 900);
assert.match(
  after,
  /table thead a,\s*table thead button[\s\S]*?visibility:\s*hidden/,
  'controls in the clipped header are visibility:hidden'
);

const workspace = readFileSync(
  new URL('../../components/compare/CompareWorkspace.tsx', import.meta.url),
  'utf8'
);
assert.equal(/<h4[^>]*>\s*\{t\('emptyMatrixTitle'/.test(workspace), false);
assert.match(
  workspace,
  /<h2 className="h4 fw-bold mb-2">\s*\{t\('emptyMatrixTitle'/
);

console.log('a11y compare page: ok');
