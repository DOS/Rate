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

const shellSrc = readFileSync(
  new URL('../CompareTrayBar.tsx', import.meta.url),
  'utf8'
);
const contentSrc = readFileSync(
  new URL('../CompareTrayBarContent.tsx', import.meta.url),
  'utf8'
);
assert.match(shellSrc, /role="status"/);
assert.match(shellSrc, /aria-live="polite"/);
assert.match(
  shellSrc,
  /lazy\s*\(\s*\(\)\s*=>\s*import\(\s*['"]\.\/CompareTrayBarContent['"]\s*\)\s*\)/
);
assert.doesNotMatch(shellSrc, /from\s+['"]@\/lib\/navigation['"]/);
assert.match(contentSrc, /role="region"/);
assert.match(contentSrc, /aria-label=\{t\('trayTitle'\)\}/);
assert.match(contentSrc, /<IntentLink\b/);
assert.doesNotMatch(contentSrc, /from\s+['"]@\/lib\/navigation['"]/);
assert.doesNotMatch(contentSrc, /<Link[\s>]/);
// #2303: the fixed tray pads the scroll area so focus is never hidden under it.
assert.match(contentSrc, /scroll-padding-bottom/);
// #3911: honor #rate-compare-tray skip-link hash if activated before lazy mount.
assert.match(
  contentSrc,
  /window\.location\.hash\s*===\s*`#\$\{COMPARE_TRAY_ID\}`/
);
assert.match(contentSrc, /trayRef\.current\?\.focus\(\)/);
assert.equal(COMPARE_TRAY_ID, 'rate-compare-tray');

const shell = readFileSync(
  new URL('../../../app/[locale]/components/page-shell.tsx', import.meta.url),
  'utf8'
);
assert.match(shell, /<CompareTraySkipLink label=\{tCompare\('trayJump'\)\}/);

console.log('✅ tray-a11y passed');
