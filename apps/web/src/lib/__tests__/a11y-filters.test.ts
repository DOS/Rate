import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sliderValueText } from '../slider-value-text';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';

// DOS/Rate#2302: the filter drawer takes focus once it is visible.
// DOS/Rate#2307: slider handles speak a unit and the result count is a live
// region.
const read = (rel: string) =>
  readFileSync(new URL(rel, import.meta.url), 'utf8');

assert.equal(sliderValueText(2, 'triệu đồng'), '2 triệu đồng');
assert.equal(sliderValueText(15), '15');

for (const m of [viMessages, enMessages, csMessages]) {
  const sidebar = (m.catalog as { sidebar: Record<string, string> }).sidebar;
  assert.ok(sidebar.priceMillionSpoken, 'spoken unit exists');
  assert.notEqual(sidebar.priceMillionSpoken, sidebar.priceMillionUnit);
}

const sidebar = read('../../app/[locale]/components/list-sidebar-one.tsx');
assert.match(sidebar, /from '@\/components\/ui\/sheet'/);
assert.match(sidebar, /<Sheet\b[\s\S]*side="left"/);
assert.match(sidebar, /aria-labelledby="filterSliderTitle"/);
assert.doesNotMatch(
  sidebar,
  /requestAnimationFrame\(focusDrawer\)/,
  'native <dialog> Sheet manages initial modal focus without rAF polling'
);
assert.doesNotMatch(
  sidebar,
  /role:\s*'dialog'|'aria-modal':\s*true/,
  'native <dialog> Sheet must not stamp manual role="dialog" or aria-modal'
);
assert.match(sidebar, /spokenUnit=\{t\('sidebar\.priceMillionSpoken'\)\}/);

const slider = read('../../app/[locale]/components/range-slider.tsx');
assert.match(slider, /ariaValueTextFormatterForHandle/);

const page = read('../../app/[locale]/smartphones/page.tsx');
const status = page.slice(
  page.indexOf('data-testid="catalog-results-status"') - 160
);
assert.match(status.slice(0, 260), /role="status"/);
assert.match(status.slice(0, 260), /aria-live="polite"/);

console.log('✅ a11y-filters passed');
