import assert from 'node:assert/strict';
import type {
  ForwardItemRelation,
  ItemRelationsPayload,
  RelatedItemTargetSummary,
  RelationTypeCode,
} from '@repo/shared-data/rules';
import {
  buildProductNotesItemList,
  buildVerifiedReviewJsonLdNodes,
  fitDescription,
  fitTitle,
} from '../seo';
import {
  PLACE_TITLE_MAX_LENGTH,
  applyItemRelationsToStructuredDataNode,
  buildItemRelationStructuredDataLinks,
  buildOrganizationStructuredData,
  buildPlaceDescription,
  buildPlaceStructuredData,
  buildPlaceTitleCandidates,
  canonicalizeBranchSiblingHrefs,
  extractPlaceDisplayFacts,
  formatPlaceKindLabel,
  formatPlaceReferencePriceRange,
  resolveCardPricePair,
  type BranchItemLink,
  type PlaceBranchSibling,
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
  'CAFE YÊN - quán cà phê Long Biên, Hà Nội | Rate'
);
assert.equal(
  title({
    name: 'Adora Ben Thanh Hotel',
    categorySlug: 'hotels',
    districtCode: 'q1',
    provinceCode: 'hcm',
    locale: 'vi',
  }),
  'Adora Ben Thanh Hotel - khách sạn TP. Hồ Chí Minh | Rate',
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
  'Adora Ben Thanh Hotel - hotel in Ho Chi Minh City | Rate'
);
assert.equal(
  title({
    name: 'Gong Cha Vietnam 118 Hồ Tùng Mậu Q.1',
    categorySlug: 'cafes',
    districtCode: 'q1',
    provinceCode: 'hcm',
    locale: 'vi',
  }),
  'Gong Cha Vietnam 118 Hồ Tùng Mậu Q.1 - quán cà phê | Rate',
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
  ['Somewhere | Rate', 'Somewhere'],
  'no kind and no location keeps the bare name'
);
assert.equal(formatPlaceKindLabel('cafes', 'en'), 'cafe');
assert.equal(formatPlaceKindLabel('smartphones', 'vi'), null);

// --- #3636: street & district disambiguation keeps same-city/same-district place pairs distinct <= 60 chars ---
const placePairs3636: ReadonlyArray<
  readonly [string, TitleOptions, TitleOptions]
