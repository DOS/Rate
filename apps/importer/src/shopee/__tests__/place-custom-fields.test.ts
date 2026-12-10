import assert from 'node:assert/strict';
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import { describe, it } from 'node:test';
import { CustomFieldsSchema, ProductSpecificationsSchema } from '@repo/shared-data';
import { ProductNormalizer, extractPlaceCustomFields } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';

function makePlaceInput(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    itemId: 'place-2325-1',
    shopId: 'place-directory',
    url: 'https://rate.vn/place/sample',
    title: 'Sample Place',
    priceMin: 0,
    priceMax: 0,
    currency: 'VND',
    historicalSold: 0,
    ratingStar: 0,
    ratingCount: 0,
    images: [],
    models: [],
    attributes: [],
    shop: {
      shopId: 'place-directory',
      name: 'Place Directory',
      isMall: false,
    },
    reviews: [],
    pricesOnly: true,
    ...overrides,
  };
}

describe('extractPlaceCustomFields (DOS/Rate#2325)', () => {
  it('extracts deterministic Wave E4 restaurants custom_fields from title and description', () => {
    const cases: Array<[string, string | undefined, Record<string, string | number | boolean>]> = [
      [
        'Nhà hàng Phở Thìn - Bờ Hồ',
        'Phục vụ phở bò truyền thống gọi món, không gian máy lạnh, có chỗ đỗ xe ô tô',
        {
          cuisine_type: 'vietnamese',
          service_style: 'a_la_carte',
          amenities: 'Air conditioning, Parking',
        },
      ],
      [
        'Buffet Hải Sản Biển Đông',
        'Phòng VIP riêng tư, ngoài trời rooftop, giao hàng tận nơi, wifi miễn phí',
        {
          cuisine_type: 'seafood',
          service_style: 'buffet',
          amenities: 'Private room, Outdoor seating, Delivery, Wi-Fi',
        },
      ],
      [
        'Sushi Hokkaido Sachi - Omakase Nhật Bản',
        'Japanese cuisine, private room, parking',
        {
          cuisine_type: 'japanese',
          service_style: 'omakase',
          amenities: 'Private room, Parking',
        },
      ],
      [
        'Quán Chay An Lạc - Buffet Chay',
        'Thực đơn thuần chay và Halal, không gluten, phòng lạnh',
        {
          cuisine_type: 'vegetarian',
          service_style: 'buffet',
          dietary_options: 'Vegetarian, Vegan, Halal, Gluten-free',
          amenities: 'Air conditioning',
        },
      ],
      [
        'Gogi House - Nướng Hàn Quốc BBQ',
        undefined,
        {
          cuisine_type: 'korean',
        },
      ],
      [
        'Pizza 4P’s - Italian Pizza & Pasta Fine Dining',
        undefined,
        {
          cuisine_type: 'italian',
          service_style: 'fine_dining',
        },
      ],
      [
        'Nhà hàng Lẩu Thái Tom Yum',
        'Món Thái chua cay, quán có bãi xe',
        {
          cuisine_type: 'thai',
          amenities: 'Parking',
        },
      ],
      [
        'El Gaucho Steakhouse - Bít Tết',
        undefined,
        {
          cuisine_type: 'western_steak',
        },
      ],
    ];

    for (const [title, description, expected] of cases) {
      assert.deepEqual(
        extractPlaceCustomFields('restaurants', title, description),
        expected,
        title
      );
      assert.deepEqual(
        extractPlaceCustomFields(
          'restaurants',
          title.normalize('NFD'),
          description?.normalize('NFD')
        ),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }
  });

  it('extracts deterministic Wave E4 cafes custom_fields with boolean and negation guards', () => {
    const cases: Array<[string, string | undefined, Record<string, string | number | boolean>]> = [
      [
        'The Workshop Specialty Coffee Roastery',
        'Cà phê rang xay pour over, có wifi mạnh, nhiều ổ cắm điện, mở cửa 24/7, máy lạnh',
        {
          cafe_style: 'specialty_roastery',
          drink_focus: 'Coffee',
          has_wifi: true,
          has_power_outlets: true,
          amenities: '24/7, Air conditioning',
        },
      ],
      [
        'Phúc Long Coffee + Tea - Nguyễn Thị Minh Khai',
        'Không gian sân vườn ngoài trời, trà sữa và bánh ngọt',
        {
          cafe_style: 'tea_milk_tea',
          drink_focus: 'Coffee, Tea, Milk tea, Bakery',
          amenities: 'Outdoor seating',
        },
      ],
      [
        'Quán Trà Sữa Gong Cha',
        'Matcha Latte, không có wifi, thiếu ổ cắm',
        {
          cafe_style: 'tea_milk_tea',
          drink_focus: 'Milk tea, Matcha',
          has_wifi: false,
          has_power_outlets: false,
        },
      ],
      [
        'Cafe Làm Việc Co-working Hub - Quận 1',
        'Phòng lạnh yên tĩnh, bãi giữ xe rộng rãi, pet-friendly',
        {
          cafe_style: 'work_study',
          drink_focus: 'Coffee',
          amenities: 'Air conditioning, Parking, Pet-friendly',
        },
      ],
    ];

    for (const [title, description, expected] of cases) {
      assert.deepEqual(extractPlaceCustomFields('cafes', title, description), expected, title);
      assert.deepEqual(
        extractPlaceCustomFields('cafes', title.normalize('NFD'), description?.normalize('NFD')),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }
  });

  it('extracts deterministic Wave E4 hotels and homestays custom_fields without review-score confusion', () => {
    const hotelCases: Array<
      [string, string | undefined, Record<string, string | number | boolean>]
    > = [
      [
        'Khách sạn Mường Thanh Luxury Đà Nẵng 5 sao',
        'Quy mô 280 phòng nghỉ, hồ bơi vô cực, phòng gym, spa, buffet sáng miễn phí, đưa đón sân bay, wifi, bãi đỗ xe',
        {
          property_type: 'hotel',
          star_rating: 5,
          room_count: 280,
          amenities: 'Swimming pool, Gym, Spa, Breakfast included, Airport shuttle, Wi-Fi, Parking',
        },
      ],
      [
        'InterContinental Phú Quốc Resort 5-star Beachfront',
        'Khu nghỉ dưỡng giáp biển 459 rooms',
        {
          property_type: 'resort',
          star_rating: 5,
          room_count: 459,
          amenities: 'Beachfront',
        },
      ],
      [
        'Boutique Hotel La Siesta - 4* Old Quarter',
        'Khách sạn boutique 2 phòng họp, 75 phòng, breakfast included',
        {
          property_type: 'boutique_hotel',
          star_rating: 4,
          room_count: 75,
          amenities: 'Breakfast included',
        },
      ],
    ];

    for (const [title, description, expected] of hotelCases) {
      assert.deepEqual(extractPlaceCustomFields('hotels', title, description), expected, title);
      assert.deepEqual(
        extractPlaceCustomFields('hotels', title.normalize('NFD'), description?.normalize('NFD')),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }

    const homestayCases: Array<
      [string, string | undefined, Record<string, string | number | boolean>]
    > = [
      [
        'Villa Bảo Lộc 4 phòng ngủ tối đa 10 khách',
        'Biệt thự nguyên căn có hồ bơi riêng, tiệc nướng BBQ, bếp riêng, ban công view núi, chỗ đỗ xe, cho mang thú cưng',
        {
          lodging_type: 'villa',
          bedroom_count: 4,
          max_guests: 10,
          amenities: 'Swimming pool, BBQ, Kitchen, Balcony / View, Parking, Pet-friendly',
        },
      ],
      [
        'Căn hộ dịch vụ Vinhomes Central Park 2PN',
        'Phù hợp 4 khách, tự check-in khóa thông minh, full kitchen, wifi',
        {
          lodging_type: 'serviced_apartment',
          bedroom_count: 2,
          max_guests: 4,
          amenities: 'Self check-in, Kitchen, Wi-Fi',
        },
      ],
      [
        'Homestay Đồi Thông Đà Lạt - không có hồ bơi',
        'View rừng thông, hồ bơi riêng, 3BR up to 6 guests',
        {
          lodging_type: 'homestay',
          bedroom_count: 3,
          max_guests: 6,
          amenities: 'Balcony / View',
        },
      ],
      [
        'Farmstay Mộc Châu Glamping',
        undefined,
        {
          lodging_type: 'farmstay',
        },
      ],
    ];

    for (const [title, description, expected] of homestayCases) {
      assert.deepEqual(extractPlaceCustomFields('homestays', title, description), expected, title);
      assert.deepEqual(
        extractPlaceCustomFields(
          'homestays',
          title.normalize('NFD'),
          description?.normalize('NFD')
        ),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }
  });

  it('extracts deterministic Wave E5 dental-clinics, gyms-fitness, spas-aesthetics, and english-centers custom_fields', () => {
    const waveE5Cases: Array<
      [string, string, string | undefined, Record<string, string | number | boolean>]
    > = [
      [
        'dental-clinics',
        'Hệ thống Nha khoa Kim - Chi nhánh Quận 3',
        'Cấy ghép Implant, niềng răng Invisalign, bọc răng sứ, tẩy trắng răng, nha khoa trẻ em, CT Cone Beam 3D, iTero, trả góp 0%, đặt lịch hẹn, chỗ gửi xe',
        {
          facility_type: 'clinic_chain',
          dental_services:
            'Implant, Orthodontics, Cosmetic veneers / Crowns, Teeth whitening, Pediatric dentistry',
          equipment: 'CT Cone Beam 3D, iTero / 3D Scanner',
          amenities: 'Installment plan, Appointment booking, Parking',
        },
      ],
      [
        'dental-clinics',
        'Bệnh viện Răng Hàm Mặt TP.HCM',
        'Nha khoa tổng quát, nhổ răng khôn, CAD/CAM',
        {
          facility_type: 'hospital',
          dental_services: 'General dentistry',
          equipment: 'CAD/CAM',
        },
      ],
      [
        'gyms-fitness',
        'The New Gym 24/7 - Phòng tập gym & fitness',
        'Có PT 1:1 kèm riêng, Yoga, Pilates, lớp nhóm Group X, hồ bơi, xông hơi sauna, tủ đồ phòng tắm, InBody, bãi đỗ xe',
        {
          facility_type: 'fitness_club',
          training_programs: 'Gym / Strength, Personal training (PT), Yoga, Pilates, Group classes',
          is_24_7: true,
          facilities: 'Swimming pool, Sauna / Steam, Locker & Shower, InBody scan, Parking',
        },
      ],
      [
        'gyms-fitness',
        'Studio Yoga & Pilates An Nhiên',
        'Không mở cửa 24/7, boxing kickfit',
        {
          facility_type: 'yoga_pilates',
          training_programs: 'Yoga, Pilates, Boxing / Kickfit',
          is_24_7: false,
        },
      ],
      [
        'gyms-fitness',
        'CitiGym Tân Bình',
        undefined,
        {
          facility_type: 'fitness_club',
        },
      ],
      [
        'spas-aesthetics',
        'Thẩm mỹ viện Thu Cúc Quận 1',
        'Trị mụn chăm sóc da, trẻ hóa da HIFU laser, triệt lông diode laser, tiêm meso filler, phòng VIP riêng tư, xông hơi, chỗ gửi xe',
        {
          facility_type: 'aesthetic_center',
          treatments:
            'Acne & Skincare, Laser & Rejuvenation, Hair removal, Injectable / Filler / Botox',
          amenities: 'Private room, Sauna / Steam, Parking',
        },
      ],
      [
        'spas-aesthetics',
        'Bệnh viện Thẩm mỹ Kangnam TP.HCM',
        'Massage tinh dầu thư giãn, tắm trắng',
        {
          facility_type: 'aesthetic_hospital',
          treatments: 'Massage & Relaxation, Whitening & Peel',
        },
      ],
      [
        'spas-aesthetics',
        'Hasaki Skincare Clinic & Spa Quận 3',
        undefined,
        {
          facility_type: 'dermatology_clinic',
          treatments: 'Acne & Skincare',
        },
      ],
      [
        'english-centers',
        'IELTS Fighter Cầu Giấy - Luyện thi IELTS 7.0+',
        'Học trực tiếp tại trung tâm và lớp online, kèm 1 kèm 1, giáo viên bản ngữ, khóa giao tiếp phản xạ',
        {
          exam_tracks: 'IELTS, Communication',
          delivery_modes: 'In-person, Online, 1-on-1',
          has_native_teachers: true,
          target_score: 'IELTS 7.0+',
        },
      ],
      [
        'english-centers',
        'ILA Vietnam - Tiếng Anh trẻ em Cambridge Starters, Movers, Flyers',
        'Luyện thi SAT, KET, PET, TOEFL, không có giáo viên bản ngữ',
        {
          exam_tracks: 'Kids & Teens, Cambridge, SAT, TOEFL',
          has_native_teachers: false,
        },
      ],
      [
        'english-centers',
        'Ms Hoa TOEIC Quận 3 - Mục tiêu TOEIC 750+',
        'Tiếng Anh doanh nghiệp, học offline',
        {
          exam_tracks: 'TOEIC, Business English',
          delivery_modes: 'In-person',
          target_score: 'TOEIC 750+',
        },
      ],
    ];

    for (const [slug, title, description, expected] of waveE5Cases) {
      assert.deepEqual(
        extractPlaceCustomFields(slug, title, description),
        expected,
        `${slug}: ${title}`
      );
      assert.deepEqual(
        extractPlaceCustomFields(slug, title.normalize('NFD'), description?.normalize('NFD')),
        expected,
        `${slug}: ${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }
  });

  it('rejects false positives and never fabricates regulatory, licensing, or subjective claims', () => {
    // Restaurant Vietnamese compound guards and generic titles
    assert.deepEqual(
      extractPlaceCustomFields(
        'restaurants',
        'Quán ăn gia đình Hải Âu bán chạy nhất quận 1',
        'Thái độ phục vụ chu đáo, lưu ý chỗ ngồi, sinh nhật chủ nhật, trung tâm thành phố, không có chỗ đỗ xe'
      ),
      {}
    );

    // Cafe with generic juice/smoothie title and negated wifi
    assert.deepEqual(extractPlaceCustomFields('cafes', 'Quán Nước Ép Sinh Tố XYZ'), {});

    // Hotel review ratings and meeting rooms must not become star_rating or room_count
    assert.deepEqual(
      extractPlaceCustomFields(
        'hotels',
        'Khách sạn ABC đánh giá 5 sao (4.8 sao trên Google)',
        'Phục vụ 5 sao, chất lượng 5 sao, 5/5 sao, có 2 phòng họp và 3 phòng ăn, không có hồ bơi, giấy phép PCCC'
      ),
      {
        property_type: 'hotel',
      }
    );

    // Homestay generic title without room/guest numbers and "2 khách sạn" false-positive guard
    assert.deepEqual(
      extractPlaceCustomFields('homestays', 'Homestay Bình Yên', 'Cách 2 khách sạn lớn 500m'),
      {
        lodging_type: 'homestay',
      }
    );

    // Dental clinic without services/equipment and no fabricated MOH license
    assert.deepEqual(extractPlaceCustomFields('dental-clinics', 'Phòng khám ABC'), {});
    assert.deepEqual(
      extractPlaceCustomFields('dental-clinics', 'Nha khoa An Tâm', 'Đội ngũ tận tâm, vô trùng'),
      {
        facility_type: 'clinic',
      }
    );

    // Spa without treatments and no fabricated MOH/FDA approvals
    assert.deepEqual(extractPlaceCustomFields('spas-aesthetics', 'Spa An Nhiên'), {
      facility_type: 'day_spa',
    });

    // English center: "tư vấn online" / "tư vấn trực tuyến" / lowercase "pet" / Vietnamese "sát" must not falsely trigger tracks/modes
    assert.deepEqual(
      extractPlaceCustomFields(
        'english-centers',
        'Trung tâm Anh ngữ ABC - giáo trình quốc tế',
        'Đặt lịch tư vấn online, tư vấn trực tuyến, thi thử online, sát hạch định kỳ, mang pet cưng qua cổng'
      ),
      {}
    );

    // Excluded categories and invalid inputs must return {}
    assert.deepEqual(
      extractPlaceCustomFields('real-estate-projects', 'Chung cư Vinhomes 5 sao 500 phòng'),
      {}
    );
    assert.deepEqual(
      extractPlaceCustomFields('bank-branches', 'Vietcombank Chi nhánh 24/7 có chỗ gửi xe'),
      {}
    );
    assert.deepEqual(extractPlaceCustomFields('smartphones', 'iPhone 16 Pro Max 5 sao wifi'), {});
    assert.deepEqual(extractPlaceCustomFields('restaurants', '   '), {});
    assert.deepEqual(extractPlaceCustomFields('restaurants', null as unknown as string), {});
    assert.deepEqual(extractPlaceCustomFields(null as unknown as string, 'Nhà hàng Phở'), {});
  });

  it('wires extractPlaceCustomFields into ProductNormalizer.normalize with caller metadata precedence', () => {
    const normalizer = new ProductNormalizer();

    const hotelCandidate = normalizer.normalize(
      makePlaceInput({
        categorySlug: 'hotels',
        title: 'Khách sạn Mường Thanh Luxury Đà Nẵng 5 sao',
        description: '220 phòng nghỉ, hồ bơi vô cực, buffet sáng miễn phí'.normalize('NFD'),
        metadata: {
          custom_fields: {
            star_rating: 4,
            room_count: '   ',
            official_website: 'https://muongthanh.com',
          },
        },
      })
    );
    assert.equal(hotelCandidate.entity_type, 'place');
    assert.deepEqual(hotelCandidate.specifications.custom_fields, {
      star_rating: 4,
      official_website: 'https://muongthanh.com',
      property_type: 'hotel',
      room_count: 220,
      amenities: 'Swimming pool, Breakfast included',
    });
    assert.equal(
      CustomFieldsSchema.safeParse(hotelCandidate.specifications.custom_fields).success,
      true
    );
    assert.equal(
      ProductSpecificationsSchema.safeParse(hotelCandidate.specifications).success,
      true
    );

    const englishCandidate = normalizer.normalize(
      makePlaceInput({
        categorySlug: 'english-centers',
        title: 'IELTS Fighter Cầu Giấy - Luyện thi IELTS 6.5+',
        description: 'Giáo viên bản ngữ, học trực tiếp và online',
      })
    );
    assert.equal(englishCandidate.entity_type, 'place');
    assert.deepEqual(englishCandidate.specifications.custom_fields, {
      exam_tracks: 'IELTS',
      delivery_modes: 'In-person, Online',
      has_native_teachers: true,
      target_score: 'IELTS 6.5+',
    });

    // Ensure real-estate-projects remains unaffected by Wave E4/E5 place extraction,
    // and bank-branches routes to extractBankBranchCustomFields cleanly.
    const reCandidate = normalizer.normalize(
      makePlaceInput({
        categorySlug: 'real-estate-projects',
        title: 'Chung cư Masteri Thảo Điền 8 ha 5 towers 3,021 units',
        brand: 'Masteri',
      })
    );
    assert.deepEqual(reCandidate.specifications.custom_fields, {
      property_type: 'apartment',
      total_area_ha: 8,
      total_towers: 5,
      total_units: 3021,
    });

    const branchCandidate = normalizer.normalize(
      makePlaceInput({
        categorySlug: 'bank-branches',
        title: 'Vietcombank Chi nhánh Hoàn Kiếm ATM 24/7 có chỗ gửi xe',
        brand: 'Vietcombank',
      })
    );
    assert.deepEqual(branchCandidate.specifications.custom_fields, {
      branch_type: 'branch',
      services: 'atm',
      atm_24_7: true,
      has_parking: true,
    });
  });

  it('runs in linear time on adversarial 2,000+ character payloads', () => {
    const adversarialPayloads = [
      ' '.repeat(5000),
      '0'.repeat(5000),
      '(tặng '.repeat(600),
      'không có chỗ đỗ xe wifi hồ bơi 5 sao 24/7 '.repeat(120),
      'nhà hàng hải sản buffet lẩu nướng thái nhật hàn '.repeat(110),
      'IELTS 7.0+ TOEIC 800+ Cambridge SAT giáo viên bản ngữ học online '.repeat(90),
    ];

    const slugs = [
      'restaurants',
      'cafes',
      'hotels',
      'homestays',
      'dental-clinics',
      'gyms-fitness',
      'spas-aesthetics',
      'english-centers',
    ] as const;

    for (const slug of slugs) {
      extractPlaceCustomFields(slug, 'warmup', 'warmup');
    }

    // DOS/Rate#3510: judged by growth (payloads shrink with count), not a millisecond budget.
    assertLinearTime(
      'extractPlaceCustomFields',
      count => {
        const payloads = adversarialPayloads.map(payload => shrink(payload, count, 1000));
        return () => {
          for (const payload of payloads) {
            for (const slug of slugs) {
              extractPlaceCustomFields(slug, payload, payload);
            }
          }
        };
      },
      1000,
      REDOS_LINEAR_OPTIONS
    );
    // The extractor cuts its input at 500 characters, so a payload longer than that is
    // judged only up to the cut: a second check at the cut itself keeps a quadratic pass after it visible.
    assertLinearTime(
      'extractPlaceCustomFields at the input cut',
      count => {
        const payloads = adversarialPayloads.map(payload => payload.slice(0, count));
        return () => {
          for (const payload of payloads) {
            for (const slug of slugs) {
              extractPlaceCustomFields(slug, payload, payload);
            }
          }
        };
      },
      500,
      REDOS_LINEAR_OPTIONS
    );
  });
});
