import assert from 'node:assert/strict';
import test from 'node:test';
import { assertOnlyKnown, normalizeOnlyList, onlyHint, parseOnlyList } from '../only-filter.js';

test('parseOnlyList trims, collapses repeats and refuses blanks, whitespace and unsafe keys', () => {
  assert.deepEqual(parseOnlyList(' a:1 , b:2,a:1'), ['a:1', 'b:2']);
  for (const bad of ['', ' ', 'a,,b', 'a b', 'a\u0007b', '__proto__', 'a,constructor']) {
    assert.throws(
      () => parseOnlyList(bad),
      /--only needs a comma-separated list of model_keys/,
      JSON.stringify(bad)
    );
  }
});

test('normalizeOnlyList checks a list passed in code the same way', () => {
  assert.equal(normalizeOnlyList(undefined), undefined);
  assert.deepEqual(normalizeOnlyList([' a ', 'a', 'b']), ['a', 'b']);
  for (const bad of [[], ['a', ''], ['a', 5], 'a', null]) {
    assert.throws(() => normalizeOnlyList(bad as never), /--only needs/);
  }
});

test('assertOnlyKnown names every missing key; onlyHint prints a pasteable list', () => {
  assertOnlyKnown(['a'], ['a', 'b'], 'row');
  assert.throws(() => assertOnlyKnown(['a', 'x', 'y'], ['a'], 'row'), /--only names no row: x, y/);
  assert.equal(onlyHint(['a', 'b']), '--only a,b');
  assert.equal(onlyHint([]), null);
  // The hint round-trips through the parser.
  assert.deepEqual(parseOnlyList(onlyHint(['a:1', 'b:2'])!.replace('--only ', '')), ['a:1', 'b:2']);
});
