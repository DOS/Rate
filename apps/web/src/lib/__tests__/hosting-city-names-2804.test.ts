import assert from 'node:assert/strict';
import { formatCustomFieldEntry } from '../custom-fields-display';
import { localizeVietnamCityNames } from '../vietnam-city-names';

// DOS/Rate#2804: a hosting provider card showed raw Vietnamese city names in cs.

// The stored values found on Production.
const stored: ReadonlyArray<readonly [string, string, string]> = [
  ['Hà Nội', 'Hanoi', 'Hanoj'],
  ['Hà Nội / TP.HCM', 'Hanoi / Ho Chi Minh City', 'Hanoj / Ho Či Minovo Město'],
  ['TP. Hồ Chí Minh', 'Ho Chi Minh City', 'Ho Či Minovo Město'],
  ['TP.HCM', 'Ho Chi Minh City', 'Ho Či Minovo Město'],
  ['Việt Nam', 'Vietnam', 'Vietnam'],
  ['Đà Nẵng', 'Da Nang', 'Da Nang'],
  ['Hưng Yên', 'Hung Yen', 'Hung Yen'],
  ['Bình Dương', 'Binh Duong', 'Binh Duong'],
];
for (const [vi, en, cs] of stored) {
  assert.equal(localizeVietnamCityNames(vi, 'vi'), vi);
  assert.equal(localizeVietnamCityNames(vi, 'en'), en);
  assert.equal(localizeVietnamCityNames(vi, 'cs'), cs);
}

// Every city field reads it: headquarters, headquarters city, datacenter list.
for (const key of ['headquarters', 'headquarters_city']) {
  assert.equal(
    formatCustomFieldEntry(key, 'TP. Hồ Chí Minh', 'vi')?.value,
    'TP. Hồ Chí Minh'
  );
  assert.equal(
    formatCustomFieldEntry(key, 'TP. Hồ Chí Minh', 'en')?.value,
    'Ho Chi Minh City'
  );
  const cs = formatCustomFieldEntry(key, 'TP. Hồ Chí Minh', 'cs');
  assert.equal(cs?.value, 'Ho Či Minovo Město');
  assert.equal(cs?.lang, undefined);
}
const list = ['Hà Nội', 'TP. Hồ Chí Minh', 'Bình Dương', 'Đà Nẵng'];
assert.equal(
  formatCustomFieldEntry('datacenter_locations', list, 'vi')?.value,
  'Hà Nội, TP. Hồ Chí Minh, Bình Dương, Đà Nẵng'
);
assert.equal(
  formatCustomFieldEntry('datacenter_locations', list, 'en')?.value,
  'Hanoi, Ho Chi Minh City, Binh Duong, Da Nang'
);
const csList = formatCustomFieldEntry('datacenter_locations', list, 'cs');
assert.equal(csList?.value, 'Hanoj, Ho Či Minovo Město, Binh Duong, Da Nang');
assert.equal(csList?.lang, undefined);

// A street address keeps its Vietnamese street and marks it, but the city reads.
const street = formatCustomFieldEntry(
  'headquarters',
  '12 Phố Duy Tân, Cầu Giấy, Hà Nội',
  'cs'
);
assert.equal(street?.value, '12 Phố Duy Tân, Cầu Giấy, Hanoj');
assert.equal(street?.lang, 'vi');

console.log('✅ hosting-city-names-2804 passed');
