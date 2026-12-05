import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { sharedDataStaleReason } from '../../../scripts/run-unit-tests.mjs';

// DOS/Rate#2378: the unit runner rebuilds shared-data when dist is stale.
const stale = sharedDataStaleReason as (root: string) => string | null;
const root = mkdtempSync(join(tmpdir(), 'shared-data-'));
const touch = (file: string, seconds: number) =>
  utimesSync(file, seconds, seconds);

try {
  mkdirSync(join(root, 'src', 'rules'), { recursive: true });
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'src', 'rules', 'a.ts'), '');
  writeFileSync(join(root, 'tsconfig.json'), '{}');
  writeFileSync(join(root, 'package.json'), '{}');

  // No dist yet.
  assert.match(String(stale(root)), /dist\/index\.js is missing/);

  // dist newer than every source file: fresh.
  writeFileSync(join(root, 'dist', 'index.js'), '');
  touch(join(root, 'src', 'rules', 'a.ts'), 1000);
  touch(join(root, 'tsconfig.json'), 1000);
  touch(join(root, 'package.json'), 1000);
  touch(join(root, 'dist', 'index.js'), 2000);
  assert.equal(stale(root), null);

  // A nested source file newer than dist: stale, and it is named.
  touch(join(root, 'src', 'rules', 'a.ts'), 3000);
  assert.match(String(stale(root)), /src[\\/]rules[\\/]a\.ts is newer/);

  // Rebuilt: fresh again; a newer package.json makes it stale.
  touch(join(root, 'dist', 'index.js'), 4000);
  assert.equal(stale(root), null);
  touch(join(root, 'package.json'), 5000);
  assert.match(String(stale(root)), /package\.json is newer/);
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log('✅ run-unit-tests-stale-dist passed');
