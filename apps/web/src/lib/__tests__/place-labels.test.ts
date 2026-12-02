import assert from 'node:assert/strict';
import {
  formatPlaceBrandLabel,
  formatPlaceLocationBadge,
  formatPlaceLocationDisplay,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
} from '../place-details';

// DOS/Rate#2195: importer codes without hyphens must print localized names.
assert.equal(formatVietnamProvinceLabel('hanoi', 'vi'), 'Hà Nội');
assert.equal(formatVietnamProvinceLabel('hanoi', 'en'), 'Hanoi');
assert.equal(formatVietnamProvinceLabel('hanoi', 'cs'), 'Hanoj');
assert.equal(formatVietnamProvinceLabel('hcm', 'vi'), 'TP. Hồ Chí Minh');
assert.equal(formatVietnamProvinceLabel('danang', 'vi'), 'Đà Nẵng');
assert.equal(formatVietnamProvinceLabel('danang', 'en'), 'Da Nang');
assert.equal(formatVietnamProvinceLabel('lamdong', 'vi'), 'Lâm Đồng');
assert.equal(
  formatVietnamProvinceLabel('bariavungtau', 'vi'),
  'Bà Rịa - Vũng Tàu'
);
assert.equal(formatVietnamProvinceLabel('quangnam', 'vi'), 'Quảng Nam');
assert.equal(formatVietnamProvinceLabel('hung-yen', 'vi'), 'Hưng Yên');
// `vn` is a country code, never a province.
assert.equal(formatVietnamProvinceLabel('vn', 'vi'), null);
assert.equal(formatPlaceLocationDisplay('ba-dinh', 'vn', 'vi'), 'Ba Đình');

assert.equal(formatVietnamDistrictLabel('q1', 'vi'), 'Quận 1');
assert.equal(formatVietnamDistrictLabel('q10', 'en'), 'District 10');
assert.equal(formatVietnamDistrictLabel('hoan-kiem', 'vi'), 'Hoàn Kiếm');
assert.equal(formatVietnamDistrictLabel('dalat', 'vi'), 'Đà Lạt');

// Locale-aware badge on the detail page and branch lists.
assert.equal(
  formatPlaceLocationBadge('hai-ba-trung', 'hanoi', 'vi'),
  'Hai Bà Trưng, Hà Nội'
);
assert.equal(
  formatPlaceLocationBadge('hai-ba-trung', 'hanoi', 'en'),
  'Hai Ba Trung, Hanoi'
);
assert.equal(
  formatPlaceLocationBadge('q1', 'hcm', 'vi'),
  'Quận 1, TP. Hồ Chí Minh'
);
// Without a locale the legacy humanized badge is unchanged.
assert.equal(
  formatPlaceLocationBadge('quan-1', 'ho-chi-minh'),
  'Quan 1, Ho Chi Minh'
);

// The stored `Independent` brand is localized; real brands pass through.
assert.equal(formatPlaceBrandLabel('Independent', 'vi'), 'Độc lập');
assert.equal(formatPlaceBrandLabel(' independent ', 'vi'), 'Độc lập');
assert.equal(formatPlaceBrandLabel('Independent', 'en'), 'Independent');
assert.equal(formatPlaceBrandLabel('Independent', 'cs'), 'Nezávislé');
assert.equal(formatPlaceBrandLabel('Starbucks', 'vi'), 'Starbucks');
assert.equal(formatPlaceBrandLabel(null, 'vi'), '');
assert.equal(formatPlaceBrandLabel(undefined), '');

console.log('place-labels tests passed');
