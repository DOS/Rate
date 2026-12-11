/**
 * DOS/Rate#3636: 80 pairs of published pages shared an identical `<title>`. Two of the causes were
 * in the title builders, not the data: a long place name left no room for anything but the bare
 * name (two branches in two cities got one title), and a cut name lost the pack size, the volume
 * or the card tier that told two siblings apart.
 */
import assert from 'node:assert/strict';
import { MAX_TITLE_LENGTH, fitNamesTitle, fitTitle, shortenName } from '../seo';
import {
  PLACE_TITLE_MAX_LENGTH,
  buildPlaceTitleCandidates,
} from '../place-details';

function placeTitle(
  name: string,
  categorySlug: string,
  districtCode: string,
  provinceCode: string
): string {
  return fitTitle(
    buildPlaceTitleCandidates({
      name,
      categorySlug,
      districtCode,
      provinceCode,
      locale: 'vi',
    }),
    PLACE_TITLE_MAX_LENGTH,
    'vi'
  );
}

function testLongPlaceNameKeepsItsLocation() {
  const name = 'Phòng Khám Đa Khoa Việt Mỹ';
  const hanoi = placeTitle(name, 'hospitals-clinics', 'long-bien', 'hanoi');
  const hcm = placeTitle(name, 'hospitals-clinics', 'binh-thanh', 'hcm');
  assert.notEqual(hanoi, hcm, 'two cities, two titles');
  assert.ok(hanoi.length <= PLACE_TITLE_MAX_LENGTH, hanoi);
  assert.ok(hcm.length <= PLACE_TITLE_MAX_LENGTH, hcm);
  assert.ok(hanoi.startsWith(`${name} - `) && hanoi.endsWith(' | Rate.vn'));
  assert.match(hanoi, /Hà Nội/);
  assert.match(hcm, /Hồ Chí Minh/);

  // A name that leaves room keeps the longest form: kind, district and city.
  const short = placeTitle('Cafe Yen', 'cafes', 'long-bien', 'hanoi');
  assert.match(short, /^Cafe Yen - .+ \| Rate\.vn$/);
  assert.ok(short.length <= PLACE_TITLE_MAX_LENGTH, short);

  // The candidate list still ends with the bare name, and has no duplicate.
  const candidates = buildPlaceTitleCandidates({
    name,
    categorySlug: 'hospitals-clinics',
    districtCode: 'long-bien',
    provinceCode: 'hanoi',
    locale: 'vi',
  });
  assert.equal(candidates[candidates.length - 1], name);
  assert.equal(new Set(candidates).size, candidates.length);

  // No location: nothing is invented, and the kind-only form is still offered first.
  const bare = buildPlaceTitleCandidates({
    name,
    categorySlug: 'hospitals-clinics',
    locale: 'vi',
  });
  assert.deepEqual(bare, [
    `${name} - bệnh viện và phòng khám | Rate.vn`,
    `${name} | Rate.vn`,
    name,
  ]);

  // A place with no kind keeps its bare-name title, with or without a location: the new forms
  // are for a place that has a kind.
  for (const cat of [null, 'zzz-unknown']) {
    assert.deepEqual(
      buildPlaceTitleCandidates({
        name: 'Cafe Yen',
        categorySlug: cat,
        districtCode: 'long-bien',
        provinceCode: 'hanoi',
        locale: 'vi',
      }),
      ['Cafe Yen | Rate.vn', 'Cafe Yen']
    );
  }

  // The order is pinned: a name that fits with its kind and city keeps that title, and the
  // kind-only form (offered before the new location forms) still wins when it fits.
  const midName = 'X'.repeat(33);
  const mid = placeTitle(midName, 'cafes', 'long-bien', 'hanoi');
  assert.equal(mid, `${midName} - quán cà phê | Rate.vn`);

  // English keeps its own joiner for the kind forms; the new forms use " - ".
  const en = buildPlaceTitleCandidates({
    name,
    categorySlug: 'hospitals-clinics',
    districtCode: 'long-bien',
    provinceCode: 'hanoi',
    locale: 'en',
  });
  assert.equal(new Set(en).size, en.length);
  assert.equal(en[en.length - 1], name);
}

