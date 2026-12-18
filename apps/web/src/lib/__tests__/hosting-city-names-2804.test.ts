import assert from 'node:assert/strict';
import { formatCustomFieldEntry } from '../custom-fields-display';
import { localizeVietnamCityNames } from '../vietnam-city-names';

// DOS/Rate#2804: a hosting provider card showed raw Vietnamese city names in en.

// The stored values found on Production.
const stored: ReadonlyArray<readonly [string, string]> = [
  ['Hà Nội', 'Hanoi'],
  ['Hà Nội / TP.HCM', 'Hanoi / Ho Chi Minh City'],
  ['TP. Hồ Chí Minh', 'Ho Chi Minh City'],
  ['TP.HCM', 'Ho Chi Minh City'],
  ['Việt Nam', 'Vietnam'],
  ['Đà Nẵng', 'Da Nang'],
  ['Hưng Yên', 'Hung Yen'],
  ['Bình Dương', 'Binh Duong'],
];
for (const [vi, en] of stored) {
  assert.equal(localizeVietnamCityNames(vi, 'vi'), vi);
  assert.equal(localizeVietnamCityNames(vi, 'en'), en);
}

// Every city field reads it: headquarters, headquarters city, datacenter list.
for (const key of ['headquarters', 'headquarters_city']) {
  assert.equal(
    formatCustomFieldEntry(key, 'TP. Hồ Chí Minh', 'vi')?.value,
    'TP. Hồ Chí Minh'
  );
  const en = formatCustomFieldEntry(key, 'TP. Hồ Chí Minh', 'en');
  assert.equal(en?.value, 'Ho Chi Minh City');
  assert.equal(en?.lang, undefined);
}
const list = ['Hà Nội', 'TP. Hồ Chí Minh', 'Bình Dương', 'Đà Nẵng'];
assert.equal(
  formatCustomFieldEntry('datacenter_locations', list, 'vi')?.value,
  'Hà Nội, TP. Hồ Chí Minh, Bình Dương, Đà Nẵng'
);
const enList = formatCustomFieldEntry('datacenter_locations', list, 'en');
assert.equal(enList?.value, 'Hanoi, Ho Chi Minh City, Binh Duong, Da Nang');
assert.equal(enList?.lang, undefined);

// A street address keeps its Vietnamese street and marks it, but the city reads.
const street = formatCustomFieldEntry(
  'headquarters',
  '12 Phố Duy Tân, Cầu Giấy, Hà Nội',
  'en'
);
assert.equal(street?.value, '12 Phố Duy Tân, Cầu Giấy, Hanoi');
assert.equal(street?.lang, 'vi');

console.log('✅ hosting-city-names-2804 passed');
