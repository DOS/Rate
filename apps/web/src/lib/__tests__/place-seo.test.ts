import assert from 'node:assert/strict';
import { fitDescription, fitTitle } from '../seo';
import {
  PLACE_TITLE_MAX_LENGTH,
  buildOrganizationStructuredData,
  buildPlaceDescription,
  buildPlaceStructuredData,
  buildPlaceTitleCandidates,
  formatPlaceKindLabel,
  type PlaceDetail,
} from '../place-details';

function detail(over: Partial<PlaceDetail>): PlaceDetail {
  return {
    master_id: '11111111-1111-4111-8111-111111111111',
    place_key: 'vn:test',
    branch_group_key: 'test',
    geo_lat: null,
    geo_lng: null,
    geohash7: null,
    address: null,
    province_code: 'hanoi',
    district_code: 'long-bien',
    price_min: null,
    price_max: null,
    price_tier: null,
    price_unit: null,
    opening_hours: null,
    phone: null,
    website: null,
    cuisine: null,
    star_rating: null,
    overture_confidence: 0.9,
    created_at: '',
    updated_at: '',
    ...over,
  } as PlaceDetail;
}

type TitleOptions = Parameters<typeof buildPlaceTitleCandidates>[0];
const title = (o: TitleOptions) =>
  fitTitle(buildPlaceTitleCandidates(o), PLACE_TITLE_MAX_LENGTH, o.locale);

const address = (
  categorySlug: string,
  over: Partial<PlaceDetail>
): Record<string, unknown> =>
  buildPlaceStructuredData({
    name: 'Place',
    categorySlug,
    canonicalUrl: 'https://rate.vn/x/place',
    placeDetail: detail(over),
  }).address as Record<string, unknown>;

// --- #2253: titles say what the place is and where ---------------------
assert.equal(
  title({
    name: 'CAFE YÊN',
    categorySlug: 'cafes',
    districtCode: 'long-bien',
    provinceCode: 'hanoi',
    locale: 'vi',
  }),
  'CAFE YÊN - quán cà phê Long Biên, Hà Nội | Rate.vn'
);
assert.equal(
  title({
    name: 'Adora Ben Thanh Hotel',
    categorySlug: 'hotels',
    districtCode: 'q1',
    provinceCode: 'hcm',
    locale: 'vi',
  }),
  'Adora Ben Thanh Hotel - khách sạn TP. Hồ Chí Minh | Rate.vn',
  'the district gives way before the title passes 60 characters'
);
assert.equal(
  title({
    name: 'Adora Ben Thanh Hotel',
    categorySlug: 'hotels',
    districtCode: 'q1',
    provinceCode: 'hcm',
    locale: 'en',
  }),
  'Adora Ben Thanh Hotel - hotel in Ho Chi Minh City | Rate.vn'
);
assert.equal(
  title({
    name: 'Gong Cha Vietnam 118 Hồ Tùng Mậu Q.1',
    categorySlug: 'cafes',
    districtCode: 'q1',
    provinceCode: 'hcm',
    locale: 'vi',
  }),
  'Gong Cha Vietnam 118 Hồ Tùng Mậu Q.1 - quán cà phê | Rate.vn',
  'a long name keeps the kind and drops the location'
);
const veryLong = 'A'.repeat(70);
assert.equal(
  title({ name: veryLong, categorySlug: 'cafes', provinceCode: 'hanoi' }),
  `${'A'.repeat(PLACE_TITLE_MAX_LENGTH - 1)}…`,
  'a name past the limit is cut with an ellipsis'
);
assert.deepEqual(
  buildPlaceTitleCandidates({ name: 'Somewhere', categorySlug: 'unknown' }),
  ['Somewhere | Rate.vn', 'Somewhere'],
  'no kind and no location keeps the bare name'
);
assert.equal(formatPlaceKindLabel('cafes', 'cs'), 'kavárna');
assert.equal(formatPlaceKindLabel('smartphones', 'vi'), null);

