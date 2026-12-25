import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildPlaceStructuredData,
  parsePlaceOpeningHoursSpecification,
  type PlaceAmenityJsonLdInput,
  type PlaceDetail,
} from '../place-details';

function makePlaceDetail(over: Partial<PlaceDetail> = {}): PlaceDetail {
  return {
    master_id: 'place-1',
    place_key: 'place-1',
    branch_group_key: 'group-1',
    geo_lat: null,
    geo_lng: null,
    geohash7: null,
    address: null,
    province_code: 'hcm',
    district_code: 'q1',
    price_min: null,
    price_max: null,
    price_tier: null,
    price_unit: null,
    opening_hours: null,
    phone: null,
    website: null,
    cuisine: null,
    star_rating: null,
    overture_confidence: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...over,
  };
}

describe('buildPlaceStructuredData SEO 2026 enrichments (#4758)', () => {
  it('emits starRating for Hotel and LodgingBusiness distinct from aggregateRating', () => {
    const hotel = buildPlaceStructuredData({
      name: 'Rex Hotel Saigon',
      categorySlug: 'hotels',
      canonicalUrl: 'https://rate.vn/hotels/rex-hotel-saigon',
      placeDetail: makePlaceDetail({ star_rating: 5 }),
      ratingValue: 4.4,
      ratingCount: 128,
    });
    assert.equal(hotel['@type'], 'Hotel');
    assert.deepEqual(hotel.starRating, {
      '@type': 'Rating',
      ratingValue: 5,
      bestRating: 5,
      worstRating: 1,
    });
    assert.deepEqual(hotel.aggregateRating, {
      '@type': 'AggregateRating',
      ratingValue: 4.4,
      ratingCount: 128,
      bestRating: 5,
      worstRating: 1,
    });

    const homestayFallback = buildPlaceStructuredData({
      name: 'Da Lat Pine Homestay',
      categorySlug: 'homestays',
      canonicalUrl: 'https://rate.vn/homestays/da-lat-pine-homestay',
      placeDetail: makePlaceDetail({ star_rating: null }),
      starRating: '3.5',
    });
    assert.equal(homestayFallback['@type'], 'LodgingBusiness');
    assert.deepEqual(homestayFallback.starRating, {
      '@type': 'Rating',
      ratingValue: 3.5,
      bestRating: 5,
      worstRating: 1,
    });

    const priorityHotel = buildPlaceStructuredData({
      name: 'Priority Hotel',
      categorySlug: 'hotels',
      canonicalUrl: 'https://rate.vn/hotels/priority-hotel',
      placeDetail: makePlaceDetail({ star_rating: 4 }),
      starRating: 2,
    });
    assert.deepEqual(priorityHotel.starRating, {
      '@type': 'Rating',
      ratingValue: 4,
      bestRating: 5,
      worstRating: 1,
    });

    const restaurant = buildPlaceStructuredData({
      name: 'Pho Hoa',
      categorySlug: 'restaurants',
      canonicalUrl: 'https://rate.vn/restaurants/pho-hoa',
      placeDetail: makePlaceDetail({ star_rating: 5 }),
      starRating: 5,
    });
    assert.equal('starRating' in restaurant, false);

    const invalidHotel = buildPlaceStructuredData({
      name: 'Invalid Stars Hotel',
      categorySlug: 'hotels',
      canonicalUrl: 'https://rate.vn/hotels/invalid-stars-hotel',
      placeDetail: makePlaceDetail({ star_rating: 0 }),
      starRating: 6,
    });
    assert.equal('starRating' in invalidHotel, false);
  });

  it('emits hasMap alongside geo whenever sanitized coordinates are present', () => {
    const withCoords = buildPlaceStructuredData({
      name: 'Ben Thanh Cafe',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/ben-thanh-cafe',
      placeDetail: makePlaceDetail({
        geo_lat: 10.7725,
        geo_lng: 106.698,
      }),
    });
    assert.deepEqual(withCoords.geo, {
      '@type': 'GeoCoordinates',
      latitude: 10.7725,
      longitude: 106.698,
    });
    assert.equal(
      withCoords.hasMap,
      'https://www.openstreetmap.org/?mlat=10.772500&mlon=106.698000#map=17/10.772500/106.698000'
    );

    const withoutCoords = buildPlaceStructuredData({
      name: 'No Coords Cafe',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/no-coords-cafe',
      placeDetail: makePlaceDetail({ geo_lat: 999, geo_lng: 106.698 }),
    });
    assert.equal('geo' in withoutCoords, false);
    assert.equal('hasMap' in withoutCoords, false);
  });

  it('emits bounded deduplicated amenityFeature nodes from place amenities', () => {
    const rawAmenities: PlaceAmenityJsonLdInput[] = [
      { key: 'wifi', label: 'Free Wi-Fi', available: true },
      { key: 'wifi_dup', label: 'free wi-fi', available: false },
      { key: 'pool', name: 'Swimming pool', value: true },
      { key: 'pets', label: 'Pets allowed', available: false },
      { key: 'bad', label: '   ', available: true },
      ...Array.from({ length: 30 }, (_, idx) => ({
        key: `extra_${idx}`,
        label: `Amenity ${idx + 1}`,
        available: idx % 2 === 0,
      })),
    ];

    const hotel = buildPlaceStructuredData({
      name: 'Grand Saigon Hotel',
      categorySlug: 'hotels',
      canonicalUrl: 'https://rate.vn/hotels/grand-saigon-hotel',
      placeDetail: makePlaceDetail(),
      amenities: rawAmenities,
    });
    const features = hotel.amenityFeature as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(features));
    assert.equal(features.length, 25);
    assert.deepEqual(features[0], {
      '@type': 'LocationFeatureSpecification',
      name: 'Free Wi-Fi',
      value: true,
    });
    assert.deepEqual(features[1], {
      '@type': 'LocationFeatureSpecification',
      name: 'Swimming pool',
      value: true,
    });
    assert.deepEqual(features[2], {
      '@type': 'LocationFeatureSpecification',
      name: 'Pets allowed',
      value: false,
    });
  });

  it('extends servesCuisine to cafes and falls back to bounded VND priceRange when price_tier is null', () => {
    const cafe = buildPlaceStructuredData({
      name: 'Workshop Coffee',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/workshop-coffee',
      placeDetail: makePlaceDetail({
        cuisine: 'Specialty Coffee & Bakery',
        price_tier: null,
        price_min: 55000,
        price_max: 120000,
      }),
    });
    assert.equal(cafe['@type'], 'CafeOrCoffeeShop');
    assert.equal(cafe.servesCuisine, 'Specialty Coffee & Bakery');
    assert.equal(cafe.priceRange, '55,000 - 120,000 VND');

    const singlePriceCafe = buildPlaceStructuredData({
      name: 'Single Price Cafe',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/single-price-cafe',
      placeDetail: makePlaceDetail({
        price_tier: null,
        price_min: 75000,
        price_max: null,
      }),
    });
    assert.equal(singlePriceCafe.priceRange, '75,000 VND');

    const tieredRestaurant = buildPlaceStructuredData({
      name: 'Tiered Restaurant',
      categorySlug: 'restaurants',
      canonicalUrl: 'https://rate.vn/restaurants/tiered-restaurant',
      placeDetail: makePlaceDetail({
        price_tier: '$$$',
        price_min: 200000,
        price_max: 500000,
      }),
    });
    assert.equal(tieredRestaurant.priceRange, '$$$');

    const outOfBoundsPrice = buildPlaceStructuredData({
      name: 'Overflow Price Cafe',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/overflow-price-cafe',
      placeDetail: makePlaceDetail({
        price_tier: null,
        price_min: 1e15,
        price_max: -500,
      }),
    });
    assert.equal('priceRange' in outOfBoundsPrice, false);

    // Non-LocalBusiness types (e.g. Residence, School) do not emit VND priceRange fallback.
    const residence = buildPlaceStructuredData({
      name: 'Vinhomes Grand Park',
      categorySlug: 'real-estate-projects',
      canonicalUrl: 'https://rate.vn/real-estate-projects/vinhomes-grand-park',
      placeDetail: makePlaceDetail({
        price_tier: null,
        price_min: 2_500_000_000,
        price_max: 6_000_000_000,
      }),
    });
    assert.equal(residence['@type'], 'Residence');
    assert.equal('priceRange' in residence, false);
  });

  it('parses structured openingHoursSpecification from OSM and Vietnamese strings with safe fallback', () => {
    assert.deepEqual(parsePlaceOpeningHoursSpecification('Mo-Fr 08:00-16:30'), [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
        opens: '08:00',
        closes: '16:30',
      },
    ]);

    assert.deepEqual(
      parsePlaceOpeningHoursSpecification(
        'Thứ 2: 10:00 - 22:00; Chủ nhật: Đóng cửa'
      ),
      [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: ['Monday'],
          opens: '10:00',
          closes: '22:00',
        },
      ]
    );

    assert.deepEqual(
      parsePlaceOpeningHoursSpecification(
        'T2 - T6: 7h30 - 17h30; T7 - CN: 08:00 - 21:00'
      ),
      [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
          opens: '07:30',
          closes: '17:30',
        },
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: ['Saturday', 'Sunday'],
          opens: '08:00',
          closes: '21:00',
        },
      ]
    );

    assert.deepEqual(parsePlaceOpeningHoursSpecification('07:00 - 22:00'), [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: [
          'Monday',
          'Tuesday',
          'Wednesday',
          'Thursday',
          'Friday',
          'Saturday',
          'Sunday',
        ],
        opens: '07:00',
        closes: '22:00',
      },
    ]);

    assert.deepEqual(parsePlaceOpeningHoursSpecification('24/7'), [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: [
          'Monday',
          'Tuesday',
          'Wednesday',
          'Thursday',
          'Friday',
          'Saturday',
          'Sunday',
        ],
        opens: '00:00',
        closes: '23:59',
      },
    ]);

    assert.deepEqual(
      parsePlaceOpeningHoursSpecification('By appointment only'),
      []
    );

    // Later day-specific closed or shorter-hours overrides replace earlier days.
    assert.deepEqual(
      parsePlaceOpeningHoursSpecification('Mo-Su 08:00-22:00; Su off'),
      [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: [
            'Monday',
            'Tuesday',
            'Wednesday',
            'Thursday',
            'Friday',
            'Saturday',
          ],
          opens: '08:00',
          closes: '22:00',
        },
      ]
    );

    assert.deepEqual(
      parsePlaceOpeningHoursSpecification('Mo-Fr 08:00-18:00; We 08:00-12:00'),
      [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: ['Monday', 'Tuesday', 'Thursday', 'Friday'],
          opens: '08:00',
          closes: '18:00',
        },
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: ['Wednesday'],
          opens: '08:00',
          closes: '12:00',
        },
      ]
    );

    // Consecutive non-overlapping segments for the same day set merge as split shifts.
    assert.deepEqual(
      parsePlaceOpeningHoursSpecification('10:00-14:00; 17:00-22:00'),
      [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: [
            'Monday',
            'Tuesday',
            'Wednesday',
            'Thursday',
            'Friday',
            'Saturday',
            'Sunday',
          ],
          opens: '10:00',
          closes: '14:00',
        },
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: [
            'Monday',
            'Tuesday',
            'Wednesday',
            'Thursday',
            'Friday',
            'Saturday',
            'Sunday',
          ],
          opens: '17:00',
          closes: '22:00',
        },
      ]
    );
    assert.deepEqual(
      parsePlaceOpeningHoursSpecification(
        'Thứ 2: 10:00-14:00; Thứ 2: 17:00-22:00'
      ),
      [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: ['Monday'],
          opens: '10:00',
          closes: '14:00',
        },
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: ['Monday'],
          opens: '17:00',
          closes: '22:00',
        },
      ]
    );

    // Vietnamese lead-ins ("Mở", "Mở cửa", "Từ") must not collide with OSM "mo"/"tu".
    const allWeek = [
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
      'Sunday',
    ];
    for (const dailyVi of [
      'Từ 8:00 - 22:00',
      'Từ 8h00 đến 22h00',
      'Mở 8:00 - 22:00',
      'Mở: 8:00 - 22:00',
      'Mở cửa: 08:00 - 22:00',
    ]) {
      assert.deepEqual(parsePlaceOpeningHoursSpecification(dailyVi), [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: allWeek,
          opens: '08:00',
          closes: '22:00',
        },
      ]);
    }
    assert.deepEqual(parsePlaceOpeningHoursSpecification('Mở 24/7'), [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: allWeek,
        opens: '00:00',
        closes: '23:59',
      },
    ]);
    assert.deepEqual(parsePlaceOpeningHoursSpecification('Mở cửa cả ngày'), [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: allWeek,
        opens: '00:00',
        closes: '23:59',
      },
    ]);
    assert.deepEqual(parsePlaceOpeningHoursSpecification('Mo 08:00-22:00'), [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: ['Monday'],
        opens: '08:00',
        closes: '22:00',
      },
    ]);
    assert.deepEqual(parsePlaceOpeningHoursSpecification('Tu 08:00-22:00'), [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: ['Tuesday'],
        opens: '08:00',
        closes: '22:00',
      },
    ]);
    assert.deepEqual(
      parsePlaceOpeningHoursSpecification('Thứ Tư: 08:00 - 17:00'),
      [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: ['Wednesday'],
          opens: '08:00',
          closes: '17:00',
        },
      ]
    );

    // Multi-line schedules separated by newlines parse cleanly.
    assert.deepEqual(
      parsePlaceOpeningHoursSpecification(
        'T2 - T6: 08:00 - 17:00\nT7: 08:00 - 12:00'
      ),
      [
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
          opens: '08:00',
          closes: '17:00',
        },
        {
          '@type': 'OpeningHoursSpecification',
          dayOfWeek: ['Saturday'],
          opens: '08:00',
          closes: '12:00',
        },
      ]
    );

    // Ambiguous bare interval after a day-scoped segment falls back to empty array.
    assert.deepEqual(
      parsePlaceOpeningHoursSpecification('T2 - T6: 08:00-12:00; 13:00-17:00'),
      []
    );

    // All-or-nothing: any unparseable segment falls back to empty array.
    assert.deepEqual(
      parsePlaceOpeningHoursSpecification(
        'T2 - T6: 08:00 - 17:00; T7: 8:00 AM - 12:00 PM'
      ),
      []
    );

    // Long 7-day split schedule (>200 chars, <=500 chars) parses untruncated via buildPlaceStructuredData.
    const longSevenDaySplit = [
      'Thứ 2: 10:00 - 14:00, 17:00 - 22:00',
      'Thứ 3: 10:00 - 14:00, 17:00 - 22:00',
      'Thứ 4: 10:00 - 14:00, 17:00 - 22:00',
      'Thứ 5: 10:00 - 14:00, 17:00 - 22:00',
      'Thứ 6: 10:00 - 14:00, 17:00 - 22:00',
      'Thứ 7: 10:00 - 14:00, 17:00 - 22:00',
      'Chủ nhật: 10:00 - 14:00, 17:00 - 22:00',
    ].join('; ');
    assert.ok(longSevenDaySplit.length > 200);
    const longSchedulePlace = buildPlaceStructuredData({
      name: 'Split Shift Bistro',
      categorySlug: 'restaurants',
      canonicalUrl: 'https://rate.vn/restaurants/split-shift-bistro',
      placeDetail: makePlaceDetail({ opening_hours: longSevenDaySplit }),
    });
    assert.deepEqual(longSchedulePlace.openingHoursSpecification, [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: [
          'Monday',
          'Tuesday',
          'Wednesday',
          'Thursday',
          'Friday',
          'Saturday',
          'Sunday',
        ],
        opens: '10:00',
        closes: '14:00',
      },
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: [
          'Monday',
          'Tuesday',
          'Wednesday',
          'Thursday',
          'Friday',
          'Saturday',
          'Sunday',
        ],
        opens: '17:00',
        closes: '22:00',
      },
    ]);

    // Over-cap (>500 chars) rejects cleanly instead of parsing a truncated string.
    const overCapHours = Array.from(
      { length: 20 },
      () => 'Thứ 2: 10:00 - 14:00, 17:00 - 22:00'
    ).join('; ');
    assert.ok(overCapHours.length > 500);
    assert.deepEqual(parsePlaceOpeningHoursSpecification(overCapHours), []);

    const unparseablePlace = buildPlaceStructuredData({
      name: 'Appointment Clinic',
      categorySlug: 'dental-clinics',
      canonicalUrl: 'https://rate.vn/dental-clinics/appointment-clinic',
      placeDetail: makePlaceDetail({
        opening_hours: 'By appointment only',
      }),
    });
    assert.equal(unparseablePlace.openingHours, 'By appointment only');
    assert.equal('openingHoursSpecification' in unparseablePlace, false);
  });

  it('normalizes 24:00 closing times to 23:59 consistently with always-open schedules (DOS/Rate#4769)', () => {
    assert.deepEqual(parsePlaceOpeningHoursSpecification('08:00-24:00'), [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: [
          'Monday',
          'Tuesday',
          'Wednesday',
          'Thursday',
          'Friday',
          'Saturday',
          'Sunday',
        ],
        opens: '08:00',
        closes: '23:59',
      },
    ]);
    assert.deepEqual(parsePlaceOpeningHoursSpecification('00:00-24:00'), [
      {
        '@type': 'OpeningHoursSpecification',
        dayOfWeek: [
          'Monday',
          'Tuesday',
          'Wednesday',
          'Thursday',
          'Friday',
          'Saturday',
          'Sunday',
        ],
        opens: '00:00',
        closes: '23:59',
      },
    ]);
    // 24:00 is still rejected as an opening time (allow24 is false for opens).
    assert.deepEqual(parsePlaceOpeningHoursSpecification('24:00-08:00'), []);
  });

  it('falls back to valid params.starRating when detail.star_rating is invalid non-null 0 (DOS/Rate#4769)', () => {
    const hotel = buildPlaceStructuredData({
      name: 'Saigon Harbor Hotel',
      categorySlug: 'hotels',
      canonicalUrl: 'https://rate.vn/hotels/saigon-harbor-hotel',
      placeDetail: makePlaceDetail({ star_rating: 0 }),
      starRating: 4,
    });
    assert.deepEqual(hotel.starRating, {
      '@type': 'Rating',
      ratingValue: 4,
      bestRating: 5,
      worstRating: 1,
    });

    // Out-of-range detail.star_rating (e.g. 9) also falls back cleanly to valid params.starRating.
    const homestay = buildPlaceStructuredData({
      name: 'Da Lat Pine Homestay',
      categorySlug: 'homestays',
      canonicalUrl: 'https://rate.vn/homestays/da-lat-pine-homestay',
      placeDetail: makePlaceDetail({ star_rating: 9 }),
      starRating: 3.5,
    });
    assert.deepEqual(homestay.starRating, {
      '@type': 'Rating',
      ratingValue: 3.5,
      bestRating: 5,
      worstRating: 1,
    });

    // Non-lodging schemas still omit starRating even when params.starRating is valid.
    const cafe = buildPlaceStructuredData({
      name: 'District 1 Roastery',
      categorySlug: 'cafes',
      canonicalUrl: 'https://rate.vn/cafes/district-1-roastery',
      placeDetail: makePlaceDetail({ star_rating: 0 }),
      starRating: 4,
    });
    assert.equal('starRating' in cafe, false);
  });
});
