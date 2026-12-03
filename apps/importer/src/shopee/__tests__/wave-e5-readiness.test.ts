/**
 * Deterministic verification suite for Wave E5 (dental-clinics, gyms-fitness) place
 * readiness across @repo/shared-data and @repo/crawlers (DOS/Rate#1937).
 * Zero live network, zero prod DDL, and zero private collector logic.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  RATING_CRITERIA_ALL_CATEGORIES,
  RATING_CRITERIA_V4_VERSION,
  RATING_CRITERIA_V5_VERSION,
  V4_RATING_CRITERIA_CATEGORIES,
  V5_RATING_CRITERIA_CATEGORIES,
  getRatingCriteria,
  getRatingCriteriaVersion,
  minimumListingPriceVnd,
} from '@repo/shared-data/rules';
import { isShippingOnlyComment } from '../ai-review-analyzer.js';
import { buildRequests } from '../jobs/review-ai-points.js';
import {
  WAVE_E_CATEGORY_SLUGS,
  crawledPublishBlockers,
  type CrawledMasterRow,
} from '../jobs/publish-masters.js';
import { CustomFieldsSchema } from '@repo/shared-data';
import {
  CANONICAL_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
  ProductNormalizer,
  SERVICE_CATEGORY_SLUGS,
  SIZELESS_CATEGORY_SLUGS,
  WAVE_E2_SERVICE_CATEGORY_SLUGS,
  WAVE_E4_PLACE_CATEGORY_SLUGS,
  WAVE_E5_PLACE_CATEGORY_SLUGS,
  WAVE_E5_SERVICE_CATEGORY_SLUGS,
  detectCategorySlug,
  extractServiceCustomFields,
  isAccessoryTitle,
} from '../product-normalizer.js';
import {
  RATING_CRITERIA_V4_VERSION as PROMPT_V4_VERSION,
  RATING_CRITERIA_V5_VERSION as PROMPT_V5_VERSION,
  REVIEW_AI_PROMPT_VERSION,
  aiCategoryOpen,
  checkReviewPoints,
  reviewAiInstructions,
} from '../review-ai-prompt.js';
import type { ShopeeProduct } from '../types.js';

const WAVE_E5_SLUGS = ['dental-clinics', 'gyms-fitness'] as const;
const WAVE_E5_PHASE2_PLACE_SLUGS = ['spas-aesthetics', 'english-centers'] as const;
const WAVE_E5_PHASE2_SLUGS = ['spas-aesthetics', 'english-centers', 'credit-cards'] as const;

function createPlace(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    platform: 'shopee',
    itemId: 'place-1001',
    shopId: 'place-2001',
    url: 'https://example.vn/place/2001/1001',
    title: 'Sample Place',
    description: 'Clean place description',
    priceMin: 0,
    priceMax: 0,
    currency: 'VND',
    historicalSold: 0,
    ratingStar: 4.8,
    ratingCount: 12,
    images: [],
    models: [],
    attributes: [],
    shop: {
      shopId: 'place-2001',
      name: 'Sample Place',
      isMall: false,
      ratingStar: 4.8,
      followerCount: 0,
      location: 'TP.HCM',
    },
    reviews: [],
    ...overrides,
  };
}

describe('Wave E5 shared-data and prompt contracts', () => {
  it('exposes criteria v4 for dental-clinics and gyms-fitness only', () => {
    assert.equal(RATING_CRITERIA_V4_VERSION, 4);
    assert.equal(PROMPT_V4_VERSION, 4);
    assert.equal(RATING_CRITERIA_V5_VERSION, 5);
    assert.equal(PROMPT_V5_VERSION, 5);
    assert.deepEqual([...V4_RATING_CRITERIA_CATEGORIES].sort(), [...WAVE_E5_SLUGS]);
    assert.deepEqual([...V5_RATING_CRITERIA_CATEGORIES].sort(), [
      'credit-cards',
      'english-centers',
      'spas-aesthetics',
    ]);
    assert.equal(RATING_CRITERIA_ALL_CATEGORIES.length, 37);
    for (const slug of WAVE_E5_SLUGS) {
      assert.equal(getRatingCriteriaVersion(slug), 8);
      assert.equal(aiCategoryOpen(slug), true);
      const list = getRatingCriteria(slug);
      assert.equal(list.length, 6);
      assert.equal(getRatingCriteria(slug, 4).length, 5);
      assert.equal(
        list.reduce((sum, row) => sum + row.weight, 0),
        100
      );
      assert.equal(list.filter(row => row.required).length, 1);
      assert.equal(minimumListingPriceVnd(['Gói tập 12 tháng'], { categorySlug: slug }), 0);
    }
    assert.equal(getRatingCriteriaVersion('cafes'), 8);
  });

  it('builds clinic and gym prompts with per-category valid keys and zero drift on existing categories', () => {
    assert.equal(REVIEW_AI_PROMPT_VERSION, 'v1');

    const dental = reviewAiInstructions('dental-clinics');
    assert.match(dental, /review địa điểm/);
    assert.match(dental, /vô trùng dụng cụ/);
    assert.match(dental, /bác sĩ làm nhẹ tay/);
    assert.doesNotMatch(dental, /food_quality|room_quality|phòng tập rộng/);
    assert.doesNotMatch(dental, /[\u2013\u2014]/);
    for (const crit of getRatingCriteria('dental-clinics')) {
      assert.ok(dental.includes(`- ${crit.key}:`), crit.key);
    }

    const gym = reviewAiInstructions('gyms-fitness');
    assert.match(gym, /huấn luyện viên \(PT\)/);
    assert.match(gym, /phòng tập rộng, máy móc mới/);
    assert.doesNotMatch(gym, /food_quality|room_quality|bác sĩ làm nhẹ tay/);
    assert.doesNotMatch(gym, /[\u2013\u2014]/);
    for (const crit of getRatingCriteria('gyms-fitness')) {
      assert.ok(gym.includes(`- ${crit.key}:`), crit.key);
    }

    // Every criterion_key shown in dental-clinics / gyms-fitness examples must be valid
    // for that exact category (never cross-leaking quality into dental or price into gym).
    for (const slug of WAVE_E5_SLUGS) {
      const prompt = reviewAiInstructions(slug);
      const validKeys = new Set<string>(getRatingCriteria(slug).map(c => c.key));
      const exampleSection = prompt.slice(prompt.indexOf('Ví dụ'));
      const keysInExamples = [...exampleSection.matchAll(/"criterion_key":\s*"([^"]+)"/g)].map(
        m => m[1]!
      );
      assert.ok(keysInExamples.length >= 5, `${slug} must include example criterion keys`);
      for (const key of keysInExamples) {
        assert.ok(validKeys.has(key), `${slug} example used invalid criterion_key "${key}"`);
      }
      // Every example ref + JSON points block in the prompt must pass checkReviewPoints cleanly.
      const examplePairs = [
        ...exampleSection.matchAll(
          /Review ref \d+: "([^"]+)"\nKết quả: (\{"ref": \d+, "points": \[[\s\S]*?\]\})/g
        ),
      ];
      assert.equal(examplePairs.length, 3, `${slug} must have 3 parseable example blocks`);
      for (const [, reviewText, jsonText] of examplePairs) {
        const parsed = JSON.parse(jsonText!) as { points: unknown[] };
        const checkedExample = checkReviewPoints(reviewText!, slug, parsed.points);
        assert.equal(
          checkedExample.points.length,
          parsed.points.length,
          `${slug} example points must all pass checkReviewPoints`
        );
      }
    }

    // Existing categories' prompt text stays pinned per prompt version v1 (aligned to category-valid keys in DOS/Rate#2108).
    const existingPromptSha256: Readonly<Record<string, string>> = {
      smartphones: 'b146b0c7e53cbe1992b88e13215b65e11bfa262f8343bed60617937a585ab038',
      laptops: 'df69b9bf353762d86004d1a9995859ae7bf9e2736c8fe5263c80710c3990df41',
      tvs: '74ab8f6b2390e8ea77902a1540da286318804b7804753263d7c92f99c290db46',
      supplements: '542acefd3a2157a03973f29268235b6c638d062389bd46d72c081acd569cc29f',
      cosmetics: 'acaa20c7bdac34f6a506ee3dac3f56cec316b9a7cae24d9eed9f74c97adf70ef',
      'mother-baby': '21f9128f2b1e65765f324671f54c47b4b7a21d75c46235cbca0934654e04128f',
      restaurants: '54d2365f5adb6add117c3589a7cb3d04ef0f2059a54cf3bd1842cb5f39b1cd4c',
      cafes: '6be94acb113385524183abed0de00d804807db6ec8088594c94ec1c6b87d5c31',
      hotels: '2d40fe7999f09dc20105693de1ba3c1933d79d8266c8f362f2b77ba52299ffcf',
      homestays: '81ed795efb04ec61457f4d8f86336be5fcbb9b9d6feb22adc96b4497fc514afb',
    };
    for (const [slug, expectedHash] of Object.entries(existingPromptSha256)) {
      const actualHash = createHash('sha256')
        .update(reviewAiInstructions(slug), 'utf8')
        .digest('hex');
      assert.equal(actualHash, expectedHash, `existing prompt drifted for ${slug}`);
    }

    const built = buildRequests(
      [
        {
          id: 'rev-dental-1',
          text: 'Bác sĩ làm nhẹ tay, phòng khám sạch sẽ, chi phí hợp lý so với chất lượng',
          textHash: 'dental-1',
          category: 'dental-clinics',
        },
      ],
      'dos'
    );
    assert.equal(built.manifest[0]?.criteria_version, 8);

    const checked = checkReviewPoints(
      'Bac si lam nhe tay, phong kham sach se, chi phi hop ly.',
      'dental-clinics',
      [
        {
          kind: 'pro',
          criterion_key: 'service_attitude',
          body: 'Bac si nhe tay',
          evidence: 'Bac si lam nhe tay',
        },
        {
          kind: 'pro',
          criterion_key: 'food_quality',
          body: 'Khong thuoc danh muc',
          evidence: 'phong kham sach se',
        },
      ]
    );
    assert.equal(checked.points.length, 1);
    assert.equal(checked.points[0]?.criterion_key, 'service_attitude');
    assert.equal(checked.rejected.criterion, 1);
  });
});

describe('Wave E5 importer normalization', () => {
  const normalizer = new ProductNormalizer();

  it('registers Wave E5 slugs as sizeless place categories', () => {
    assert.deepEqual([...WAVE_E5_PLACE_CATEGORY_SLUGS].sort(), [
      'dental-clinics',
      'english-centers',
      'gyms-fitness',
      'spas-aesthetics',
    ]);
    assert.equal(WAVE_E4_PLACE_CATEGORY_SLUGS.size, 4);
    assert.equal(PLACE_CATEGORY_SLUGS.size, 10);
    assert.deepEqual([...WAVE_E2_SERVICE_CATEGORY_SLUGS].sort(), [
      'bank-savings',
      'internet-telecom',
    ]);
    assert.deepEqual([...WAVE_E5_SERVICE_CATEGORY_SLUGS], ['credit-cards']);
    assert.deepEqual([...SERVICE_CATEGORY_SLUGS].sort(), [
      'bank-savings',
      'credit-cards',
      'internet-telecom',
      'vps-hosting',
    ]);
    for (const slug of WAVE_E5_SLUGS) {
      assert.equal(CANONICAL_CATEGORY_SLUGS.has(slug), true);
      assert.equal(PLACE_CATEGORY_SLUGS.has(slug), true);
      assert.equal(SIZELESS_CATEGORY_SLUGS.has(slug), true);
      assert.equal(WAVE_E_CATEGORY_SLUGS.has(slug), true);
      assert.equal(isAccessoryTitle('Ốp lưng phòng khám', slug), false);
      assert.equal(detectCategorySlug('Anything', slug), slug);
    }
  });

  it('normalizes dental clinics and gyms as places with chain brands', () => {
    const kim = normalizer.normalize(
      createPlace({ title: 'Nha khoa Kim - Chi nhánh Quận 3', categorySlug: 'dental-clinics' })
    );
    assert.equal(kim.category_slug, 'dental-clinics');
    assert.equal(kim.entity_type, 'place');
    assert.equal(kim.brand, 'Nha khoa Kim');
    assert.equal(kim.keyable, true);
    assert.match(kim.model, /Chi nhánh Quận 3/);
    assert.doesNotMatch(kim.model, /Nha khoa Kim/i);
    assert.deepEqual(kim.key_specs, {});
    assert.equal(kim.storage_gb, null);

    const cali = normalizer.normalize(
      createPlace({
        title: 'California Fitness & Yoga - Hai Bà Trưng',
        categorySlug: 'gyms-fitness',
      })
    );
    assert.equal(cali.category_slug, 'gyms-fitness');
    assert.equal(cali.entity_type, 'place');
    assert.equal(cali.brand, 'California Fitness & Yoga');
    assert.match(cali.model, /Hai Bà Trưng/);

    const citi = normalizer.normalize(
      createPlace({ title: 'CitiGym Tân Bình', categorySlug: 'gyms-fitness' })
    );
    assert.equal(citi.brand, 'CitiGym');
    assert.equal(citi.model, 'Tân Bình');

    // No-hint normalization for Wave E5 chains and clinic prefixes (DOS/Rate#1943).
    const heThongKim = normalizer.normalize(
      createPlace({ title: 'Hệ thống Nha khoa Kim - Chi nhánh Quận 3' })
    );
    assert.equal(heThongKim.category_slug, 'dental-clinics');
    assert.equal(heThongKim.entity_type, 'place');
    assert.equal(heThongKim.brand, 'Nha khoa Kim');

    const getfit = normalizer.normalize(createPlace({ title: 'Getfit Gym Hoàng Diệu' }));
    assert.equal(getfit.category_slug, 'gyms-fitness');
    assert.equal(getfit.entity_type, 'place');
    assert.equal(getfit.brand, 'Getfit Gym');
    assert.equal(getfit.model, 'Hoàng Diệu');

    const swequity = normalizer.normalize(createPlace({ title: 'Swequity Ultimate Fitness' }));
    assert.equal(swequity.category_slug, 'gyms-fitness');
    assert.equal(swequity.entity_type, 'place');
    assert.equal(swequity.brand, 'Swequity');
    assert.equal(swequity.model, 'Ultimate Fitness');
  });

  it('detects clinic and gym titles without a category hint and leaves retail alone', () => {
    const genuinePlaces: Array<[string, string]> = [
      ['Nha khoa Kim', 'dental-clinics'],
      ['Nha khoa Kim Bình Thạnh', 'dental-clinics'],
      ['Hệ thống Nha khoa Kim', 'dental-clinics'],
      ['Hệ thống nha khoa Paris - Chi nhánh Quận 1', 'dental-clinics'],
      ['He thong nha khoa Kim', 'dental-clinics'],
      ['[TP.HCM] Hệ thống Nha khoa Kim', 'dental-clinics'],
      ['Phòng khám nha khoa Paris', 'dental-clinics'],
      ['Phòng khám nha khoa Sài Gòn Smile', 'dental-clinics'],
      ['Nha khoa Paris - Hà Nội', 'dental-clinics'],
      ['Bệnh viện Răng Hàm Mặt TP.HCM', 'dental-clinics'],
      ['California Fitness & Yoga', 'gyms-fitness'],
      ['CitiGym', 'gyms-fitness'],
      ['CitiGym Tân Bình', 'gyms-fitness'],
      ['CitiGym - khong gian tap luyen hien dai', 'gyms-fitness'],
      ['CitiGym - Không gian tập luyện hiện đại', 'gyms-fitness'],
      ['Getfit Gym', 'gyms-fitness'],
      ['Getfit Gym Hoàng Diệu', 'gyms-fitness'],
      ['Getfit Gym - thoi gian tap linh hoat', 'gyms-fitness'],
      ['Getfit Gym - Thời gian tập linh hoạt', 'gyms-fitness'],
      ['Get Fit Gym Quận 4', 'gyms-fitness'],
      ['GetFit Gym', 'gyms-fitness'],
      ['Swequity', 'gyms-fitness'],
      ['Swequity Ultimate Fitness', 'gyms-fitness'],
      ['Swequity Lương Yên', 'gyms-fitness'],
      ['The New Gym', 'gyms-fitness'],
      ['Phòng tập gym ABC', 'gyms-fitness'],
      ['Phòng tập gym ABC - máy móc hiện đại', 'gyms-fitness'],
      ['Phòng tập gym Elite Fitness', 'gyms-fitness'],
      ['Phòng tập gym Hùng Fitness Quận 7', 'gyms-fitness'],
      ['Trung tâm thể hình Elite Fitness', 'gyms-fitness'],
    ];
    for (const [title, expected] of genuinePlaces) {
      assert.equal(detectCategorySlug(title), expected, title);
      assert.equal(detectCategorySlug(title.normalize('NFD')), expected, `${title} (NFD)`);
    }

    // Retail products that mention clinic/gym vocabulary must stay in E3 or default, never Wave E5.
    const retailExpectations: Array<[string, string]> = [
      ['Whey Protein Rule 1 5lbs dùng cho phòng gym', 'supplements'],
      ['Whey Protein Swequity', 'supplements'],
      ['Creatine Monohydrate phòng gym', 'supplements'],
      ['Whey protein tập gym 2kg', 'supplements'],
      ['Miếng dán trắng răng chuẩn nha khoa thẩm mỹ', 'cosmetics'],
      ['Miếng dán trắng răng Hệ thống nha khoa', 'cosmetics'],
      ['Bình lắc whey phòng tập gym', 'smartphones'],
      ['Bình lắc Swequity', 'smartphones'],
      ['Túi đựng đồ đi phòng gym', 'smartphones'],
      ['Túi đựng đồ tập Getfit Gym', 'smartphones'],
      ['Thảm tập yoga cho phòng gym', 'smartphones'],
      ['Găng tay tập gym fitness club', 'smartphones'],
      ['Dây kháng lực fitness center tại nhà', 'smartphones'],
      ['Dây kháng lực get fit tại nhà', 'smartphones'],
      ['Máy tập đa năng cho phòng gym', 'smartphones'],
      ['May tap da nang cho phong gym', 'smartphones'],
      ['May tap da nang cho Getfit Gym', 'smartphones'],
      ['Giàn tạ đa năng cho phòng gym', 'smartphones'],
      ['Gian ta da nang Swequity', 'smartphones'],
      ['Gian tap ta da nang Swequity', 'smartphones'],
      ['Máy chạy bộ điện phòng gym', 'smartphones'],
      ['May chay bo dien California Fitness', 'smartphones'],
      ['Xe đạp tập thể dục phòng gym', 'smartphones'],
      ['Xe dap tap Elite Fitness', 'smartphones'],
      ['Ghế tập tạ đa năng cho phòng gym', 'smartphones'],
      ['Ghe tap ta Getfit Gym', 'smartphones'],
      ['Máy tăm nước Panasonic phòng khám nha khoa', 'smartphones'],
      ['Máy tăm nước Panasonic Hệ thống nha khoa khuyên dùng', 'smartphones'],
      ['Bàn chải điện Oral-B Dental Center khuyên dùng', 'smartphones'],
      ['Bàn chải điện Oral-B Hệ thống Nha khoa Kim khuyên dùng', 'smartphones'],
      ['Kem đánh răng chuẩn nha khoa thẩm mỹ', 'smartphones'],
      ['Kem đánh răng Hệ thống nha khoa', 'smartphones'],
      ['Gel tẩy trắng răng phòng khám nha khoa', 'smartphones'],
      ['Gel tẩy trắng răng Hệ thống nha khoa', 'smartphones'],
      ['Nước súc miệng chuẩn nha khoa quốc tế', 'smartphones'],
      ['Nước súc miệng chuẩn Hệ thống nha khoa', 'smartphones'],
      ['Chỉ nha khoa Oral-B 50m', 'smartphones'],
      ['Tăm chỉ nha khoa thẩm mỹ 50 cây', 'smartphones'],
      ['Găng tay tập gym chống chai', 'smartphones'],
    ];
    for (const [title, expected] of retailExpectations) {
      for (const [label, candidate] of [
        [title, title],
        [`${title} (NFD)`, title.normalize('NFD')],
      ] as const) {
        const actual = detectCategorySlug(candidate);
        assert.equal(actual, expected, label);
        assert.notEqual(actual, 'dental-clinics', label);
        assert.notEqual(actual, 'gyms-fitness', label);
      }
    }
  });
});

describe('Wave E5 publish and review guards', () => {
  const placeRow: CrawledMasterRow = {
    id: 'master-dental-1',
    model_key: 'nha-khoa-kim:quan-3:unknown',
    slug: 'nha-khoa-kim-quan-3',
    name: 'Nha khoa Kim Quận 3',
    brand: 'Nha khoa Kim',
    status: 'draft',
    category_id: 'cat-dental-clinics',
    entity_type: 'place',
    images: [],
    thumbnail: null,
    specifications: {
      category_slug: 'dental-clinics',
      availability: { status: 'Available' },
    },
  };
  const placeDetail = {
    place_key: 'nha-khoa-kim:ho-chi-minh:q3',
    branch_group_key: 'nha-khoa-kim',
    province_code: 'ho-chi-minh',
  };

  it('requires place_details and entity_type place for Wave E5 masters', () => {
    assert.deepEqual(
      crawledPublishBlockers(placeRow, {
        categorySlug: 'dental-clinics',
        listings: [],
        activeListingCount: 0,
        placeDetail,
      }),
      []
    );
    assert.ok(
      crawledPublishBlockers(placeRow, { categorySlug: 'dental-clinics', placeDetail: null }).some(
        r => r.includes('missing linked rate.place_details')
      )
    );
    assert.ok(
      crawledPublishBlockers(
        { ...placeRow, entity_type: 'product' },
        { categorySlug: 'dental-clinics', placeDetail }
      ).some(r => r.includes('must be "place"'))
    );
    assert.deepEqual(
      crawledPublishBlockers(
        {
          ...placeRow,
          category_id: 'cat-gyms-fitness',
          specifications: {
            category_slug: 'gyms-fitness',
            availability: { status: 'Available' },
          },
        },
        { categorySlug: 'gyms-fitness', placeDetail }
      ),
      []
    );
  });

  it('keeps clinic and gym reviews in ratings while excluding delivery-only comments', () => {
    const dental = 'Bác sĩ nhẹ tay, dụng cụ tiệt trùng kỹ, giao hàng nhanh.';
    assert.equal(
      isShippingOnlyComment(dental, { entityType: 'place', categorySlug: 'dental-clinics' }),
      false
    );
    const gym = 'Máy tập mới, huấn luyện viên nhiệt tình, giao hàng nhanh.';
    assert.equal(
      isShippingOnlyComment(gym, { entityType: 'place', categorySlug: 'gyms-fitness' }),
      false
    );
    assert.equal(isShippingOnlyComment(gym, { categorySlug: 'gyms-fitness' }), false);
    assert.equal(
      isShippingOnlyComment('Personal trainer nhiệt tình, giao hàng nhanh.', {
        entityType: 'place',
        categorySlug: 'gyms-fitness',
      }),
      false
    );
    // Ambiguous bare "pt" does not rescue a shipping-only comment.
    assert.equal(
      isShippingOnlyComment('Giao hàng nhanh, pt đóng gói cẩn thận.', {
        entityType: 'place',
        categorySlug: 'gyms-fitness',
      }),
      true
    );
    // Dental and gym domain words stay scoped to their own categories, not Wave E4 places.
    assert.equal(
      isShippingOnlyComment('Bác sĩ giao hàng nhanh, đóng gói cẩn thận.', {
        entityType: 'place',
        categorySlug: 'restaurants',
      }),
      true
    );
    assert.equal(
      isShippingOnlyComment('Giao hàng nhanh, đóng gói gọn cho huấn luyện viên gym.', {
        entityType: 'place',
        categorySlug: 'restaurants',
      }),
      true
    );
    const deliveryOnly = 'Giao hàng nhanh, shipper thân thiện, đóng gói cẩn thận.';
    assert.equal(
      isShippingOnlyComment(deliveryOnly, { entityType: 'place', categorySlug: 'dental-clinics' }),
      true
    );
  });
});

describe('Wave E5 Phase 2 (spas-aesthetics, english-centers, credit-cards) readiness', () => {
  const normalizer = new ProductNormalizer();

  it('registers v5 criteria, prompt hints/examples, and aiCategoryOpen exclusions', () => {
    for (const slug of WAVE_E5_PHASE2_SLUGS) {
      assert.equal(getRatingCriteriaVersion(slug), 8);
      assert.equal(CANONICAL_CATEGORY_SLUGS.has(slug), true);
      assert.equal(SIZELESS_CATEGORY_SLUGS.has(slug), true);
      assert.equal(WAVE_E_CATEGORY_SLUGS.has(slug), true);
      assert.equal(isAccessoryTitle('Ốp lưng dịch vụ', slug), false);
      assert.equal(detectCategorySlug('Anything', slug), slug);
      assert.equal(minimumListingPriceVnd(['Gói dịch vụ'], { categorySlug: slug }), 0);
      const list = getRatingCriteria(slug);
      assert.equal(list.length, slug === 'credit-cards' ? 5 : 6);
      assert.equal(getRatingCriteria(slug, 5).length, 5);
      assert.equal(
        list.reduce((sum, row) => sum + row.weight, 0),
        100
      );
      assert.equal(list.filter(row => row.required).length, 1);
    }

    assert.equal(aiCategoryOpen('spas-aesthetics'), true);
    assert.equal(aiCategoryOpen('english-centers'), true);
    assert.equal(aiCategoryOpen('credit-cards'), false);

    for (const slug of WAVE_E5_PHASE2_PLACE_SLUGS) {
      const prompt = reviewAiInstructions(slug);
      assert.match(prompt, /review địa điểm/);
      assert.doesNotMatch(prompt, /[\u2013\u2014]/);
      const validKeys = new Set<string>(getRatingCriteria(slug).map(c => c.key));
      for (const key of validKeys) {
        assert.ok(prompt.includes(`- ${key}:`), `${slug} prompt missing ${key}`);
      }
      const exampleSection = prompt.slice(prompt.indexOf('Ví dụ'));
      const keysInExamples = [...exampleSection.matchAll(/"criterion_key":\s*"([^"]+)"/g)].map(
        m => m[1]!
      );
      assert.ok(keysInExamples.length >= 5, `${slug} must include example criterion keys`);
      for (const key of keysInExamples) {
        assert.ok(validKeys.has(key), `${slug} example used invalid criterion_key "${key}"`);
      }
      const examplePairs = [
        ...exampleSection.matchAll(
          /Review ref \d+: "([^"]+)"\nKết quả: (\{"ref": \d+, "points": \[[\s\S]*?\]\})/g
        ),
      ];
      assert.equal(examplePairs.length, 3, `${slug} must have 3 parseable example blocks`);
      for (const [, reviewText, jsonText] of examplePairs) {
        const parsed = JSON.parse(jsonText!) as { points: unknown[] };
        const checkedExample = checkReviewPoints(reviewText!, slug, parsed.points);
        assert.equal(
          checkedExample.points.length,
          parsed.points.length,
          `${slug} example points must all pass checkReviewPoints`
        );
      }
    }

    const built = buildRequests(
      [
        {
          id: 'rev-spa-1',
          text: 'Kỹ thuật viên tay nghề tốt, không chèo kéo, phòng riêng tư sạch sẽ.',
          textHash: 'spa-1',
          category: 'spas-aesthetics',
        },
        {
          id: 'rev-eng-1',
          text: 'Giáo viên bản ngữ nhiệt tình, lộ trình học IELTS rõ ràng dễ hiểu.',
          textHash: 'eng-1',
          category: 'english-centers',
        },
      ],
      'dos'
    );
    assert.equal(built.manifest[0]?.criteria_version, 8);
    assert.equal(built.manifest[1]?.criteria_version, 8);
  });

  it('normalizes spas, English centers, and credit cards with chain/bank brands', () => {
    const spaCases: Array<[string, string]> = [
      ['Thẩm mỹ viện Thu Cúc Quận 1', 'Thu Cúc'],
      ['Bệnh viện Thẩm mỹ Kangnam TP.HCM', 'Kangnam'],
      ['Seoul Center Quận 3', 'Seoul Center'],
      ['Thẩm mỹ viện Ngọc Dung Bình Thạnh', 'Ngọc Dung'],
      ['Thẩm mỹ viện Mailisa TP.HCM', 'Mailisa'],
      ['Gà Spa Quận 10', 'Gà Spa'],
      ['Hasaki Clinic & Spa Quận 3', 'Hasaki Clinic & Spa'],
      ['Hasaki Clinic and Spa - Quận 1', 'Hasaki Clinic & Spa'],
      ['Hasaki Clinic và Spa - Quận 3', 'Hasaki Clinic & Spa'],
      ['Shynh House Quận 1', 'Shynh House'],
      ['Menard Facial Salon Quận 1', 'Menard'],
    ];
    for (const [title, expectedBrand] of spaCases) {
      const out = normalizer.normalize(createPlace({ title }));
      assert.equal(out.category_slug, 'spas-aesthetics', title);
      assert.equal(out.entity_type, 'place', title);
      assert.equal(out.brand, expectedBrand, title);
      assert.equal(out.keyable, true, title);
      assert.deepEqual(out.key_specs, {}, title);
      assert.equal(out.storage_gb, null, title);
    }
    // Hasaki Clinic and/và Spa alias stripping removes the full chain name cleanly.
    const hasakiAnd = normalizer.normalize(
      createPlace({ title: 'Hasaki Clinic and Spa - Quận 1' })
    );
    assert.equal(hasakiAnd.brand, 'Hasaki Clinic & Spa');
    assert.equal(hasakiAnd.model, 'Quận 1');
    const hasakiVa = normalizer.normalize(createPlace({ title: 'Hasaki Clinic và Spa - Quận 3' }));
    assert.equal(hasakiVa.brand, 'Hasaki Clinic & Spa');
    assert.equal(hasakiVa.model, 'Quận 3');

    const engCases: Array<[string, string]> = [
      ['ILA Vietnam - Cơ sở Quận 1', 'ILA'],
      ['VUS Quang Trung', 'VUS'],
      ['Apollo English Cầu Giấy', 'Apollo English'],
      ['British Council Hà Nội', 'British Council'],
      ['ACET Lê Văn Sỹ', 'ACET'],
      ['Wall Street English Lê Quý Đôn', 'Wall Street English'],
      ['YOLA Quận 3', 'YOLA'],
      ['IELTS Fighter Cầu Giấy', 'IELTS Fighter'],
      ['DOL English Quận 10', 'DOL English'],
      ['ZIM Academy Bình Thạnh', 'ZIM'],
      ['Apax Leaders Hà Đông', 'Apax'],
      ['Language Link Hoàng Đạo Thúy', 'Language Link'],
      ['AMES English Cầu Giấy', 'AMES'],
      ['Ms Hoa TOEIC Quận 3', 'Ms Hoa'],
    ];
    for (const [title, expectedBrand] of engCases) {
      const out = normalizer.normalize(createPlace({ title }));
      assert.equal(out.category_slug, 'english-centers', title);
      assert.equal(out.entity_type, 'place', title);
      assert.equal(out.brand, expectedBrand, title);
      assert.equal(out.keyable, true, title);
    }

    const cardCases: Array<[string, string, ShopeeProduct['platform']]> = [
      ['Thẻ tín dụng VPBank StepUP Cashback', 'VPBank', 'vpbank'],
      ['Thẻ tín dụng Cake by VPBank Freedom', 'Cake by VPBank', 'vpbank'],
      ['Thẻ tín dụng VIB Online Plus 2in1', 'VIB', 'vib'],
      ['Thẻ tín dụng Techcombank Everyday', 'Techcombank', 'techcombank'],
      ['Thẻ tín dụng Sacombank Platinum Cashback', 'Sacombank', 'sacombank'],
      ['Thẻ tín dụng TPBank EVO', 'TPBank', 'tpbank'],
      ['Thẻ tín dụng HSBC Visa Cash Back', 'HSBC', 'hsbc'],
      ['Thẻ tín dụng Shinhan Hi-Point', 'Shinhan Bank', 'shinhan'],
      ['Thẻ tín dụng Eximbank Visa Violet', 'Eximbank', 'shopee'],
      ['Thẻ tín dụng HDBank Petrolimex 4in1', 'HDBank', 'shopee'],
      ['Thẻ tín dụng OCB OMNI Platinum', 'OCB', 'shopee'],
      ['Thẻ tín dụng MSB Visa Online', 'MSB', 'shopee'],
      ['Thẻ tín dụng SeABank SeALady', 'SeABank', 'shopee'],
      ['Thẻ tín dụng Standard Chartered Smart', 'Standard Chartered', 'shopee'],
      ['Thẻ tín dụng UOB One', 'UOB', 'shopee'],
    ];
    for (const [title, expectedBrand, platform] of cardCases) {
      const out = normalizer.normalize(
        createPlace({ title, platform, priceMin: 499_000, priceMax: 499_000 })
      );
      assert.equal(out.category_slug, 'credit-cards', title);
      assert.equal(out.entity_type, 'service', title);
      assert.equal(out.brand, expectedBrand, title);
      assert.equal(out.keyable, true, title);
      assert.deepEqual(out.key_specs, {}, title);
      assert.equal(out.storage_gb, null, title);
    }

    // Platform hint precedence (DOS/Rate#1968 Round 1):
    // 1. Vietcombank / ACB credit cards resolve to credit-cards instead of bank-savings default.
    const vcbCard = normalizer.normalize(
      createPlace({
        platform: 'vietcombank',
        title: 'Thẻ tín dụng Vietcombank Visa Signature',
        priceMin: 1_000_000,
        priceMax: 1_000_000,
      })
    );
    assert.equal(vcbCard.category_slug, 'credit-cards');
    assert.equal(vcbCard.entity_type, 'service');
    assert.equal(vcbCard.brand, 'Vietcombank');

    const acbCard = normalizer.normalize(
      createPlace({
        platform: 'acb',
        title: 'Thẻ tín dụng ACB Visa Infinite',
        priceMin: 999_000,
        priceMax: 999_000,
      })
    );
    assert.equal(acbCard.category_slug, 'credit-cards');
    assert.equal(acbCard.entity_type, 'service');
    assert.equal(acbCard.brand, 'ACB');

    // Non-credit-card Vietcombank/ACB titles still default to bank-savings, and explicit hint wins.
    const vcbDeposit = normalizer.normalize(
      createPlace({ platform: 'vietcombank', title: 'Kỳ hạn 6 tháng tại quầy' })
    );
    assert.equal(vcbDeposit.category_slug, 'bank-savings');
    assert.equal(vcbDeposit.brand, 'Vietcombank');
    const vcbExplicit = normalizer.normalize(
      createPlace({
        platform: 'vietcombank',
        title: 'Thẻ tín dụng Vietcombank Visa Signature',
        categorySlug: 'bank-savings',
      })
    );
    assert.equal(vcbExplicit.category_slug, 'bank-savings');

    // 2. Untagged titles on the 7 new bank platforms fall back to credit-cards when title names no category.
    const untaggedVpbank = normalizer.normalize(
      createPlace({
        platform: 'vpbank',
        title: 'VPBank StepUP Cashback',
        priceMin: 499_000,
        priceMax: 499_000,
      })
    );
    assert.equal(untaggedVpbank.category_slug, 'credit-cards');
    assert.equal(untaggedVpbank.entity_type, 'service');
    assert.equal(untaggedVpbank.brand, 'VPBank');

    const untaggedVib = normalizer.normalize(
      createPlace({
        platform: 'vib',
        title: 'VIB Cash Back 2.0',
        priceMin: 999_000,
        priceMax: 999_000,
      })
    );
    assert.equal(untaggedVib.category_slug, 'credit-cards');
    assert.equal(untaggedVib.brand, 'VIB');

    // Explicit bank-savings title on a new bank platform still resolves to bank-savings.
    const vpbankSavings = normalizer.normalize(
      createPlace({ platform: 'vpbank', title: 'Gửi tiết kiệm online VPBank 12 tháng' })
    );
    assert.equal(vpbankSavings.category_slug, 'bank-savings');
    assert.equal(vpbankSavings.brand, 'VPBank');

    for (const [bankPlatform, expectedBrand] of [
      ['vietinbank', 'VietinBank'],
      ['agribank', 'Agribank'],
      ['mbbank', 'MB Bank'],
      ['ocb', 'OCB'],
      ['msb', 'MSB'],
      ['bidv', 'BIDV'],
      ['hdbank', 'HDBank'],
    ] as const) {
      const normalizedSavings = normalizer.normalize(
        createPlace({
          platform: bankPlatform,
          title: 'Kỳ hạn 12 tháng tại quầy',
          currency: 'PCT',
          priceMin: 4.8,
          priceMax: 5.2,
        })
      );
      assert.equal(normalizedSavings.category_slug, 'bank-savings', bankPlatform);
      assert.equal(normalizedSavings.entity_type, 'service', bankPlatform);
      assert.equal(normalizedSavings.brand, expectedBrand, bankPlatform);
    }
  });

  it('guards credit-cards order before bank-savings and blocks retail products from Phase 2 categories', () => {
    // Credit card mentioning "tiết kiệm" still resolves to credit-cards, not bank-savings.
    assert.equal(
      detectCategorySlug('Thẻ tín dụng VPBank hoàn tiền tiết kiệm mua sắm'),
      'credit-cards'
    );
    assert.equal(detectCategorySlug('Gửi tiết kiệm online VPBank 12 tháng'), 'bank-savings');

    // Legitimate Phase 2 place descriptions must stay in their place categories.
    const legitimatePhase2Places: Array<[string, string]> = [
      ['Hasaki Skincare Clinic Quận 1', 'spas-aesthetics'],
      ['Skincare Spa Quận 1', 'spas-aesthetics'],
      ['Spa An Nhiên - ủ trắng toàn thân', 'spas-aesthetics'],
      ['Spa Massage Tinh Dầu Thảo Mộc Quận 1', 'spas-aesthetics'],
      ['Mailisa Spa Quận 1', 'spas-aesthetics'],
      ['Trung tâm tiếng Anh ABC - giáo trình quốc tế', 'english-centers'],
      ['Anh ngữ Ms Hoa - Cầu Giấy', 'english-centers'],
      ['Ms Hoa Giao Tiếp - Ba Đình', 'english-centers'],
      ['Ms. Hoa IELTS - Quận 1', 'english-centers'],
      ['Trung tâm tiếng Anh & tiếng Nhật ABC', 'english-centers'],
    ];
    for (const [title, expected] of legitimatePhase2Places) {
      for (const candidate of [title, title.normalize('NFD')]) {
        assert.equal(detectCategorySlug(candidate), expected, title);
      }
    }

    // Non-credit-card items must never detect as credit-cards.
    const nonCreditCards: Array<[string, string]> = [
      ['Thẻ quà tặng Gift Card 500k', 'smartphones'],
      ['Thẻ nhớ SanDisk MicroSD 128GB', 'smartphones'],
      ['Thẻ nhớ TF Card 64GB camera', 'smartphones'],
      ['Thẻ SIM 4G Viettel data', 'smartphones'],
      ['Đầu đọc thẻ nhớ USB-C Ugreen', 'smartphones'],
      ['Thẻ cào điện thoại Mobifone 100k', 'smartphones'],
      ['Thẻ game Garena 200k', 'smartphones'],
      ['Thẻ tên nhân viên mica có dây đeo', 'smartphones'],
      ['Ví đựng thẻ tín dụng da bò chống RFID', 'smartphones'],
      ['Ốp lưng đựng thẻ tín dụng iPhone 16', 'smartphones'],
      ['Bóp da đựng thẻ tín dụng nam', 'smartphones'],
      ['Miếng dán thẻ tín dụng ATM sticker dễ thương', 'smartphones'],
      ['Skin dán thẻ tín dụng ngân hàng', 'smartphones'],
      ['Máy quẹt thẻ tín dụng POS cầm tay', 'smartphones'],
      ['iPhone 16 Pro Max 256GB trả góp 0% qua thẻ tín dụng', 'smartphones'],
      ['Xiaomi 15 Ultra 512GB trả góp 0% thẻ tín dụng', 'smartphones'],
      ['MacBook Air M3 trả góp 0% qua thẻ tín dụng', 'laptops'],
      ['Máy lạnh Daikin Inverter trả góp 0% thẻ tín dụng', 'air-conditioners'],
      ['AirPods Pro 2 trả góp 0% thẻ tín dụng', 'earbuds'],
      ['Smart TV Samsung 55 inch trả góp 0% thẻ tín dụng', 'tvs'],
      ['Apple Watch Series 10 trả góp 0% thẻ tín dụng', 'smartwatches'],
      ['Máy lọc không khí Sharp trả góp 0% thẻ tín dụng', 'air-purifiers'],
    ];
    for (const [title, expected] of nonCreditCards) {
      const actual = detectCategorySlug(title);
      assert.equal(actual, expected, title);
      assert.notEqual(actual, 'credit-cards', title);
    }

    // Retail skincare/devices, non-English language schools, bare Ms Hoa, and English books/docs
    // must stay out of Phase 2 places.
    const phase2RetailGuards: Array<[string, string]> = [
      ['Kem dưỡng da chuẩn spa Thu Cúc', 'cosmetics'],
      ['Serum trị mụn Hasaki Clinic & Spa', 'cosmetics'],
      ['Serum skincare spa', 'cosmetics'],
      ['Mặt nạ dưỡng ẩm spa Hàn Quốc', 'cosmetics'],
      ['Lotion dưỡng thể Menard Embellir 130ml', 'smartphones'],
      ['Kem ủ trắng toàn thân Spa', 'smartphones'],
      ['Set ủ trắng body Spa', 'smartphones'],
      ['Máy massage mặt nâng cơ chuẩn spa', 'smartphones'],
      ['Máy triệt lông cầm tay chuẩn thẩm mỹ viện', 'smartphones'],
      ['Tinh dầu massage thư giãn spa 100ml', 'smartphones'],
      ['Chai tinh dầu spa thư giãn', 'smartphones'],
      ['Máy xông tinh dầu spa', 'smartphones'],
      ['Tinh dầu oải hương nguyên chất', 'smartphones'],
      ['Combo làm đẹp da Doctor Magic Mailisa', 'smartphones'],
      ['Spa Treatment HAS Stretch iSheet Eye Mask', 'smartphones'],
      ['Sách luyện thi IELTS Fighter 4 kỹ năng', 'smartphones'],
      ['Sách giáo trình IELTS Fighter', 'smartphones'],
      ['Giáo trình tiếng Anh British Council', 'smartphones'],
      ['Tài liệu luyện thi IELTS Fighter', 'smartphones'],
      ['Bộ thẻ học tiếng Anh Flashcard 500 từ cho bé', 'smartphones'],
      ['Từ điển Anh Việt Oxford cho trung tâm tiếng Anh', 'smartphones'],
      ['Bút chấm đọc tiếng Anh thông minh cho bé', 'smartphones'],
      ['Đồ chơi học tiếng Anh cho trẻ em', 'smartphones'],
      ['Workbook English Academy Grade 5', 'smartphones'],
      ['Trung tâm Ngoại ngữ Tiếng Nhật Sakura JLPT', 'smartphones'],
      ['Trung tâm Ngoại ngữ Tin học ABC', 'smartphones'],
      ['Trung tâm tiếng Hàn TOPIK Seoul', 'smartphones'],
      ['ILA Tiếng Nhật Quận 1', 'smartphones'],
      ['Tiệm hoa Ms Hoa Quận 1', 'smartphones'],
    ];
    for (const [title, expected] of phase2RetailGuards) {
      for (const candidate of [title, title.normalize('NFD')]) {
        const actual = detectCategorySlug(candidate);
        assert.equal(actual, expected, title);
        assert.notEqual(actual, 'spas-aesthetics', title);
        assert.notEqual(actual, 'english-centers', title);
      }
    }
  });

  it('validates publish blockers and shipping-only review filters for Phase 2 categories', () => {
    const placeDetail = {
      place_key: 'thu-cuc:ho-chi-minh:q1',
      branch_group_key: 'thu-cuc',
      province_code: 'ho-chi-minh',
    };
    for (const slug of WAVE_E5_PHASE2_PLACE_SLUGS) {
      const row: CrawledMasterRow = {
        id: `master-${slug}`,
        model_key: `brand:${slug}-1:unknown`,
        slug: `brand-${slug}-1`,
        name: `Sample ${slug}`,
        brand: 'Brand',
        status: 'draft',
        category_id: `cat-${slug}`,
        entity_type: 'place',
        images: [],
        thumbnail: null,
        specifications: { category_slug: slug, availability: { status: 'Available' } },
      };
      assert.deepEqual(crawledPublishBlockers(row, { categorySlug: slug, placeDetail }), []);
      assert.ok(
        crawledPublishBlockers(row, { categorySlug: slug, placeDetail: null }).some(r =>
          r.includes('missing linked rate.place_details')
        )
      );
    }

    const cardRow: CrawledMasterRow = {
      id: 'master-card-1',
      model_key: 'vpbank:stepup-cashback:unknown',
      slug: 'vpbank-stepup-cashback',
      name: 'VPBank StepUP Cashback',
      brand: 'VPBank',
      status: 'draft',
      category_id: 'cat-credit-cards',
      entity_type: 'service',
      images: [],
      thumbnail: null,
      specifications: { category_slug: 'credit-cards', availability: { status: 'Available' } },
    };
    assert.deepEqual(
      crawledPublishBlockers(cardRow, {
        categorySlug: 'credit-cards',
        listings: [
          { price_current: 499_000, currency: 'VND', availability: 'in_stock', origin: 'crawl' },
        ],
      }),
      []
    );
    assert.ok(
      crawledPublishBlockers(cardRow, {
        categorySlug: 'credit-cards',
        listings: [
          { price_current: 5.5, currency: 'PCT', availability: 'in_stock', origin: 'crawl' },
        ],
      }).some(r => r.includes('currency VND'))
    );
    assert.ok(
      crawledPublishBlockers(
        { ...cardRow, entity_type: 'product' },
        {
          categorySlug: 'credit-cards',
          listings: [
            { price_current: 499_000, currency: 'VND', availability: 'in_stock', origin: 'crawl' },
          ],
        }
      ).some(r => r.includes('must be "service"'))
    );

    assert.equal(
      isShippingOnlyComment('Kỹ thuật viên tay nghề tốt, không chèo kéo, giao hàng nhanh.', {
        entityType: 'place',
        categorySlug: 'spas-aesthetics',
      }),
      false
    );
    assert.equal(
      isShippingOnlyComment('Giáo viên bản ngữ giảng dạy dễ hiểu, giao hàng nhanh.', {
        entityType: 'place',
        categorySlug: 'english-centers',
      }),
      false
    );
    assert.equal(
      isShippingOnlyComment('Giao hàng nhanh, shipper thân thiện, đóng gói cẩn thận.', {
        entityType: 'place',
        categorySlug: 'spas-aesthetics',
      }),
      true
    );
    // Scoped vocabulary does not leak into restaurants.
    assert.equal(
      isShippingOnlyComment('Kỹ thuật viên giao hàng nhanh, đóng gói cẩn thận.', {
        entityType: 'place',
        categorySlug: 'restaurants',
      }),
      true
    );
  });

  it('extracts credit-cards custom_fields with canonical casing, VND bounds, cashback guards, and caller precedence', () => {
    const cardCases: Array<[string, Record<string, string | number | boolean>]> = [
      [
        'Thẻ tín dụng Vietcombank Visa Signature miễn phí thường niên hoàn tiền 5%',
        {
          card_network: 'Visa',
          card_tier: 'Signature',
          annual_fee_vnd: 0,
          cashback_rate_pct: 5,
        },
      ],
      [
        'Thẻ tín dụng VPBank Mastercard Platinum phí thường niên 499k hoàn tiền 1.5%',
        {
          card_network: 'Mastercard',
          card_tier: 'Platinum',
          annual_fee_vnd: 499_000,
          cashback_rate_pct: 1.5,
        },
      ],
      [
        'Thẻ tín dụng ACB Visa Infinite phí thường niên 1.2 triệu cashback 2%',
        {
          card_network: 'Visa',
          card_tier: 'Infinite',
          annual_fee_vnd: 1_200_000,
          cashback_rate_pct: 2,
        },
      ],
      [
        'Thẻ tín dụng Sacombank JCB Gold phí thường niên 990.000đ',
        {
          card_network: 'JCB',
          card_tier: 'Gold',
          annual_fee_vnd: 990_000,
        },
      ],
      [
        'Thẻ tín dụng HSBC American Express Titanium phí thường niên 0đ',
        {
          card_network: 'Amex',
          card_tier: 'Titanium',
          annual_fee_vnd: 0,
        },
      ],
      [
        'Thẻ tín dụng TPBank NAPAS Classic no annual fee 3% cashback',
        {
          card_network: 'NAPAS',
          card_tier: 'Classic',
          annual_fee_vnd: 0,
          cashback_rate_pct: 3,
        },
      ],
      [
        'Thẻ tín dụng Standard Chartered World Mastercard annual fee 1,500,000 VND',
        {
          card_network: 'Mastercard',
          card_tier: 'World',
          annual_fee_vnd: 1_500_000,
        },
      ],
    ];
    for (const [title, expected] of cardCases) {
      assert.deepEqual(extractServiceCustomFields('credit-cards', title), expected, title);
      assert.deepEqual(
        extractServiceCustomFields('credit-cards', title.normalize('NFD')),
        expected,
        `${title} (NFD)`
      );
      assert.equal(CustomFieldsSchema.safeParse(expected).success, true, title);
    }

    // False-positive guards: promo cash, first-year-only waiver (including 0đ after label), 0% installment, >50% cashback, >50M fee.
    for (const noFeeWaiverTitle of [
      'Thẻ tín dụng Standard Chartered hoàn tiền 500k trả góp 0% miễn phí thường niên năm đầu',
      'Thẻ tín dụng ABC phí thường niên 0đ năm đầu',
      'Credit card annual fee 0 VND first year',
      'Credit card annual fee 0 VND for the first year',
    ]) {
      assert.equal(
        extractServiceCustomFields('credit-cards', noFeeWaiverTitle).annual_fee_vnd,
        undefined,
        noFeeWaiverTitle
      );
    }
    assert.deepEqual(
      extractServiceCustomFields(
        'credit-cards',
        'Thẻ tín dụng VPBank phí thường niên 999 triệu hoàn tiền 80%'
      ),
      {}
    );

    // Explicit annual fee or subsequent-year fee overrides first-year-only waiver phrasing in same title.
    assert.deepEqual(
      extractServiceCustomFields(
        'credit-cards',
        'Thẻ tín dụng VPBank Visa Platinum miễn phí thường niên năm đầu, phí thường niên 499k'
      ),
      {
        card_network: 'Visa',
        card_tier: 'Platinum',
        annual_fee_vnd: 499_000,
      }
    );
    assert.deepEqual(
      extractServiceCustomFields(
        'credit-cards',
        'Thẻ tín dụng ACB Visa phí thường niên 0đ năm đầu, năm sau 1.2 triệu'
      ),
      {
        card_network: 'Visa',
        annual_fee_vnd: 1_200_000,
      }
    );
    assert.deepEqual(
      extractServiceCustomFields(
        'credit-cards',
        'Thẻ tín dụng Techcombank miễn phí thường niên năm đầu, năm sau 990.000đ'
      ),
      {
        annual_fee_vnd: 990_000,
      }
    );

    // Normalizer precedence: caller metadata.custom_fields overrides extracted keys and preserves extras.
    const normalizedCard = normalizer.normalize(
      createPlace({
        platform: 'vpbank',
        categorySlug: 'credit-cards',
        title: 'Thẻ tín dụng VPBank Visa Platinum phí thường niên 499k hoàn tiền 5%',
        priceMin: 499_000,
        priceMax: 499_000,
        metadata: {
          custom_fields: {
            annual_fee_vnd: 0,
            cashback_cap_vnd: 600_000,
          },
        },
      })
    );
    assert.deepEqual(normalizedCard.specifications.custom_fields, {
      annual_fee_vnd: 0,
      cashback_cap_vnd: 600_000,
      card_network: 'Visa',
      card_tier: 'Platinum',
      cashback_rate_pct: 5,
    });
    assert.equal(
      CustomFieldsSchema.safeParse(normalizedCard.specifications.custom_fields).success,
      true
    );
  });
});