// --- #2249: descriptions read as a place, not a store ------------------
const viDesc = buildPlaceDescription({
  name: 'CAFE YÊN',
  categorySlug: 'cafes',
  districtCode: 'long-bien',
  provinceCode: 'hanoi',
  ratingStars: 4.46,
  ratingCount: 12,
  locale: 'vi',
});
assert.equal(
  viDesc,
  'CAFE YÊN: quán cà phê tại Long Biên, Hà Nội. Đạt 4,5/5 sao từ đánh giá thật, đã lọc đánh giá ảo, trên Rate.vn.'
);
const noRating = buildPlaceDescription({
  name: 'Adora Ben Thanh Hotel',
  categorySlug: 'hotels',
  districtCode: 'q1',
  provinceCode: 'hcm',
  ratingStars: 4.8,
  ratingCount: 0,
  locale: 'vi',
});
assert.ok(!/4,8|4\.8/.test(noRating), 'no rating shown without reviews');
assert.ok(noRating.includes('Quận 1, TP. Hồ Chí Minh'));
for (const text of [viDesc, noRating]) {
  assert.ok(!/nơi bán|Independent|\(|(?<!đánh) giá/.test(text), text);
  assert.ok(!/\/10/.test(text), 'ratings are stars on a 5-star scale');
  assert.ok(fitDescription(text, 'vi') === text, 'fits a search result');
}
assert.equal(
  buildPlaceDescription({
    name: 'Cafe',
    categorySlug: 'cafes',
    districtCode: 'q1',
    provinceCode: 'hcm',
    ratingStars: 4.5,
    ratingCount: 3,
    locale: 'en',
  }),
  'Cafe: cafe in District 1, Ho Chi Minh City. Rated 4.5/5 stars from real reviews with fake ones filtered out, on Rate.vn.'
);
assert.ok(
  buildPlaceDescription({
    name: 'Kavárna',
    categorySlug: 'cafes',
    districtCode: 'q1',
    provinceCode: 'vn',
    locale: 'cs',
  }).startsWith('Kavárna: kavárna, Obvod 1.'),
  'the country code vn is no region'
);
assert.equal(
  buildPlaceDescription({ name: 'X', categorySlug: 'unknown', locale: 'vi' }),
  'X. Đọc đánh giá thật đã lọc đánh giá ảo, xem địa chỉ và thông tin chi tiết trên Rate.vn.'
);

// --- #2250: JSON-LD address holds names, not importer codes ------------
assert.deepEqual(
  address('cafes', { district_code: 'q1', province_code: 'hcm' }),
  {
    '@type': 'PostalAddress',
    addressLocality: 'Quận 1',
    addressRegion: 'TP. Hồ Chí Minh',
    addressCountry: 'VN',
  }
);
assert.deepEqual(
  address('cafes', { district_code: 'long-bien', province_code: 'hanoi' }),
  {
    '@type': 'PostalAddress',
    addressLocality: 'Long Biên',
    addressRegion: 'Hà Nội',
    addressCountry: 'VN',
  }
);
assert.deepEqual(
  address('homestays', { district_code: 'quan-4', province_code: 'vn' }),
  {
    '@type': 'PostalAddress',
    addressLocality: 'Quận 4',
    addressCountry: 'VN',
  },
  'vn is a country code: no addressRegion'
);
assert.deepEqual(
  address('real-estate-projects', {
    district_code: 'van-giang',
    province_code: 'hung-yen',
  }),
  {
    '@type': 'PostalAddress',
    addressLocality: 'Văn Giang',
    addressRegion: 'Hưng Yên',
    addressCountry: 'VN',
  }
);
assert.equal(
  address('hotels', {
    address: '12 Đồng Khởi, Quận 1, TP. Hồ Chí Minh',
    district_code: 'q1',
    province_code: 'hcm',
  }).streetAddress,
  '12 Đồng Khởi',
  'streetAddress keeps the street, not the district and city'
);
assert.equal(
  address('hotels', {
    address: '12 Đồng Khởi, Phường Bến Nghé, Quận 1',
    district_code: 'q1',
    province_code: 'hcm',
  }).streetAddress,
  '12 Đồng Khởi, Phường Bến Nghé',
  'a ward stays with the street'
);
assert.equal(
  address('hotels', {
    address: 'Quận 1',
    district_code: 'q1',
    province_code: 'hcm',
  }).streetAddress,
  'Quận 1',
  'an address that is only a district is not emptied'
);
for (const code of ['q1', 'hcm', 'hanoi', 'vn', 'long-bien']) {
  const a = address('cafes', { district_code: code, province_code: code });
  for (const key of ['addressLocality', 'addressRegion']) {
    assert.ok(
      !(typeof a[key] === 'string' && /^[a-z0-9-]+$/.test(a[key] as string)),
      `${key} is no raw code (${code})`
    );
  }
}

const bank = buildOrganizationStructuredData({
  name: 'BIDV',
  canonicalUrl: 'https://rate.vn/banks/bidv',
  headquarters: 'Số 194 Trần Quang Khải, Hoàn Kiếm, Hà Nội',
}).address as Record<string, unknown>;
assert.equal(bank.addressLocality, undefined);
assert.equal(bank.streetAddress, 'Số 194 Trần Quang Khải, Hoàn Kiếm, Hà Nội');

console.log('place seo: ok');