> = [
  [
    'FOSCO International School Q3 street disambiguation',
    {
      name: 'FOSCO International School',
      categorySlug: 'schools',
      districtCode: 'q3',
      provinceCode: 'hcm',
      address: '88/40 Đường Bà Huyện Thanh Quan, Quận 3',
      locale: 'vi',
    },
    {
      name: 'FOSCO International School',
      categorySlug: 'schools',
      districtCode: 'q3',
      provinceCode: 'hcm',
      address: '40 Bà Huyện Thanh Quan, Quận 3',
      locale: 'vi',
    },
  ],
  [
    'Trường Tiểu Học Phù Đổng null district vs Q7',
    {
      name: 'Trường Tiểu Học Phù Đổng',
      categorySlug: 'schools',
      districtCode: null,
      provinceCode: 'hcm',
      address: null,
      locale: 'vi',
    },
    {
      name: 'Trường Tiểu Học Phù Đổng',
      categorySlug: 'schools',
      districtCode: 'q7',
      provinceCode: 'hcm',
      address: '36B, Lâm Văn Bền, Quận 7',
      locale: 'vi',
    },
  ],
  [
    'Z Kids Preschool Long Biên street disambiguation',
    {
      name: 'Z Kids Preschool',
      categorySlug: 'schools',
      districtCode: null,
      provinceCode: 'hanoi',
      address: '17 Ngõ 103 Lý Sơn',
      locale: 'vi',
    },
    {
      name: 'Z Kids Preschool',
      categorySlug: 'schools',
      districtCode: 'long-bien',
      provinceCode: 'hanoi',
      address: '99/68 Ngõ 43 Lý Sơn, Quận Long Biên',
      locale: 'vi',
    },
  ],
  [
    'Bệnh viện K Hoàn Kiếm vs 43 Quán Sứ',
    {
      name: 'Bệnh viện K',
      categorySlug: 'hospitals-clinics',
      districtCode: 'hoan-kiem',
      provinceCode: 'hanoi',
      address: '43 Phố Quán Sứ, Hoàn Kiếm, Hà Nội',
      locale: 'vi',
    },
    {
      name: 'Bệnh viện K',
      categorySlug: 'hospitals-clinics',
      districtCode: 'q43',
      provinceCode: 'hanoi',
      address: '43 Quán Sứ, Hà Nội',
      locale: 'vi',
    },
  ],
  [
    'Bệnh viện Đa Khoa Quốc Tế Bắc Hà Long Biên street disambiguation',
    {
      name: 'Bệnh viện Đa Khoa Quốc Tế Bắc Hà',
      categorySlug: 'hospitals-clinics',
      districtCode: null,
      provinceCode: 'hanoi',
      address: '137 Đường Nguyễn Văn Cừ',
      locale: 'vi',
    },
    {
      name: 'Bệnh viện Đa Khoa Quốc Tế Bắc Hà',
      categorySlug: 'hospitals-clinics',
      districtCode: 'long-bien',
      provinceCode: 'hanoi',
      address: '136 Đường Nguyễn Văn Cừ, Quận Long Biên',
      locale: 'vi',
    },
  ],
  [
    'Regalia Gold Nha Trang null district vs Nha Trang',
    {
      name: 'Regalia Gold Nha Trang',
      categorySlug: 'hotels',
      districtCode: null,
      provinceCode: 'khanhhoa',
      locale: 'vi',
    },
    {
      name: 'Regalia Gold Nha Trang',
      categorySlug: 'hotels',
      districtCode: 'nha-trang',
      provinceCode: 'khanhhoa',
      locale: 'vi',
    },
  ],
  [
    'Khách sạn Regalia Gold Nha Trang full DB name null district vs Nha Trang',
    {
      name: 'Khách sạn Regalia Gold Nha Trang',
      categorySlug: 'hotels',
      districtCode: null,
      provinceCode: 'khanhhoa',
      address: '39-41 Nguyễn Thị Minh Khai',
      locale: 'vi',
    },
    {
      name: 'Khách sạn Regalia Gold Nha Trang',
      categorySlug: 'hotels',
      districtCode: 'nha-trang',
      provinceCode: 'khanhhoa',
      address:
        '39 - 41, Nguyễn Thị Minh Khai, Thành Phố Nha Trang, Khánh Hòa, Việt Nam',
      locale: 'vi',
    },
  ],
  [
    'StarCity Bayfront Nha Trang null district vs Nha Trang',
    {
      name: 'StarCity Bayfront Nha Trang',
      categorySlug: 'hotels',
      districtCode: null,
      provinceCode: 'khanhhoa',
      locale: 'vi',
    },
    {
      name: 'StarCity Bayfront Nha Trang',
      categorySlug: 'hotels',
      districtCode: 'nha-trang',
      provinceCode: 'khanhhoa',
      locale: 'vi',
    },
  ],
  [
    'Starcity Bayfront Nha Trang Hotel full DB name with shared address',
    {
      name: 'Starcity Bayfront Nha Trang Hotel',
      categorySlug: 'hotels',
      districtCode: null,
      provinceCode: 'khanhhoa',
      address: '72 - 74 Tran Phu Street, Loc Tho Ward',
      locale: 'vi',
    },
    {
      name: 'Starcity Bayfront Nha Trang Hotel',
      categorySlug: 'hotels',
      districtCode: 'nha-trang',
      provinceCode: 'khanhhoa',
      address: '72 - 74 Tran Phu Street, Loc Tho Ward',
      locale: 'vi',
    },
  ],
];

for (const [label, leftOpts, rightOpts] of placePairs3636) {
  const leftTitle = title(leftOpts);
  const rightTitle = title(rightOpts);
  assert.notEqual(
    leftTitle.toLowerCase(),
    rightTitle.toLowerCase(),
    `${label}: titles must be distinct (${leftTitle} vs ${rightTitle})`
  );
  assert.ok(
    leftTitle.length > 0 && leftTitle.length <= PLACE_TITLE_MAX_LENGTH,
    `${label} left <= 60 chars (${leftTitle.length}): ${leftTitle}`
  );
  assert.ok(
    rightTitle.length > 0 && rightTitle.length <= PLACE_TITLE_MAX_LENGTH,
    `${label} right <= 60 chars (${rightTitle.length}): ${rightTitle}`
  );
}

