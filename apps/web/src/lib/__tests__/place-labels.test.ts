import assert from 'node:assert/strict';
import {
  buildPlaceDescription,
  buildPlaceStructuredData,
  buildPlaceTitleCandidates,
  formatPlaceBrandLabel,
  formatPlaceLocationBadge,
  formatPlaceLocationDisplay,
  formatVietnamDistrictLabel,
  formatVietnamProvinceLabel,
  isGenericPlaceBrandPlaceholder,
  sanitizePlaceAdminCode,
} from '../place-details';

// DOS/Rate#2195: importer codes without hyphens must print localized names.
assert.equal(formatVietnamProvinceLabel('hanoi', 'vi'), 'Hà Nội');
assert.equal(formatVietnamProvinceLabel('hanoi', 'en'), 'Hanoi');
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
assert.equal(formatPlaceBrandLabel('Starbucks', 'vi'), 'Starbucks');
assert.equal(formatPlaceBrandLabel(null, 'vi'), '');
assert.equal(formatPlaceBrandLabel(undefined), '');

// DOS/Rate#6920: generic standalone-place brand placeholders are recognized
// across locales and diacritic-stripped variants.
for (const generic of [
  'Independent',
  '  independent  ',
  'Độc lập',
  'doc lap',
  'Nezávislé',
  'nezavisle',
  '',
  '   ',
  null,
  undefined,
]) {
  assert.equal(
    isGenericPlaceBrandPlaceholder(generic),
    true,
    `Expected ${String(generic)} to be recognized as generic placeholder`
  );
}
for (const realBrand of [
  'InterContinental',
  'Muong Thanh',
  'Apple',
  'Starbucks',
]) {
  assert.equal(
    isGenericPlaceBrandPlaceholder(realBrand),
    false,
    `Expected ${realBrand} to be recognized as a real brand`
  );
}

// DOS/Rate#3748 (related to #3636): numbered Vietnam districts are strictly
// 1..12 (TP.HCM). Street-number parsing artifacts like `q43` from "43 Quan Su"
// must return null instead of polluting titles, badges, facets, or JSON-LD.
for (const locale of ['vi', 'en'] as const) {
  const prefix = locale === 'vi' ? 'Quận' : 'District';
  assert.equal(formatVietnamDistrictLabel('q1', locale), `${prefix} 1`);
  assert.equal(formatVietnamDistrictLabel('quan-1', locale), `${prefix} 1`);
  assert.equal(formatVietnamDistrictLabel('q12', locale), `${prefix} 12`);
  assert.equal(formatVietnamDistrictLabel('quan-12', locale), `${prefix} 12`);

  for (const invalid of [
    'q0',
    'q00',
    'q01',
    'quan-0',
    'q13',
    'quan-13',
    'q43',
    'quan-43',
    'quan--43',
    'q--43',
    'quan_43',
    'quan__43',
    'quan43',
    'q100',
  ]) {
    assert.equal(
      formatVietnamDistrictLabel(invalid, locale),
      null,
      `${invalid} (${locale}) must return null`
    );
    assert.equal(
      sanitizePlaceAdminCode(invalid),
      null,
      `sanitizePlaceAdminCode(${invalid}) must return null`
    );
  }
}

// Valid numbered districts and non-numbered admin slugs still pass sanitizePlaceAdminCode
for (const valid of [
  'q1',
  'q12',
  'quan-1',
  'quan-12',
  'ha-noi',
  'quang-nam',
  'phuong-43',
  'quy-nhon',
]) {
  assert.equal(
    sanitizePlaceAdminCode(valid),
    valid,
    `sanitizePlaceAdminCode(${valid}) must preserve valid admin code`
  );
}

assert.equal(formatPlaceLocationDisplay('q43', 'ha-noi', 'vi'), 'Hà Nội');
assert.equal(formatPlaceLocationDisplay('quan-43', 'ha-noi', 'en'), 'Hanoi');
assert.equal(formatPlaceLocationDisplay('q43', null, 'vi'), null);
assert.equal(formatPlaceLocationBadge('q43', null, 'vi'), null);
assert.equal(formatPlaceLocationBadge('q43', 'ha-noi', 'vi'), 'Hà Nội');
assert.equal(formatPlaceLocationBadge('q43', 'ha-noi'), 'Ha Noi');
assert.equal(formatPlaceLocationBadge('quan-43', null), null);

const bogusDistrictTitles = buildPlaceTitleCandidates({
  name: 'Phở Quán Sứ',
  categorySlug: 'restaurants',
  districtCode: 'q43',
  provinceCode: 'ha-noi',
  locale: 'vi',
});
assert.ok(bogusDistrictTitles.length > 0);
for (const title of bogusDistrictTitles) {
  assert.equal(
    /Quận 43|District 43|Obvod 43|Q43/i.test(title),
    false,
    `place title must not leak bogus district q43: ${title}`
  );
}

const bogusDistrictDesc = buildPlaceDescription({
  name: 'Phở Quán Sứ',
  categorySlug: 'restaurants',
  districtCode: 'quan-43',
  provinceCode: 'ha-noi',
  ratingStars: 4.6,
  ratingCount: 15,
  locale: 'en',
});
assert.equal(
  /District 43|Quận 43|Q43/i.test(bogusDistrictDesc),
  false,
  `place description must not leak bogus district quan-43: ${bogusDistrictDesc}`
);
assert.ok(bogusDistrictDesc.includes('Hanoi'));

const bogusDistrictLd = buildPlaceStructuredData({
  name: 'Phở Quán Sứ',
  categorySlug: 'restaurants',
  canonicalUrl: 'https://rate.vn/restaurants/pho-quan-su',
  placeDetail: {
    master_id: '00000000-0000-4000-8000-000000000001',
    place_key: 'vn:ha-noi:pho-quan-su',
    branch_group_key: 'pho-quan-su',
    geo_lat: 21.0285,
    geo_lng: 105.8442,
    geohash7: 'w7er234',
    address: '43 Quán Sứ, Hoàn Kiếm, Hà Nội',
    province_code: 'ha-noi',
    district_code: 'q43',
    price_min: 50_000,
    price_max: 80_000,
    price_tier: '$',
    price_unit: 'vnd_per_person',
    opening_hours: null,
    phone: null,
    website: null,
    cuisine: 'Vietnamese',
    star_rating: null,
    overture_confidence: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
});
const ldAddress = bogusDistrictLd.address as Record<string, unknown>;
assert.equal(ldAddress.addressLocality, undefined);
assert.equal(ldAddress.addressRegion, 'Hà Nội');

console.log('place-labels tests passed');
