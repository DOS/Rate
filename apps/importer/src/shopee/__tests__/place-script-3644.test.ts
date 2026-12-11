/**
 * DOS/Rate#3644: a place whose name is mostly, or whose address is partly, in a foreign
 * script is not published. Rate-Services' publish mirror skipped the #2534 gate and published
 * Japanese-named mytour masters and Overture POIs; the check is now one shared function.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { hasForeignScript, isMostlyNonLatinName, placeScriptBlockers } from '../place-province.js';
import { crawledPublishBlockers } from '../jobs/publish-masters.js';

const placeRow = {
  id: 'm-1',
  model_key: 'place:windsor:hcm-q5',
  slug: 'windsor-plaza-hcm-q5',
  name: 'Khách Sạn Windsor Plaza',
  brand: 'Windsor Plaza',
  status: 'draft',
  category_id: 'cat-hotels',
  entity_type: 'place',
  images: [],
  thumbnail: null,
  specifications: { category_slug: 'hotels' },
};
const detail = (over: Record<string, unknown> = {}) => ({
  place_key: 'place:windsor:hcm-q5',
  branch_group_key: 'windsor',
  province_code: 'hcm',
  address: '18 Sư Vạn Hạnh, An Đông, Hồ Chí Minh, Việt Nam',
  ...over,
});
const blockers = (name: string, over: Record<string, unknown> = {}) =>
  crawledPublishBlockers({ ...placeRow, name } as never, {
    categorySlug: 'hotels',
    placeDetail: detail(over),
  });

test('foreign script is found in CJK, Thai and Cyrillic text, not in Vietnamese or English', () => {
  assert.equal(hasForeignScript('国領町2-5-15, Quận Đống Đa'), true);
  assert.equal(hasForeignScript('みらい幼稚園'), true);
  assert.equal(hasForeignScript('โรงแรม'), true);
  assert.equal(hasForeignScript('Гостиница'), true);
  assert.equal(hasForeignScript('18 Sư Vạn Hạnh, Hồ Chí Minh'), false);
  assert.equal(hasForeignScript('Hotel Eastin Grand'), false);
  assert.equal(hasForeignScript(null), false);
});

test('a name is mostly non-Latin only when fewer than half of its letters are Latin', () => {
  assert.equal(isMostlyNonLatinName('ウィンザー・プラザ・ホテル'), true);
  assert.equal(isMostlyNonLatinName('リカバリーの学校 調布校 Hi'), true);
  assert.equal(isMostlyNonLatinName('リカバリーの学校 調布校 Chofu Recovery College'), false);
  assert.equal(isMostlyNonLatinName('Hotel 小川 Saigon'), false);
  assert.equal(isMostlyNonLatinName('Khách Sạn Mường Thanh'), false);
  assert.equal(isMostlyNonLatinName('12345'), false);
  assert.equal(isMostlyNonLatinName(null), false);
});

test('placeScriptBlockers reports a no-Latin name, a mostly-foreign name and a foreign address', () => {
  assert.deepEqual(placeScriptBlockers('Windsor Plaza Hotel', '18 Sư Vạn Hạnh, Hồ Chí Minh'), []);
  const noLatin = placeScriptBlockers('いからし歯科', 'Quận 1');
  assert.equal(noLatin.length, 1);
  assert.match(noLatin[0]!, /no Latin letters/);
  const mostly = placeScriptBlockers('ウィンザー・プラザ・ホテル Hi', 'Quận 1');
  assert.equal(mostly.length, 1);
  assert.match(mostly[0]!, /mostly non-Latin/);
  const address = placeScriptBlockers('Chofu Recovery College', '国領町2-5-15, Quận Đống Đa');
  assert.equal(address.length, 1);
  assert.match(address[0]!, /address .* foreign script/);
  assert.equal(placeScriptBlockers('いからし歯科', '五十嵐２の町8254, Quận 1').length, 2);
});

test('the publish predicate blocks a foreign-script address even with a Latin name', () => {
  const found = blockers('Chofu Recovery College', { address: '国領町2-5-15, Quận Đống Đa' });
  assert.ok(
    found.some(r => r.includes('foreign script')),
    found.join('|')
  );
});

test('the publish predicate blocks a mostly-Japanese name and passes a clean place', () => {
  const found = blockers('ウィンザー・プラザ・ホテル Hi');
  assert.ok(
    found.some(r => r.includes('mostly non-Latin')),
    found.join('|')
  );
  const clean = blockers('Khách Sạn Windsor Plaza');
  assert.ok(
    !clean.some(
      r => r.includes('Latin') || r.includes('foreign script') || r.includes('unresolved')
    ),
    clean.join('|')
  );
});

test('the publish predicate still blocks province vn, as before', () => {
  const found = blockers('Windsor Plaza Hotel', { province_code: 'vn' });
  assert.ok(
    found.some(r => r.includes('unresolved')),
    found.join('|')
  );
});

console.log('✅ place-script-3644 tests passed');
