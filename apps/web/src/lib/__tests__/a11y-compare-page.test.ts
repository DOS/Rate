import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// DOS/Rate#2300: the clipped (1px) table header on phones is revealed while a
// control inside it has focus. DOS/Rate#2310: the empty compare state is an h2, not an h4.
const scss = readFileSync(
  new URL('../../app/style/scss/style.scss', import.meta.url),
  'utf8'
);
const clipped = scss.indexOf('table thead {');
assert.ok(clipped > 0, 'the clipped table header rule exists');
const after = scss.slice(clipped, clipped + 1100);
assert.match(
  after,
  /table thead:focus-within\s*\{[^}]*position:\s*static[^}]*width:\s*auto/,
  'the clipped header is revealed while focus is inside it'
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