// Street already present in name or equal to district/province is not duplicated; control chars stripped.
assert.equal(
  title({
    name: 'Gong Cha Vietnam 118 Hồ Tùng Mậu Q.1',
    categorySlug: 'cafes',
    districtCode: 'q1',
    provinceCode: 'hcm',
    address: '118\u0000 Hồ Tùng Mậu, Quận 1, TP. Hồ Chí Minh',
    locale: 'vi',
  }),
  'Gong Cha Vietnam 118 Hồ Tùng Mậu Q.1 - quán cà phê | Rate'
);
assert.equal(
  title({
    name: 'CAFE YÊN',
    categorySlug: 'cafes',
    districtCode: 'long-bien',
    provinceCode: 'hanoi',
    address: 'Quận Long Biên, Hà Nội',
    locale: 'vi',
  }),
  'CAFE YÊN - quán cà phê Long Biên, Hà Nội | Rate'
);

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
  'CAFE YÊN: quán cà phê tại Long Biên, Hà Nội. Đạt 4,5/5 sao từ đánh giá thật, đã lọc đánh giá ảo, trên Rate.'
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
  'Cafe: cafe in District 1, Ho Chi Minh City. Rated 4.5/5 stars from real reviews with fake ones filtered out, on Rate.'
);
// --- #3473: 0 reviews never promises reviews, in every locale ---------------------------
for (const locale of ['vi', 'en'] as const) {
  for (const ratingCount of [0, null, undefined]) {
    const zero = buildPlaceDescription({
      name: 'Cafe',
      categorySlug: 'cafes',
      districtCode: 'q1',
      provinceCode: 'hcm',
      ratingStars: 4.5,
      ratingCount,
      locale,
    });
    assert.ok(
      !/đánh giá|review|recenz|hodnocen|\d\/5/i.test(
        zero.replace(/^[^.]*\.\s*/, '')
      ),
      `${locale}/${String(ratingCount)}: no review promise: ${zero}`
    );
    assert.ok(!/[\u2013\u2014]/.test(zero), `${locale}: no em or en dash`);
    assert.ok(zero.endsWith('Rate.'), zero);
  }
  const some = buildPlaceDescription({
    name: 'Cafe',
    categorySlug: 'cafes',
    districtCode: 'q1',
    provinceCode: 'hcm',
    ratingStars: 4.5,
    ratingCount: 3,
    locale,
  });
  assert.ok(
    /4[.,]5\/5/.test(some) && /đánh giá|review|recenz/i.test(some),
    some
  );
}
assert.equal(
  buildPlaceDescription({
    name: 'Cafe',
    categorySlug: 'cafes',
    districtCode: 'q1',
    provinceCode: 'hcm',
    ratingCount: 0,
    locale: 'en',
  }),
  'Cafe: cafe in District 1, Ho Chi Minh City. See the address and details on Rate.'
);
assert.ok(
  buildPlaceDescription({
    name: 'Cafe',
    categorySlug: 'cafes',
    districtCode: 'q1',
    provinceCode: 'vn',
    locale: 'en',
  }).startsWith('Cafe: cafe in District 1.'),
  'the country code vn is no region'
);
assert.equal(
  buildPlaceDescription({ name: 'X', categorySlug: 'unknown', locale: 'vi' }),
  'X. Xem địa chỉ và thông tin chi tiết trên Rate.'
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

// --- #2784: plain-record, own-property, and null-prototype guards --------
function toNullProto<T extends object>(obj: T): T {
  return Object.assign(
    Object.create(null) as Record<string, unknown>,
    obj
  ) as T;
}

function makeRelationItem(
  over: Pick<RelatedItemTargetSummary, 'id' | 'slug' | 'name' | 'category_slug'>
): RelatedItemTargetSummary {
  return {
    item_key: null,
    brand: null,
    category_name: null,
    entity_type: null,
    thumbnail: null,
    expert_rating: null,
    user_rating_weighted: null,
    rating_score: null,
    authentic_review_count: 0,
    ...over,
  };
}

function makeRelation(
  id: string,
  relationType: RelationTypeCode,
  forwardLabelEn: string,
  item: RelatedItemTargetSummary
): ForwardItemRelation {
  return {
    id,
    relation_type: relationType,
    forward_label_vi: forwardLabelEn,
    forward_label_en: forwardLabelEn,
    is_clickable_field: true,
    display_order: 1,
    role_label: null,
    phase_or_scope: null,
    is_primary: true,
    sort_order: 1,
    confidence: null,
    source_url: null,
    item,
  };
}

const fullPlaceDetail = detail({
  address: '12 Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
  province_code: 'hcm',
  district_code: 'q1',
  geo_lat: 10.7769,
  geo_lng: 106.7009,
  price_min: 120_000,
  price_max: 350_000,
  price_tier: '$$',
  price_unit: 'vnd_per_person',
  opening_hours: 'Mo-Su 07:00-22:00',
  phone: '+84 28 3823 6688',
  website: 'https://example.com/cafe',
  cuisine: 'Vietnamese Coffee',
  star_rating: 4,
});

const chainRelation = makeRelation(
  'rel-1',
  'part_of_chain',
  'Part of chain',
  makeRelationItem({
    id: '22222222-2222-4222-8222-222222222222',
    slug: 'highlands-coffee',
    name: 'Highlands Coffee',
    category_slug: 'chains',
  })
);

const developerRelation = makeRelation(
  'rel-2',
  'developed_by',
  'Developed by',
  makeRelationItem({
    id: '33333333-3333-4333-8333-333333333333',
    slug: 'vinhomes',
    name: 'Vinhomes',
    category_slug: 'real-estate-developers',
  })
);

const samplePayload: ItemRelationsPayload = {
  forward: [chainRelation, developerRelation],
  reverse: [],
  reverse_stats: [],
};

// 1. Array-shaped inputs, relations, and nested records are rejected/ignored.
assert.deepEqual(buildPlaceTitleCandidates([] as never), []);
assert.equal(buildPlaceDescription([] as never), '');
assert.equal(formatPlaceReferencePriceRange([] as never), null);
assert.deepEqual(resolveCardPricePair([] as never), {
  minPrice: 0,
  maxPrice: 0,
  fromPlace: false,
});
assert.deepEqual(
  resolveCardPricePair({
    masterMinPrice: 0,
    masterMaxPrice: 0,
    placeSummary: Object.assign([], {
      price_min: 150_000,
      price_max: 300_000,
    }) as never,
  }),
  { minPrice: 0, maxPrice: 0, fromPlace: false }
);

assert.deepEqual(extractPlaceDisplayFacts([] as never), {
  locationBadge: null,
  cleanAddress: null,
  cleanCuisine: null,
  cleanOpeningHours: null,
  safePhone: null,
  safeWebsite: null,
  coords: null,
  safeTier: null,
  safeStarRating: null,
  formattedPriceRange: null,
  safeWebsiteHost: null,
  hasPlaceFacts: false,
});
assert.deepEqual(
  extractPlaceDisplayFacts({
    placeDetail: Object.assign([], fullPlaceDetail) as never,
    branches: [Object.assign([], { master_id: 'b1' }) as never],
    categorySlug: 'restaurants',
    locale: 'en',
  }),
  {
    locationBadge: null,
    cleanAddress: null,
    cleanCuisine: null,
    cleanOpeningHours: null,
    safePhone: null,
    safeWebsite: null,
    coords: null,
    safeTier: null,
    safeStarRating: null,
    formattedPriceRange: null,
    safeWebsiteHost: null,
    hasPlaceFacts: false,
  }
);

assert.deepEqual(buildOrganizationStructuredData([] as never), {});
assert.deepEqual(buildPlaceStructuredData([] as never), {});
assert.deepEqual(
  buildPlaceStructuredData({
    name: 'Array Place',
    categorySlug: 'restaurants',
    canonicalUrl: 'https://rate.vn/restaurants/array-place',
    placeDetail: Object.assign([], fullPlaceDetail) as never,
  }),
  {
    '@type': 'Restaurant',
    name: 'Array Place',
    url: 'https://rate.vn/restaurants/array-place',
  }
);

assert.deepEqual(buildItemRelationStructuredDataLinks([] as never), {});
assert.deepEqual(
  buildItemRelationStructuredDataLinks({
    schemaType: 'CafeOrCoffeeShop',
    itemRelations: Object.assign([], { forward: [chainRelation] }) as never,
  }),
  {}
);
assert.deepEqual(
  buildItemRelationStructuredDataLinks({
    schemaType: 'CafeOrCoffeeShop',
    itemRelations: [
      Object.assign([], chainRelation) as never,
      {
        relation_type: 'part_of_chain',
        item: Object.assign([], chainRelation.item),
      } as never,
    ],
  }),
  {}
);
assert.deepEqual(
  applyItemRelationsToStructuredDataNode([] as never, samplePayload),
  {}
);

const validBranch: PlaceBranchSibling = {
  master_id: 'm1',
  slug: 'branch-old',
  name: 'Branch 1',
  href: '/cafes/branch-old',
  address: null,
  province_code: 'hcm',
  district_code: 'q1',
  price_min: null,
  price_max: null,
  price_tier: null,
  price_unit: null,
  rating_score: null,
  total_reviews: 0,
};
const validBranchLink: BranchItemLink = {
  item: { slug: 'branch-canonical' },
  variants: [{ id: 'm1', slug: 'branch-old', variant_key: 'flagship' }],
};
assert.deepEqual(
  canonicalizeBranchSiblingHrefs(
    [Object.assign([], validBranch) as never],
    new Map([['m1', validBranchLink]])
  ),
  []
);
assert.deepEqual(
  canonicalizeBranchSiblingHrefs(
    [validBranch],
    new Map([['m1', Object.assign([], validBranchLink) as never]])
  ),
  [validBranch]
);

// 2. Prototype-inherited properties are ignored cleanly.
assert.deepEqual(
  buildItemRelationStructuredDataLinks({
    schemaType: 'CafeOrCoffeeShop',
    itemRelations: Object.create({ forward: [chainRelation] }) as never,
  }),
  {}
);
assert.deepEqual(
  buildItemRelationStructuredDataLinks({
    schemaType: 'CafeOrCoffeeShop',
    itemRelations: [
      Object.create(chainRelation) as never,
      {
        relation_type: 'part_of_chain',
        item: Object.create(chainRelation.item),
      } as never,
    ],
  }),
  {}
);
assert.deepEqual(
  buildItemRelationStructuredDataLinks(
    Object.assign(
      Object.create({
        schemaType: 'CafeOrCoffeeShop',
        itemRelations: [chainRelation],
      }),
      {}
    ) as never
  ),
  {}
);
assert.deepEqual(
  buildItemRelationStructuredDataLinks({
    schemaType: 'Residence',
    itemRelations: [
      {
        id: 'rel-proto-slug',
        relation_type: 'developed_by',
        forward_label_vi: 'Phát triển bởi',
        forward_label_en: 'Developed by',
        forward_label_cs: 'Developer',
        sort_order: 1,
        item: Object.assign(
          Object.create({
            slug: 'evil-proto-slug',
            category_slug: 'real-estate-developers',
          }),
          { id: '999', name: 'Own Name Developer' }
        ),
      } as never,
    ],
  }),
  {
    additionalProperty: [
      {
        '@type': 'PropertyValue',
        propertyID: 'developed_by',
        name: 'Developer',
        value: 'Own Name Developer',
      },
    ],
  }
);

const protoNode = Object.create({
  '@type': 'Service',
  url: 'https://rate.vn/vps/proto',
}) as Record<string, unknown>;
assert.equal(
  'provider' in
    applyItemRelationsToStructuredDataNode(protoNode, [chainRelation]),
  false
);

const protoPlaceDetail = Object.create(fullPlaceDetail) as PlaceDetail;
assert.deepEqual(
  buildPlaceStructuredData({
    name: 'Proto Place',
    categorySlug: 'restaurants',
    canonicalUrl: 'https://rate.vn/restaurants/proto-place',
    placeDetail: protoPlaceDetail,
  }),
  {
    '@type': 'Restaurant',
    name: 'Proto Place',
    url: 'https://rate.vn/restaurants/proto-place',
  }
);
assert.equal(
  extractPlaceDisplayFacts({
    placeDetail: protoPlaceDetail,
    branches: [],
    categorySlug: 'restaurants',
    locale: 'en',
  }).hasPlaceFacts,
  false
);

assert.deepEqual(
  buildPlaceTitleCandidates(
    Object.assign(
      Object.create({
        categorySlug: 'cafes',
        districtCode: 'q1',
        provinceCode: 'hcm',
        locale: 'en',
      }),
      { name: 'Proto Cafe' }
    )
  ),
  ['Proto Cafe | Rate', 'Proto Cafe']
);
assert.equal(
  buildPlaceDescription(
    Object.assign(
      Object.create({
        categorySlug: 'cafes',
        districtCode: 'q1',
        provinceCode: 'hcm',
        ratingStars: 4.5,
        ratingCount: 10,
        locale: 'en',
      }),
      { name: 'Proto Cafe' }
    )
  ),
  'Proto Cafe. Xem địa chỉ và thông tin chi tiết trên Rate.'
);
assert.deepEqual(
  resolveCardPricePair(
    Object.assign(
      Object.create({ masterMinPrice: 500_000, masterMaxPrice: 900_000 }),
      {
        placeSummary: Object.create({ price_min: 100_000, price_max: 200_000 }),
      }
    ) as never
  ),
  { minPrice: 0, maxPrice: 0, fromPlace: false }
);
assert.deepEqual(
  buildOrganizationStructuredData(
    Object.assign(
      Object.create({
        officialWebsite: 'https://proto.example',
        telephone: '+84 28 3823 6688',
        headquarters: 'Proto HQ',
        foundingYear: 1995,
      }),
      {
        name: 'Own Org',
        canonicalUrl: 'https://rate.vn/banks/own-org',
      }
    )
  ),
  {
    '@type': 'Organization',
    name: 'Own Org',
    url: 'https://rate.vn/banks/own-org',
  }
);

const protoBranch = Object.create(validBranch) as PlaceBranchSibling;
assert.deepEqual(
  canonicalizeBranchSiblingHrefs(
    [protoBranch],
    new Map([['m1', validBranchLink]])
  ),
  [protoBranch]
);

// 3. Valid Object.create(null) records produce identical output to plain objects.
const nullProtoPlaceDetail = toNullProto(fullPlaceDetail);
const nullProtoPayload = toNullProto<ItemRelationsPayload>({
  forward: [
    toNullProto({
      ...chainRelation,
      item: toNullProto(chainRelation.item),
    }),
    toNullProto({
      ...developerRelation,
      item: toNullProto(developerRelation.item),
    }),
  ],
  reverse: [],
  reverse_stats: [],
});

const plainPlaceJsonLd = buildPlaceStructuredData({
  name: 'Highlands Đồng Khởi',
  categorySlug: 'restaurants',
  canonicalUrl: 'https://rate.vn/restaurants/highlands-dong-khoi',
  description: 'Cafe and restaurant',
  placeDetail: fullPlaceDetail,
  ratingValue: 4.4,
  ratingCount: 18,
  itemRelations: samplePayload,
});
const nullProtoPlaceJsonLd = buildPlaceStructuredData(
  toNullProto({
    name: 'Highlands Đồng Khởi',
    categorySlug: 'restaurants',
    canonicalUrl: 'https://rate.vn/restaurants/highlands-dong-khoi',
    description: 'Cafe and restaurant',
    placeDetail: nullProtoPlaceDetail,
    ratingValue: 4.4,
    ratingCount: 18,
    itemRelations: nullProtoPayload,
  })
);
assert.deepEqual(nullProtoPlaceJsonLd, plainPlaceJsonLd);
assert.equal(
  new URL(String(nullProtoPlaceJsonLd.sameAs)).hostname,
  'example.com'
);

const plainOrgJsonLd = buildOrganizationStructuredData({
  name: 'Vinhomes',
  canonicalUrl: 'https://rate.vn/real-estate-developers/vinhomes',
  officialWebsite: 'https://vinhomes.vn',
  telephone: '+84 24 3974 9999',
  foundingYear: 2008,
  headquarters: 'Hà Nội',
  ratingValue: 4.2,
  ratingCount: 10,
  itemRelations: samplePayload,
});
const nullProtoOrgJsonLd = buildOrganizationStructuredData(
  toNullProto({
    name: 'Vinhomes',
    canonicalUrl: 'https://rate.vn/real-estate-developers/vinhomes',
    officialWebsite: 'https://vinhomes.vn',
    telephone: '+84 24 3974 9999',
    foundingYear: 2008,
    headquarters: 'Hà Nội',
    ratingValue: 4.2,
    ratingCount: 10,
    itemRelations: nullProtoPayload,
  })
);
assert.deepEqual(nullProtoOrgJsonLd, plainOrgJsonLd);

const serviceRelation = makeRelation(
  'rel-svc',
  'issued_by',
  'Issued by',
  makeRelationItem({
    id: '44444444-4444-4444-8444-444444444444',
    slug: 'vpbank',
    name: 'VPBank',
    category_slug: 'banks',
  })
);
const plainServiceNode = {
  '@type': 'Service',
  name: 'VPBank Card',
  url: 'https://rate.vn/credit-cards/vpbank-card',
};
const nullProtoServiceNode = toNullProto(plainServiceNode);
assert.deepEqual(
  applyItemRelationsToStructuredDataNode(
    nullProtoServiceNode,
    toNullProto<ItemRelationsPayload>({
      forward: [
        toNullProto({
          ...serviceRelation,
          item: toNullProto(serviceRelation.item),
        }),
      ],
      reverse: [],
      reverse_stats: [],
    })
  ),
  applyItemRelationsToStructuredDataNode(plainServiceNode, [serviceRelation])
);
assert.deepEqual(
  applyItemRelationsToStructuredDataNode(nullProtoServiceNode, []),
  plainServiceNode
);

assert.deepEqual(
  extractPlaceDisplayFacts(
    toNullProto({
      placeDetail: nullProtoPlaceDetail,
      branches: [toNullProto(validBranch)],
      categorySlug: 'restaurants',
      locale: 'en',
    })
  ),
  extractPlaceDisplayFacts({
    placeDetail: fullPlaceDetail,
    branches: [validBranch],
    categorySlug: 'restaurants',
    locale: 'en',
  })
);
assert.deepEqual(
  resolveCardPricePair(
    toNullProto({
      masterMinPrice: 0,
      masterMaxPrice: 0,
      placeSummary: toNullProto({ price_min: 150_000, price_max: 300_000 }),
    })
  ),
  { minPrice: 150_000, maxPrice: 300_000, fromPlace: true }
);
assert.deepEqual(
  canonicalizeBranchSiblingHrefs(
    [toNullProto(validBranch)],
    new Map([
      [
        'm1',
        toNullProto({
          item: toNullProto(validBranchLink.item),
          variants: [toNullProto(validBranchLink.variants[0]!)],
        }),
      ],
    ])
  ),
  canonicalizeBranchSiblingHrefs(
    [validBranch],
    new Map([['m1', validBranchLink]])
  )
);

// --- #2989: Place & Organization JSON-LD support verified reviews and positive/negative notes ---
const samplePositiveNotes = buildProductNotesItemList([
  'Quiet seating',
  'Fast Wi-Fi',
]);
const sampleNegativeNotes = buildProductNotesItemList(['Limited parking']);
const sampleVerifiedReviews = buildVerifiedReviewJsonLdNodes([
  {
    include_in_rating: true,
    verdict: 'authentic',
    author_name: 'Linh Tran',
    rating_star: 5,
    comment: 'Consistent espresso and calm atmosphere.',
    writer_pros: ['Consistent espresso'],
    writer_cons: ['Limited parking'],
    created_at: '2026-11-10T08:00:00Z',
  },
]);
// DOS/Rate#4939: Schema.org forbids top-level positiveNotes/negativeNotes on
// LocalBusiness subtypes and Organization/BankOrCreditUnion; even if passed by
// untyped callers, they must be omitted while valid nested Review nodes stay intact.
const enrichedPlace = buildPlaceStructuredData({
  name: 'Cafe Yen',
  categorySlug: 'cafes',
  canonicalUrl: 'https://rate.vn/cafes/cafe-yen',
  positiveNotes: samplePositiveNotes,
  negativeNotes: sampleNegativeNotes,
  review: sampleVerifiedReviews,
} as Parameters<typeof buildPlaceStructuredData>[0]);
assert.equal('positiveNotes' in enrichedPlace, false);
assert.equal('negativeNotes' in enrichedPlace, false);
assert.deepEqual(enrichedPlace.review, sampleVerifiedReviews);
assert.ok(
  (enrichedPlace.review as ReadonlyArray<{ positiveNotes?: unknown }>)[0]!
    .positiveNotes
);

const enrichedOrg = buildOrganizationStructuredData({
  name: 'Vietcombank',
  canonicalUrl: 'https://rate.vn/banks/vietcombank',
  schemaType: 'BankOrCreditUnion',
  positiveNotes: samplePositiveNotes,
  negativeNotes: sampleNegativeNotes,
  review: sampleVerifiedReviews,
} as Parameters<typeof buildOrganizationStructuredData>[0]);
assert.equal('positiveNotes' in enrichedOrg, false);
assert.equal('negativeNotes' in enrichedOrg, false);
assert.deepEqual(enrichedOrg.review, sampleVerifiedReviews);
assert.ok(
  (enrichedOrg.review as ReadonlyArray<{ positiveNotes?: unknown }>)[0]!
    .positiveNotes
);

assert.deepEqual(
  buildPlaceStructuredData(
    toNullProto({
      name: 'Cafe Yen',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/cafe-yen',
      positiveNotes: toNullProto(samplePositiveNotes!),
      negativeNotes: toNullProto(sampleNegativeNotes!),
      review: [toNullProto(sampleVerifiedReviews[0]!)],
    }) as Parameters<typeof buildPlaceStructuredData>[0]
  ),
  enrichedPlace
);
assert.deepEqual(
  buildOrganizationStructuredData(
    toNullProto({
      name: 'Vietcombank',
      canonicalUrl: 'https://rate.vn/banks/vietcombank',
      schemaType: 'BankOrCreditUnion',
      positiveNotes: toNullProto(samplePositiveNotes!),
      negativeNotes: toNullProto(sampleNegativeNotes!),
      review: [toNullProto(sampleVerifiedReviews[0]!)],
    }) as Parameters<typeof buildOrganizationStructuredData>[0]
  ),
  enrichedOrg
);

// Out-of-range 10-point ratings, prototype-inherited notes/reviews, and throwing getters are dropped safely.
const pollutedNotes = Object.assign(
  Object.create({
    '@type': 'ItemList',
    itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Inherited' }],
  }),
  {}
);
const throwingPlaceInput = {
  name: 'Guarded Cafe',
  categorySlug: 'cafes',
  canonicalUrl: 'https://rate.vn/cafes/guarded-cafe',
  positiveNotes: pollutedNotes,
  review: [
    {
      '@type': 'Review',
      author: { '@type': 'Person', name: 'Bad Scale' },
      reviewRating: {
        '@type': 'Rating',
        ratingValue: 8.5,
        bestRating: 10,
        worstRating: 1,
      },
      reviewBody: 'Ten-point rating must never pass through',
    },
    Object.create(sampleVerifiedReviews[0]!),
  ],
} as Record<string, unknown>;
Object.defineProperty(throwingPlaceInput, 'negativeNotes', {
  enumerable: true,
  get() {
    throw new Error('boom-neg');
  },
});
const guardedPlace = buildPlaceStructuredData(throwingPlaceInput as never);
assert.equal('positiveNotes' in guardedPlace, false);
assert.equal('negativeNotes' in guardedPlace, false);
assert.equal('review' in guardedPlace, false);

console.log('✅ place-seo passed');
