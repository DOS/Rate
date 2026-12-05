import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describeTrayChange, COMPARE_TRAY_ID } from '../CompareTrayBar';
import type { CompareTrayItem } from '../compare-tray';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

// DOS/Rate#2304: the tray is a named region and says what changed.
const item = (slug: string, name: string) =>
  ({ slug, name, min_price: 0, thumbnail: null, brand: '' }) as CompareTrayItem;
const a = item('a', 'Alpha');
const b = item('b', 'Beta');

assert.deepEqual(describeTrayChange([], [a]), {
  key: 'trayAnnounceAdded',
  name: 'Alpha',
});
assert.deepEqual(describeTrayChange([a], [a, b]), {
  key: 'trayAnnounceAdded',
  name: 'Beta',
});
assert.deepEqual(describeTrayChange([a, b], [a]), {
  key: 'trayAnnounceRemoved',
  name: 'Beta',
});
assert.deepEqual(describeTrayChange([a, b], []), {
  key: 'trayAnnounceCleared',
  name: '',
});
assert.equal(describeTrayChange([a], [a]), null, 'no change, no message');
assert.equal(describeTrayChange([], []), null);

for (const [name, messages] of [
  ['vi', viMessages],
  ['en', enMessages],
  ['cs', csMessages],
] as const) {
  const c = messages.compare as Record<string, string>;
  for (const key of [
    'trayJump',
    'trayAnnounceAdded',
    'trayAnnounceRemoved',
    'trayAnnounceCleared',
  ]) {
    assert.ok(c[key], `${name} has compare.${key}`);
  }
  assert.match(c.trayAnnounceAdded!, /\{name\}/);
  assert.match(c.trayAnnounceAdded!, /\{count\}/);
}

const src = readFileSync(
  new URL('../CompareTrayBar.tsx', import.meta.url),
  'utf8'
);
assert.match(src, /role="region"/);
assert.match(src, /aria-label=\{t\('trayTitle'\)\}/);
assert.match(src, /role="status"/);
assert.match(src, /aria-live="polite"/);
// #2303: the fixed tray pads the scroll area so focus is never hidden under it.
assert.match(src, /scroll-padding-bottom/);
assert.equal(COMPARE_TRAY_ID, 'rate-compare-tray');

const shell = readFileSync(
  new URL('../../../app/[locale]/components/page-shell.tsx', import.meta.url),
  'utf8'
);
assert.match(shell, /<CompareTraySkipLink label=\{tCompare\('trayJump'\)\}/);

console.log('✅ tray-a11y passed');
