import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scss = fs.readFileSync(
  path.join(here, '../../app/style/scss/_catalog.scss'),
  'utf8'
);

// DOS/Rate#2199: the quick-compare and 1v1 links above a catalog sat on one
// line (`white-space: nowrap`), so two long brand names pushed /gyms-fitness
// and /chains 100px wider than a 375px phone.
const start = scss.indexOf('.rate-results-link {');
assert.ok(start >= 0, '.rate-results-link rule is missing');
const end = scss.indexOf('\n}\n', start);
const rule = scss.slice(start, end);
const ownDeclarations = rule.replace(/svg\s*\{[^}]*\}/g, '');
assert.ok(
  !/white-space:\s*nowrap/.test(ownDeclarations),
  '.rate-results-link must be allowed to wrap'
);
assert.ok(
  /max-width:\s*100%/.test(ownDeclarations),
  '.rate-results-link must not outgrow its header'
);
assert.ok(
  /overflow-wrap:\s*anywhere/.test(ownDeclarations),
  '.rate-results-link must break a very long brand name'
);

console.log('catalog-results-link tests passed');
