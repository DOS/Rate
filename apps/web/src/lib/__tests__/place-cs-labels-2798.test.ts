import assert from 'node:assert/strict';
import { formatCustomFieldEntry } from '../custom-fields-display';
import {
  formatPlaceBrandLabel,
  formatPlaceLocationBadge,
  formatPlaceLocationDisplay,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
} from '../place-details';
import { localizeVietnamCityNames } from '../vietnam-city-names';

// DOS/Rate#2798: the Czech locale showed the English city and raw district names.

// Province: Ho Chi Minh City has a Czech name in every spelling the importer writes.
for (const code of [
  'ho-chi-minh',
  'tp-ho-chi-minh',
  'tp-hcm',
  'tphcm',
  'hcm',
]) {
  assert.equal(formatVietnamProvinceLabel(code, 'vi'), 'TP. Hồ Chí Minh');
  assert.equal(formatVietnamProvinceLabel(code, 'en'), 'Ho Chi Minh City');
  assert.equal(formatVietnamProvinceLabel(code, 'cs'), 'Ho Či Minovo Město');
}
// Hanoi keeps its Czech name for the short code too.
for (const code of ['ha-noi', 'hanoi', 'hn']) {
  assert.equal(formatVietnamProvinceLabel(code, 'cs'), 'Hanoj');
  assert.equal(formatVietnamProvinceLabel(code, 'en'), 'Hanoi');
}
assert.equal(formatVietnamProvinceLabel('da-nang', 'cs'), 'Da Nang');
// A province with no Czech name falls back to the English one.
assert.equal(formatVietnamProvinceLabel('lam-dong', 'cs'), 'Lam Dong');

// District: cs names the unit for every district, en and vi keep their rule.
assert.equal(formatVietnamDistrictLabel('q1', 'cs'), 'Obvod 1');
assert.equal(formatVietnamDistrictLabel('ba-dinh', 'cs'), 'Obvod Ba Dinh');
assert.equal(formatVietnamDistrictLabel('hoan-kiem', 'cs'), 'Obvod Hoan Kiem');
assert.equal(formatVietnamDistrictLabel('phu-nhuan', 'cs'), 'Obvod Phu Nhuan');
assert.equal(formatVietnamDistrictLabel('thu-duc', 'cs'), 'Město Thu Duc');
assert.equal(formatVietnamDistrictLabel('q1', 'en'), 'District 1');
assert.equal(formatVietnamDistrictLabel('ba-dinh', 'en'), 'Ba Dinh');
assert.equal(formatVietnamDistrictLabel('thu-duc', 'en'), 'Thu Duc City');
assert.equal(formatVietnamDistrictLabel('ba-dinh', 'vi'), 'Ba Đình');
assert.equal(formatVietnamDistrictLabel('thu-duc', 'vi'), 'TP. Thủ Đức');

// Location line and badge (card, meta title and description read these).
assert.equal(
  formatPlaceLocationDisplay('q7', 'ho-chi-minh', 'cs'),
  'Obvod 7, Ho Či Minovo Město'
);
assert.equal(
  formatPlaceLocationDisplay('ba-dinh', 'ha-noi', 'cs'),
  'Obvod Ba Dinh, Hanoj'
);
assert.equal(
  formatPlaceLocationBadge('thu-duc', 'ho-chi-minh', 'cs'),
  'Město Thu Duc, Ho Či Minovo Město'
);
assert.equal(
  formatPlaceLocationDisplay('q7', 'ho-chi-minh', 'en'),
  'District 7, Ho Chi Minh City'
);
assert.equal(
  formatPlaceLocationDisplay('q7', 'ho-chi-minh', 'vi'),
  'Quận 7, TP. Hồ Chí Minh'
);
for (const locale of ['vi', 'en', 'cs']) {
  const line = formatPlaceLocationDisplay('q7', 'ho-chi-minh', locale) ?? '';
  if (locale === 'cs') assert.ok(!/Ho Chi Minh City|District/.test(line));
}

// Brand: the stored `Independent` is localized and every other brand is kept.
assert.equal(formatPlaceBrandLabel('Independent', 'vi'), 'Độc lập');
assert.equal(formatPlaceBrandLabel('Independent', 'en'), 'Independent');
assert.equal(formatPlaceBrandLabel('Independent', 'cs'), 'Nezávislé');
assert.equal(formatPlaceBrandLabel('independent', 'cs'), 'Nezávislé');
assert.equal(formatPlaceBrandLabel('Cộng Cà Phê', 'cs'), 'Cộng Cà Phê');

// City names inside a stored free-text field.
assert.equal(
  localizeVietnamCityNames('Hà Nội / TP.HCM', 'vi'),
  'Hà Nội / TP.HCM'
);
assert.equal(
  localizeVietnamCityNames('Hà Nội / TP.HCM', 'en'),
  'Hanoi / Ho Chi Minh City'
);
assert.equal(
  localizeVietnamCityNames('Hà Nội / TP.HCM', 'cs'),
  'Hanoj / Ho Či Minovo Město'
);
assert.equal(
  localizeVietnamCityNames('TP. Hồ Chí Minh, Đà Nẵng', 'cs'),
  'Ho Či Minovo Město, Da Nang'
);
assert.equal(localizeVietnamCityNames('Singapore', 'cs'), 'Singapore');
assert.equal(localizeVietnamCityNames('', 'cs'), '');

// The hosting spec row reads it, with no Vietnamese language mark left behind.
const csRow = formatCustomFieldEntry(
  'datacenter_location',
  'Hà Nội / TP.HCM',
  'cs'
);
assert.equal(csRow?.value, 'Hanoj / Ho Či Minovo Město');
assert.equal(csRow?.lang, undefined);
assert.equal(
  formatCustomFieldEntry('datacenter_location', 'Hà Nội / TP.HCM', 'en')?.value,
  'Hanoi / Ho Chi Minh City'
);
const viRow = formatCustomFieldEntry(
  'datacenter_location',
  'Hà Nội / TP.HCM',
  'vi'
);
assert.equal(viRow?.value, 'Hà Nội / TP.HCM');

console.log('✅ place-cs-labels-2798 passed');