function testPackSizeSurvivesTheCut() {
  const one = shortenName(
    'Damode DMAXX thức uống bổ sung vitamin năng lượng không đường 1 gói',
    MAX_TITLE_LENGTH
  );
  const three = shortenName(
    'Damode DMAXX thức uống bổ sung vitamin năng lượng không đường 3 gói',
    MAX_TITLE_LENGTH
  );
  assert.notEqual(one, three);
  assert.ok(one.endsWith('… 1 gói'), one);
  assert.ok(three.endsWith('… 3 gói'), three);
  assert.ok(one.length <= MAX_TITLE_LENGTH && three.length <= MAX_TITLE_LENGTH);

  // Volume and weight stay; the network tag "5G" is not a weight.
  const ml = shortenName(
    'Selsun Dầu gội chống gàu sạch gàu & hết ngứa da và dưỡng tóc 100ml',
    40
  );
  assert.ok(ml.endsWith('… 100ml') && ml.length <= 40, ml);
  const grams = shortenName(
    'Sữa rửa mặt kiểm soát nhờn ngăn ngừa mụn dạng gel dịu nhẹ 250g',
    40
  );
  assert.ok(grams.endsWith('… 250g') && grams.length <= 40, grams);
  const phone = shortenName(
    'Xiaomi Redmi Note 14 Pro Plus Extra Long Marketing Name Words 5G',
    40
  );
  assert.ok(!/… 5G$/.test(phone), phone);

  // A number that is not a pack count stays part of the name.
  assert.equal(shortenName('Apple iPhone 16', 65), 'Apple iPhone 16');
  const watch = shortenName(
    'Apple Watch Ultra 2 Titanium Case Alpine Loop Large Edition 64GB 49mm',
    40
  );
  assert.ok(watch.endsWith('… 64GB 49mm'), watch);
}

function testVersusTitlesOfSiblingsDiffer() {
  const acnes = 'Acnes Phim Thấm Dầu Oil Remover Film 50 Tờ';
  const selsun = (size: string) =>
    `Selsun Dầu gội chống gàu sạch gàu & hết ngứa da ${size}`;
  const a = fitNamesTitle([acnes, selsun('100ml')], MAX_TITLE_LENGTH, 'vi');
  const b = fitNamesTitle([acnes, selsun('50ml')], MAX_TITLE_LENGTH, 'vi');
  assert.notEqual(a, b);
  assert.ok(a.endsWith('100ml') && b.endsWith('50ml'), `${a} | ${b}`);
  assert.ok(a.length <= MAX_TITLE_LENGTH && b.length <= MAX_TITLE_LENGTH);

  const msb = 'MSB Thẻ tín dụng Mastercard mDigi';
  const bidv = 'Thẻ tín dụng BIDV Visa Easy Thẻ chính';
  const ocbWorld = 'OCB Thẻ tín dụng Mastercard World 2in1';
  const ocbLife = 'OCB Thẻ tín dụng Mastercard Lifestyle';
  const titles = [
    [msb, ocbWorld],
    [msb, ocbLife],
    [bidv, ocbWorld],
    [bidv, ocbLife],
  ].map((names) => fitNamesTitle(names, MAX_TITLE_LENGTH, 'vi'));
  assert.equal(new Set(titles).size, titles.length, titles.join('\n'));
  for (const t of titles) assert.ok(t.length <= MAX_TITLE_LENGTH, t);
  assert.match(titles[0]!, /OCB Mastercard World 2in1$/);
  assert.match(titles[1]!, /OCB .*Lifestyle$/);
  assert.match(titles[0]!, /^MSB /);

  // A credit card and a debit card of one issuer never read alike.
  const debit = 'OCB Thẻ ghi nợ Mastercard World 2in1';
  const pairs = [
    [ocbWorld, debit],
    [msb, ocbWorld],
    [msb, debit],
  ].map((names) => fitNamesTitle(names, MAX_TITLE_LENGTH, 'vi'));
  assert.equal(new Set(pairs).size, pairs.length, pairs.join('\n'));
  const sameIssuer = pairs[0] ?? '';
  assert.ok(!/^(.+) vs \1$/.test(sameIssuer), sameIssuer);
  assert.match(sameIssuer, /ghi nợ/);

  // Names that already fit are never rewritten.
  assert.equal(
    fitNamesTitle(['OCB Thẻ tín dụng Visa', 'MSB Thẻ tín dụng Visa'], 65, 'vi'),
    'OCB Thẻ tín dụng Visa vs MSB Thẻ tín dụng Visa'
  );
}

testLongPlaceNameKeepsItsLocation();
testPackSizeSurvivesTheCut();
testVersusTitlesOfSiblingsDiffer();
console.log('✅ unique titles suite passed (DOS/Rate#3636)');
