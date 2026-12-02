import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import csMessages from '../../../locales/cs.json';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';
import { getSpecUiDictionary } from '../spec-localizer';

// DOS/Rate#2196: place and organization pages used store and device wording
// and printed the internal model key.
async function main() {
  const nodeModule = await import('node:module');
  const extMap = (
    nodeModule.default as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
  const { buildSpecGroups, filterSpecGroupsForCategory } =
    await import('../../components/compare/CompareWorkspace');
  const t = ((k: string) => k) as unknown as Parameters<
    typeof buildSpecGroups
  >[0];

  const rowIds = (category: string) =>
    filterSpecGroupsForCategory(buildSpecGroups(t, 'vi'), category).flatMap(
      (g) => g.rows.map((r) => r.id)
    );

  // Store rows stay for products and services, and go for places and
  // organizations.
  for (const retailRow of ['merchant_count', 'avail_msrp', 'daily_cost_2y']) {
    assert.ok(
      rowIds('smartphones').includes(retailRow),
      `${retailRow} must stay on smartphones`
    );
    for (const nonRetail of [
      'cafes',
      'gyms-fitness',
      'hotels',
      'chains',
      'real-estate-developers',
    ]) {
      assert.ok(
        !rowIds(nonRetail).includes(retailRow),
        `${retailRow} must not show on ${nonRetail}`
      );
    }
  }
  // The rating and reference price rows a place does have are kept.
  for (const kept of ['expert_rating', 'min_price']) {
    assert.ok(rowIds('cafes').includes(kept), `${kept} must stay on cafes`);
  }

  // The availability group heading of a place is its operating status.
  assert.equal(
    getSpecUiDictionary('vi', { nonRetail: true }).groups.availability,
    'Trạng thái hoạt động'
  );
  assert.equal(
    getSpecUiDictionary('en', { nonRetail: true }).groups.availability,
    'Operating status'
  );
  assert.equal(
    getSpecUiDictionary('cs', { nonRetail: true }).groups.availability,
    'Provozní stav'
  );
  assert.equal(
    getSpecUiDictionary('vi').groups.availability,
    'Phát hành & Giá niêm yết'
  );
  assert.equal(
    getSpecUiDictionary('vi', { nonRetail: true }).groups.display,
    getSpecUiDictionary('vi').groups.display
  );

  // Entity wording for "compare all" and the model key stays internal.
  for (const [lang, messages] of Object.entries({
    vi: viMessages,
    en: enMessages,
    cs: csMessages,
  })) {
    const pd = messages.productDetail as Record<string, string>;
    assert.match(pd.compareAllPeersPlacesBtn ?? '', /\{count/, lang);
    assert.match(pd.compareAllPeersOrgsBtn ?? '', /\{count/, lang);
    assert.ok(
      !/[–—]/.test(
        (pd.compareAllPeersPlacesBtn ?? '') + (pd.compareAllPeersOrgsBtn ?? '')
      ),
      lang
    );
  }
  assert.match(viMessages.productDetail.compareAllPeersPlacesBtn, /địa điểm/);
  assert.ok(!/máy/.test(viMessages.productDetail.compareAllPeersPlacesBtn));

  const pageSrc = readFileSync(
    new URL('../../app/[locale]/smartphones/[slug]/page.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    pageSrc.includes('{!isNonRetailEntity && (\n                <details')
  );
  assert.ok(pageSrc.includes("'compareAllPeersPlacesBtn'"));
  assert.ok(pageSrc.includes("'compareAllPeersOrgsBtn'"));
  assert.ok(pageSrc.includes(') : !isNonRetailEntity ? ('));

  const compareSrc = readFileSync(
    new URL('../../components/compare/CompareWorkspace.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(compareSrc.includes('{!isNonRetailCategory && ('));
  assert.ok(compareSrc.includes('...(isNonRetailCategory ? [] : radarRows)'));

  console.log('place-retail-wording tests passed');
}

void main();
