import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describeTrayChange, COMPARE_TRAY_ID } from '../CompareTrayBar';
import type { CompareTrayItem } from '../compare-tray';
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
// #2303, #6949: the fixed tray publishes --rate-compare-tray-offset instead of
// directly mutating scroll-padding-bottom so mobile dock clearance is preserved.
assert.match(contentSrc, /--rate-compare-tray-offset/);
assert.doesNotMatch(
  contentSrc,
  /(?:setProperty|removeProperty)\(\s*['"]scroll-padding-bottom['"]/
);
assert.match(
  contentSrc,
  /calc\(var\(--rate-mobile-dock-offset, 0px\) \+ \$\{trayClearancePx\}px\)/
);

const styleScss = readFileSync(
  new URL('../../../app/style/scss/style.scss', import.meta.url),
  'utf8'
);
assert.match(styleScss, /body\s*\{[\s\S]*?overflow-x:\s*clip\s*!important;/);
assert.doesNotMatch(styleScss, /body\s*\{[\s\S]*?overflow-x:\s*hidden\b/);

const customScss = readFileSync(
  new URL('../../../app/style/scss/_custom.scss', import.meta.url),
  'utf8'
);
assert.match(
  customScss,
  /scroll-padding-top:\s*calc\(5rem \+ var\(--rate-pdv-jump-clearance,\s*0px\)\)/
);
assert.match(
  customScss,
  /scroll-padding-bottom:\s*max\(\s*var\(--rate-mobile-dock-offset,\s*0px\),\s*var\(--rate-compare-tray-offset,\s*0px\),\s*env\(safe-area-inset-bottom,\s*0px\)\s*\)/
);
assert.doesNotMatch(customScss, /#main-content\s*\{[^}]*scroll-margin-top:/);
assert.match(customScss, /\.rate-island-fallback\s*\{\s*min-height:\s*100svh;/);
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
