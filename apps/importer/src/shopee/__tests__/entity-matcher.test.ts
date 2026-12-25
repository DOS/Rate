/**
 * Verification Suite for EntityMatcher 3-Tier Canonical Deduplication & Product Condition/Origin Safety (Audit C6, K4):
 * - Tier 1 deterministic model_key match
 * - Tier 2 pg_trgm fuzzy match (>= 0.70 accepted, 0.65..0.69 ambiguous -> seeded as draft)
 * - Tier 3 creation: benchmark_registry -> published; ai_unverified / crawled_title / non-new condition -> draft
 * - Race condition recovery: ignoreDuplicates winner refetch without overwriting status
 */
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import assert from 'node:assert/strict';
import { MasterProductSchema } from '@repo/shared-data';
import {
  EntityMatcher,
  ENTITY_MATCH_ACCEPT_THRESHOLD,
  ENTITY_MATCH_CANDIDATE_FLOOR,
  itemSlugFromExplicitItemKey,
  sanitizeHttpUrl,
  sanitizeHttpUrlList,
  toBoundedPositiveInt,
  toBoundedPositiveNumber,
} from '../entity-matcher.js';
import {
  ProductNormalizer,
  detectProductCondition,
  detectProductOrigin,
} from '../product-normalizer.js';
import { AiSpecEnricher, getAiSpecEnrichmentJsonSchema } from '../ai-spec-enricher.js';
import { getAiReviewBatchJsonSchema } from '../ai-review-analyzer.js';
import { computeRetryDelayMs, createImporterLogger, sanitizeAiGeneratedText } from '../logger.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';

function createShopeeListing(
  title: string,
  priceMin = 28990000,
  description?: string
): ShopeeProduct {
  return {
    itemId: 'item-c6',
    shopId: 'shop-c6',
    title,
    description,
    priceMin,
    priceMax: priceMin,
    priceBeforeDiscount: priceMin,
    currency: 'VND',
    stock: 10,
    historicalSold: 50,
    ratingStar: 4.9,
    ratingCount: 25,
    images: ['https://rate.vn/img/test.png'],
    models: [{ modelId: 'm-c6', name: 'Titan Tự Nhiên', price: priceMin, stock: 10 }],
    attributes: [],
    shop: {
      shopId: 'shop-c6',
      name: 'Official Store',
      isMall: true,
      ratingStar: 4.9,
      followerCount: 10000,
      location: 'Hà Nội',
    },
    reviews: [],
    url: 'https://shopee.vn/product/shop-c6/item-c6',
  };
}

interface MockDbOptions {
  exactMatch?: { id: string; name: string; model_key: string } | null;
  exactErr?: { message: string } | null;
  fuzzyMatches?: Array<{
    master_id: string;
    name: string;
    similarity: number;
    model_key?: string;
  }>;
  fuzzyErr?: { message: string } | null;
  upsertRows?: Array<{ id: string }>;
  winnerRow?: { id: string } | null;
}

function createMockSupabase(opts: MockDbOptions = {}) {
  const capturedUpserts: Array<{ payload: Record<string, unknown>; options: unknown }> = [];
  const capturedRpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  let selectCallCount = 0;

  const client = {
    from(table: string) {
      assert.equal(table, 'master_products');
      return {
        select(_cols: string) {
          return {
            eq(_col: string, _val: string) {
              return {
                async maybeSingle() {
                  selectCallCount += 1;
                  if (selectCallCount === 1) {
                    return {
                      data: opts.exactMatch ?? null,
                      error: opts.exactErr ?? null,
                    };
                  }
                  return {
                    data: opts.winnerRow ?? { id: 'winner-master-id' },
                    error: null,
                  };
                },
              };
            },
          };
        },
        upsert(payload: Record<string, unknown>, options: unknown) {
          capturedUpserts.push({ payload, options });
          return {
            select(_cols: string) {
              return Promise.resolve({
                data: opts.upsertRows ?? [{ id: 'created-master-id' }],
                error: null,
              });
            },
          };
        },
      };
    },
    async rpc(fn: string, args: Record<string, unknown>) {
      capturedRpcCalls.push({ fn, args });
      return {
        data: opts.fuzzyMatches ?? [],
        error: opts.fuzzyErr ?? null,
      };
    },
  } as unknown as RateSupabaseClient;

  return { client, capturedUpserts, capturedRpcCalls };
}

interface LabeledProductPair {
  id: string;
  titleA: string;
  titleB: string;
  shouldMatchCanonicalCluster: boolean;
}

const LABELED_ENTITY_RESOLUTION_BENCHMARK: ReadonlyArray<LabeledProductPair> = [
  // "+" marks a Plus model and must not collapse onto the base model (#597).
  {
    id: 'pair-plus-1-redmi-note13-pro-plus-vs-pro',
    titleA: 'Xiaomi Redmi Note 13 Pro+ 5G 8GB 256GB Chính hãng',
    titleB: 'Xiaomi Redmi Note 13 Pro 5G 8GB 256GB Chính hãng',
    shouldMatchCanonicalCluster: false,
  },
  {
    id: 'pair-plus-2-s24-plus-sign-vs-s24',
    titleA: 'Samsung Galaxy S24+ 12GB 256GB Chính hãng',
    titleB: 'Samsung Galaxy S24 8GB 256GB Chính hãng',
    shouldMatchCanonicalCluster: false,
  },
  {
    id: 'pair-plus-4-redmi-note13-pro-plus-sign-vs-word',
    titleA: 'Xiaomi Redmi Note 13 Pro+ 5G 8GB 256GB Chính hãng',
    titleB: 'Xiaomi Redmi Note 13 Pro Plus 5G 8GB 256GB Chính hãng',
    shouldMatchCanonicalCluster: true,
  },
  {
    id: 'pair-plus-5-redmi-note13-pro-plus-word-vs-pro',
    titleA: 'Xiaomi Redmi Note 13 Pro Plus 5G 8GB 256GB Chính hãng',
    titleB: 'Xiaomi Redmi Note 13 Pro 5G 8GB 256GB Chính hãng',
    shouldMatchCanonicalCluster: false,
  },
  {
    id: 'pair-plus-3-s24-plus-sign-vs-word',
    titleA: 'Samsung Galaxy S24+ 12GB 256GB Chính hãng',
    titleB: 'Samsung Galaxy S24 Plus 12GB 256GB Chính hãng',
    shouldMatchCanonicalCluster: true,
  },
  {
    id: 'pair-1-iphone16pm-256-shopee-vs-tiki',
    titleA: '[Mã ELBAU5 giảm 5%] Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    titleB: 'Apple iPhone 16 Pro Max 256GB Titan Tự Nhiên - Hàng Chính Hãng VN/A',
    shouldMatchCanonicalCluster: true,
  },
  {
    id: 'pair-2-s24ultra-256-cellphones-vs-tgdd',
    titleA: 'Điện thoại Samsung Galaxy S24 Ultra 5G 12GB/256GB Chính hãng',
    titleB: 'Samsung Galaxy S24 Ultra 12GB RAM 256GB ROM Bảo hành 12 tháng',
    shouldMatchCanonicalCluster: true,
  },
  {
    id: 'pair-3-xiaomi15ultra-512-lazada-vs-hoangha',
    titleA: 'Điện thoại Xiaomi 15 Ultra 5G (16GB/512GB) Chính hãng DGW',
    titleB: 'Xiaomi 15 Ultra 16GB 512GB Hàng chính hãng nguyên seal',
    shouldMatchCanonicalCluster: true,
  },
  {
    id: 'pair-4-macbook-air-m4-256-fpt-vs-phongvu',
    titleA: 'Laptop Apple MacBook Air M4 13 inch 16GB/256GB Chính hãng SA/A',
    titleB: 'Apple MacBook Air 13 inch M4 2025 16GB RAM 256GB SSD',
    shouldMatchCanonicalCluster: true,
  },
  {
    id: 'pair-5-ipad-pro-m4-256-shopee-vs-didongviet',
    titleA: 'Máy tính bảng Apple iPad Pro M4 11 inch WiFi 256GB Chính hãng',
    titleB: 'Apple iPad Pro 11 inch M4 2024 WiFi 256GB Nguyên Seal',
    shouldMatchCanonicalCluster: true,
  },
  {
    id: 'pair-6-airpods-pro-2-usbc-shopee-vs-tiki',
    titleA: 'Tai nghe Bluetooth Apple AirPods Pro 2 (USB-C) Chính hãng VN/A',
    titleB: 'Tai nghe không dây Apple AirPods Pro Gen 2 MagSafe Type-C',
    shouldMatchCanonicalCluster: true,
  },
  {
    id: 'pair-7-storage-mismatch-256-vs-512',
    titleA: 'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    titleB: 'Điện thoại Apple iPhone 16 Pro Max 512GB Chính hãng VN/A',
    shouldMatchCanonicalCluster: false,
  },
  {
    id: 'pair-8-tier-mismatch-pro-vs-promax',
    titleA: 'Điện thoại Apple iPhone 16 Pro 256GB Chính hãng VN/A',
    titleB: 'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    shouldMatchCanonicalCluster: false,
  },
  {
    id: 'pair-9-tier-mismatch-s24plus-vs-s24ultra',
    titleA: 'Điện thoại Samsung Galaxy S24 Plus 256GB Chính hãng',
    titleB: 'Điện thoại Samsung Galaxy S24 Ultra 256GB Chính hãng',
    shouldMatchCanonicalCluster: false,
  },
  {
    id: 'pair-10-condition-mismatch-new-vs-likenew99',
    titleA: 'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A Mới 100%',
    titleB: 'Điện thoại Apple iPhone 16 Pro Max 256GB Likenew 99% Zin Nguyên Bản',
    shouldMatchCanonicalCluster: false,
  },
  {
    id: 'pair-11-condition-mismatch-new-vs-used',
    titleA: 'Điện thoại Samsung Galaxy S24 Ultra 256GB Chính hãng',
    titleB: 'Điện thoại Samsung Galaxy S24 Ultra 256GB Máy cũ đã qua sử dụng',
    shouldMatchCanonicalCluster: false,
  },
  {
    id: 'pair-12-origin-mismatch-vna-vs-lla-imported',
    titleA: 'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    titleB: 'Điện thoại Apple iPhone 16 Pro Max 256GB Bản Mỹ LL/A Xách tay',
    shouldMatchCanonicalCluster: false,
  },
];

async function runEntityMatcherSuite() {
  console.log(
    '🧪 Running EntityMatcher 3-Tier & Condition/Origin Verification Suite (Audit C6)...'
  );
  const normalizer = new ProductNormalizer();
  const offlineEnricher = new AiSpecEnricher({ apiKey: '' });

  // 1. Condition & Origin Detection (Audit C6)
  assert.equal(
    detectProductCondition('Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A'),
    'new'
  );
  assert.equal(
    detectProductCondition(
      'Điện thoại Samsung Galaxy S24 Ultra 256GB Mới 100% - Hỗ trợ thu cũ đổi mới'
    ),
    'new',
    'Trade-in promotion ("thu cũ đổi mới") must not misclassify a new phone as used'
  );
  for (const description of [
    'Nhận thu máy cũ giá cao',
    'Hỗ trợ thu mua máy cũ, trả góp 0%',
    'Thu cũ lên đời, bảo hành 12 tháng',
    'Đổi máy cũ lấy máy mới tại cửa hàng',
    'Thu máy cũ đổi máy mới, trợ giá',
    'Thu mua máy cũ giá cao',
    'Mới 100% - Thu mua điện thoại cũ giá cao',
  ]) {
    assert.equal(
      detectProductCondition('Điện thoại Samsung Galaxy S24 Ultra 256GB', description),
      'new',
      `A trade-in offer (${description}) does not make a new listing used (DOS/Rate#1430)`
    );
  }
  assert.equal(
    detectProductCondition('Điện thoại Samsung Galaxy S24 Ultra 256GB', 'Máy cũ, pin 90%'),
    'used'
  );
  // A new device's title offering a trade-in in any order stays new (DOS/Rate#1430).
  for (const title of [
    'Samsung Galaxy S24 Ultra 256GB - Trợ giá lên đời máy cũ',
    'Samsung Galaxy S24 Ultra 256GB Lên đời máy cũ trợ giá 2 triệu',
    'Samsung Galaxy S24 Ultra 256GB Hỗ trợ đổi máy cũ',
    'iPhone 16 Pro Max 256GB Chính hãng VN/A - Đổi máy cũ',
    'iPhone 16 Pro Max 256GB Trợ giá máy cũ 1 triệu',
    'iPhone 16 Pro Max 256GB Thu cũ lên đời',
    'iPhone 16 Pro Max 256GB Máy cũ lên đời trợ giá',
    'iPhone 16 Pro Max 256GB Lên đời từ điện thoại cũ',
    'iPhone 16 Pro Max 256GB Thu đt cũ đổi mới',
    'iPhone 16 Pro Max 256GB Thu mua giá cao máy cũ',
    'iPhone 16 Pro Max 256GB Thu mua lại máy cũ',
    'iPhone 16 Pro Max 256GB Trợ giá 2 triệu cho máy cũ',
    'iPhone 16 Pro Max 256GB Lên đời - máy cũ trợ giá',
    'iPhone 16 Pro Max 256GB Lên-đời máy cũ',
  ]) {
    assert.equal(detectProductCondition(title), 'new', `${title} is a new device`);
  }
  // A real used listing stays used.
  for (const title of [
    'Điện thoại iPhone 12 Pro 128GB máy cũ đẹp',
    'iPhone 11 64GB Máy cũ giá rẻ bảo hành 3 tháng',
    'Samsung Galaxy S21 điện thoại cũ đã qua sử dụng',
    'Thanh lý máy cũ iPhone XS Max',
    'iPhone 13 cũ - máy cũ zin, trợ giá ship',
    // A warranty swap is not a trade-in, and a bare "hỗ trợ" is not a trade-in verb.
    'iPhone 11 64GB máy cũ đổi mới trong 30 ngày',
    'iPhone 12 Pro hỗ trợ máy cũ',
  ]) {
    assert.equal(detectProductCondition(title), 'used', `${title} is a used device`);
  }
  assert.equal(detectProductCondition('Điện thoại cũ đổi mới 99%'), 'like_new_99');
  for (const title of [
    'Tai nghe Apple AirPods Pro 2nd Gen USB-C Chính hãng VN/A',
    'Apple iPhone SE 2nd generation 64GB',
  ]) {
    assert.equal(detectProductCondition(title), 'new', `${title} is a new device`);
  }
  assert.equal(detectProductCondition('iPhone 13 128GB 2nd hand'), 'used');
  // A bare percentage is a spec or an ad, not a condition; one about the device is.
  assert.equal(
    detectProductCondition(
      'Tai nghe Anker Soundcore Liberty 4 NC Mới 100% Chống ồn 98% Chính hãng'
    ),
    'new'
  );
  assert.equal(detectProductCondition('iPhone 13 Pro 128GB máy 98% pin 99%'), 'like_new_99');
  assert.equal(
    detectProductCondition('Điện thoại Apple iPhone 15 Pro Max 256GB Likenew 99% Zin Nguyên Bản'),
    'like_new_99'
  );
  assert.equal(
    detectProductCondition('Điện thoại Samsung Galaxy S23 Ultra 256GB Hàng trưng bày 98%'),
    'like_new_99'
  );
  assert.equal(
    detectProductCondition('Điện thoại iPhone 14 Pro Max 128GB Máy cũ đã qua sử dụng'),
    'used'
  );
  assert.equal(
    detectProductCondition('Điện thoại Apple iPhone 15 Pro 256GB Hàng Tân Trang Apple CPO'),
    'refurbished'
  );

  // A unit whose warranty is already running is not a new device (DOS/Rate#4818).
  const activatedTitle =
    '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng';
  for (const title of [
    activatedTitle,
    activatedTitle.normalize('NFD'),
    'Samsung Galaxy S25 Ultra 256GB Kích T1',
    'Samsung Galaxy S25 Ultra 256GB kich t12/2026',
    'Samsung Galaxy S25 Ultra 256GB kích hoạt tháng 12',
    'Samsung Galaxy S25 Ultra 256GB kích tháng 9',
    'Samsung Galaxy S25 Ultra 256GB nguyên seal, kích BH',
    'Samsung Galaxy S25 Ultra 256GB [Đã kích]',
    'iPhone 16 128GB Đã kích hoạt online',
    'iPhone 16 128GB đã được kích hoạt',
    'iPhone 16 128GB ĐÃ ACTIVE',
    'iPhone 16 128GB 2 sim đã kích hoạt',
    'iPhone 16 active tháng 12',
    'iPhone 16 Active T12',
    'iPhone 16 kích hoạt bảo hành tháng 12',
    'iPhone 16 (kích 12/2026)',
    'iPhone 16 (KÍCH T.12)',
    'iPhone 16 đã bị kích hoạt',
    'Samsung S25 Ultra 12/256GB (kích t12)',
    'Samsung Z Fold7 đã kích hoạt',
    'Samsung Tab S10 kích BH',
    'iPhone 16 kích bảo hành 12/2026',
    'iPhone 16 (kích BH) nguyên seal',
    'iPhone 16 hàng đổi trả đã kích hoạt',
    '{ Kích T10 } Điện Thoại Samsung Galaxy S26 Ultra 5G 12GB/256GB Chính Hãng',
    'Samsung Galaxy S25 256GB tặng SIM 4G đã kích hoạt, máy kích t12',
    'Samsung Galaxy S25 Ultra 256GB kích hoạt t10',
    'Samsung Galaxy S25 Ultra 256GB máy kích',
    'iPhone 16 128GB máy kích hoạt',
    'iPhone 16 128GB (máy kích)',
    'iPhone 16 128GB máy kích online',
    'Samsung Galaxy S25 Ultra 256GB active online',
    'iPhone 16 128GB Active Online',
    'iPhone 16 128GB đã kích hoạt tặng ốp lưng',
    'iPhone 16 128GB đã kích hoạt nhận quà',
    'iPhone 16 128GB đã kích hoạt, tặng ốp lưng',
    'iPhone 16 128GB đã kích hoạt giảm 500K',
    '(kích t12), tặng ốp lưng Điện thoại Samsung Galaxy S25 Ultra 256GB',
    '(kích t12) giảm 500K Điện thoại Samsung Galaxy S25 Ultra 256GB',
    'Samsung Galaxy S25 Ultra 256GB kích BH, giảm 500K',
    '(kích BH) tặng cường lực iPhone 16 128GB',
    'iPhone 16 128GB máy kích, tặng sạc',
    'iPhone 16 128GB máy kích tặng ốp lưng',
    'iPhone 16 128GB máy kích giảm 500K',
    '(máy kích) tặng ốp lưng iPhone 16 128GB',
    'Samsung Galaxy S25 Ultra 256GB active online, tặng ốp',
    'Samsung Galaxy S25 Ultra 256GB active online giảm 500K',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (kích t12)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (kích BH)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (đã kích BH)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (máy kích)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (máy kích online)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (active online)',
    'MacBook Air M1 256GB (đã kích hoạt)',
    'MacBook Air M1 256GB cài sẵn Office bản quyền, máy (đã kích hoạt)',
  ]) {
    assert.equal(detectProductCondition(title), 'like_new_99', `${title} is an activated unit`);
  }
  for (const title of [
    'Samsung Galaxy S25 Ultra 256GB chưa kích hoạt',
    'Samsung Galaxy S25 Ultra 256GB chưa kích BH',
    'Samsung Galaxy S25 Ultra 256GB chưa được kích hoạt bảo hành',
    'iPhone 16 128GB chưa active',
    'iPhone 16 128GB hỗ trợ kích hoạt bảo hành',
    'iPhone 16 128GB hỗ trợ kích BH',
    'iPhone 16 128GB có thể đã kích hoạt',
    'Tivi Samsung 55 inch kích thước 1230 x 707 mm',
    'Kích thước T12 - Đèn LED 1m2',
    'Kích thủy lực 12 tấn',
    'Tã dán Huggies Skin Perfect giảm kích ứng da',
    'Tai nghe Bluetooth Xiaomi Redmi Buds 8 Active',
    'Laptop Dell Inspiron 15 đã kích hoạt Windows 11 bản quyền',
    'SIM 4G Viettel đã kích hoạt',
    'Samsung Galaxy S25 nguyên seal chưa hề kích BH',
    'iPhone 16 chưa từng kích BH',
    'iPhone 16 chưa bị kích bảo hành',
    'iPhone 16 ko kích bh',
    'iPhone 16 hàng mới k kích bảo hành',
    'iPhone 16 chưa hề kích tháng 12',
    'iPhone 16 chưa-kích BH',
    'Cam kết không phải hàng đã kích hoạt - iPhone 16',
    'iPhone 16 chính hãng, không bán máy đã kích',
    'Điện thoại Samsung Galaxy A16 - Kích bảo hành điện tử',
    'Máy lọc nước Karofi - Kích bảo hành 36 tháng',
    'iPhone 16 miễn phí kích BH',
    'iPhone 16 hỗ trợ khách kích BH',
    'Mua iPhone 16 kích hoạt tháng 12 nhận quà',
    'Galaxy S25 ưu đãi kích hoạt tháng 1 tặng Samsung Care+',
    'MacBook Air M4 cài sẵn Office đã kích hoạt',
    'Laptop Asus Vivobook Windows 11 bản quyền đã kích hoạt',
    'Laptop Dell đã kích hoạt Microsoft Office Home',
    'Đồng hồ định vị trẻ em tặng SIM đã kích hoạt',
    'Camera Imou đã kích hoạt cloud 1 năm',
    'Con đội ô tô kích T2',
    'Loa kéo đã kích bass',
    'iPhone 16 chưa active/kích BH',
    'iPhone 16 tặng SIM 4G/5G đã kích hoạt',
    'Điện thoại Nokia 105 kèm 1 SIM 4G đã kích hoạt',
    'Samsung Galaxy S25 - Kích BH 12T',
    'iPhone 16 Nguyên seal - Kích BH Apple 12 tháng',
    'iPhone 16 Chính hãng VN/A, Kích bảo hành toàn cầu',
    'Điện thoại Nokia 105 4G - Kích BH bằng SMS',
    'iPhone 16 128GB - Kích hoạt tháng 12 - Nhận quà 2 triệu',
    'Samsung Galaxy S25 [Kích T12 - Nhận Ngay Samsung Care+]',
    'Samsung Galaxy S25 (Kích hoạt từ tháng 12) nhận e-voucher',
    'iPhone 16 128GB - Giảm 500K kích hoạt tháng 12',
    'iPhone 16 Deal kích hoạt tháng 12',
    'Tai nghe Xiaomi Redmi Buds 6 Active Tháng 12 sale',
    'Đồng hồ thông minh Xiaomi Redmi Watch 5 Active T12',
    'Tai nghe Xiaomi đã Active Noise Cancelling',
    'Điện thoại Samsung Galaxy A16 128GB tặng SIM 4G đã kích hoạt',
    // PR #4830 P2 refinements: comma-separated activation promo / inline discount and parenthetical software license notes.
    'iPhone 16 128GB - Kích hoạt tháng 12, tặng Care+',
    'iPhone 16 128GB - Máy kích hoạt tháng 12, tặng Care+',
    'iPhone 16 128GB - Kích hoạt tháng 12 giảm 500K',
    'iPhone 16 128GB - Kích hoạt tháng 12, giảm 500K',
    'MacBook Air M1 256GB cài sẵn Office bản quyền (đã kích hoạt)',
    'MacBook Air M4 cài sẵn Office 365 (đã kích hoạt sẵn)',
    'MacBook Pro M3 512GB cài sẵn Windows 11 bản quyền [đã active]',
    'iPhone 16 128GB hỗ trợ active online',
    'iPhone 16 128GB chưa active online',
    'iPhone 16 128GB không bán máy kích',
    'Máy kích điện 12V 1000W',
    'Máy kích wifi Xiaomi AC1200',
    'Máy tính bảng Samsung Galaxy Tab, máy kích cỡ 11 inch',
    'Samsung Galaxy A16 máy kích hoạt bảo hành điện tử 12 tháng',
    'iPhone 16 Mới 100%, máy kích hoạt khi nhận hàng',
    'iPhone 16 Pro - Máy kích hoạt lần đầu khi mở hộp',
    'iPhone 16 tặng SIM 4G (đã kích hoạt)',
    'iPhone 16 kèm eSIM data (đã kích hoạt)',
  ]) {
    assert.equal(detectProductCondition(title), 'new', `${title} is not an activated unit`);
  }
  const plainTitle = 'Điện thoại Samsung Galaxy S25 Ultra 256GB';
  assert.equal(
    detectProductCondition(
      plainTitle,
      'Sản phẩm mới nguyên seal, chưa qua sử dụng đã được kích hoạt bảo hành điện tử online'
    ),
    'like_new_99'
  );
  for (const description of [
    'Sản phẩm có thể đã được kích hoạt bảo hành điện tử để hưởng ưu đãi',
    'Trong một số trường hợp sản phẩm đã được kích hoạt bảo hành tham gia khuyến mãi',
    'Không đổi trả sản phẩm đã được kích hoạt bảo hành',
    'Những sản phẩm đã được kích hoạt bảo hành sẽ không được đổi trả',
    'Không áp dụng cho máy đã được kích hoạt bảo hành',
    'Đối với các sản phẩm đã được kích hoạt bảo hành',
    'Quý khách không được trả lại sản phẩm nguyên hộp đã được kích hoạt bảo hành',
    'Sản phẩm đã được kích hoạt bảo hành sẽ không được đổi trả',
    'Kiểm tra máy đã được kích hoạt bảo hành hay chưa',
    'Không áp dụng đổi trả:\n- Sản phẩm đã được kích hoạt bảo hành',
    'Không đổi trả khi đã bóc seal, đã qua kiểm tra và đã ACTIVE.',
    'Bảo hành 12 tháng kể từ ngày kích hoạt bảo hành',
  ]) {
    assert.equal(detectProductCondition(plainTitle, description), 'new', description);
  }

  assert.equal(
    detectProductOrigin('Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A'),
    'official_vna'
  );
  assert.equal(
    detectProductOrigin('Điện thoại Apple iPhone 16 Pro Max 256GB Bản Mỹ LL/A Xách tay'),
    'imported'
  );
  assert.equal(
    detectProductOrigin('Điện thoại Xiaomi 15 Pro 256GB Nội địa Trung nguyên seal'),
    'imported'
  );
  assert.equal(detectProductOrigin('Điện thoại Samsung Galaxy S24 Ultra 256GB'), 'unknown');

  const likeNewCandidate = normalizer.normalize(
    createShopeeListing('Điện thoại Apple iPhone 16 Pro Max 256GB Likenew 99% Bản Mỹ LL/A')
  );
  assert.equal(likeNewCandidate.condition, 'like_new_99');
  assert.equal(likeNewCandidate.origin, 'imported');
  assert.equal(
    likeNewCandidate.needs_review,
    true,
    'Non-new listings must set needs_review = true so they never auto-publish'
  );
  // Storage parsing is unchanged by the size regex's digit lookbehind, and a
  // title with a huge digit run (CodeQL polynomial-regex input) stays fast.
  assert.equal(
    normalizer.normalize(createShopeeListing('Samsung Galaxy A55 8GB RAM 256GB')).storage_gb,
    256
  );
  assert.equal(
    normalizer.normalize(createShopeeListing('Apple MacBook Pro M4 1,5TB SSD')).storage_gb,
    1536
  );
  assert.equal(
    normalizer.normalize(createShopeeListing('Xiaomi Redmi Note 13 8GB / 512 GB')).storage_gb,
    512
  );
  assertLinearTime(
    'a 50k-digit title must not hang the storage parser',
    count => {
      const titles = [
        ...['1', 'ROM:', 'dung lượng'].map(
          marker => `Samsung Galaxy ${marker}${' '.repeat(count)}x`
        ),
        `Samsung Galaxy ${'9'.repeat(count)}`,
      ];
      return () => {
        for (const title of titles) normalizer.normalize(createShopeeListing(title));
      };
    },
    50_000,
    REDOS_LINEAR_OPTIONS
  );
  // normalize() cuts a title at 1000 characters: a second check at the cut keeps a quadratic
  // pass after it visible.
  assertLinearTime(
    'a title at the 1000-character cut must not hang the storage parser',
    count => {
      const titles = [
        ...['1', 'ROM:', 'dung lượng'].map(
          marker => `Samsung Galaxy ${marker}${' '.repeat(count)}x`
        ),
        `Samsung Galaxy ${'9'.repeat(count)}`,
      ];
      return () => {
        for (const title of titles) normalizer.normalize(createShopeeListing(title));
      };
    },
    1_000,
    REDOS_LINEAR_OPTIONS
  );
  console.log('  ✅ [1/7] ProductCondition & ProductOrigin detection (Audit C6) passed');

  // 2. Tier 1 Deterministic Exact Match
  const s24New = normalizer.normalize(
    createShopeeListing('Điện thoại Samsung Galaxy S24 Ultra 12GB RAM 256GB Chính hãng VN/A')
  );
  assert.equal(s24New.condition, 'new');
  assert.equal(s24New.origin, 'official_vna');
  assert.equal(s24New.needs_review, false);

  const tier1Db = createMockSupabase({
    exactMatch: {
      id: 'master-exact-1',
      name: 'Samsung Galaxy S24 Ultra 256GB',
      model_key: 'samsung:galaxy-s24-ultra:256gb',
    },
  });
  const tier1Matcher = new EntityMatcher(tier1Db.client, offlineEnricher);
  const tier1Res = await tier1Matcher.resolveOrCreateMasterProduct(s24New);
  assert.deepEqual(tier1Res, { masterId: 'master-exact-1', isNew: false });
  assert.equal(tier1Db.capturedRpcCalls.length, 0, 'Tier 1 hit must not call Tier 2 RPC');
  console.log('  ✅ [2/7] Tier 1 deterministic model_key match passed');

  // 3. Tier 2 Fuzzy Match (>= 0.70 accepted; 0.65..0.69 ambiguous -> draft)
  const tier2AcceptDb = createMockSupabase({
    fuzzyMatches: [
      {
        master_id: 'master-fuzzy-75',
        name: 'Samsung Galaxy S24 Ultra 256GB',
        similarity: 0.75,
      },
    ],
  });
  const tier2AcceptMatcher = new EntityMatcher(tier2AcceptDb.client, offlineEnricher);
  const tier2AcceptRes = await tier2AcceptMatcher.resolveOrCreateMasterProduct(s24New);
  assert.deepEqual(tier2AcceptRes, { masterId: 'master-fuzzy-75', isNew: false });
  assert.equal(
    tier2AcceptDb.capturedRpcCalls[0]?.args.p_similarity_threshold,
    ENTITY_MATCH_CANDIDATE_FLOOR
  );
  assert.equal(ENTITY_MATCH_ACCEPT_THRESHOLD, 0.7);

  const tier2AmbiguousDb = createMockSupabase({
    fuzzyMatches: [
      {
        master_id: 'master-fuzzy-67',
        name: 'Samsung Galaxy S24 Plus 256GB',
        similarity: 0.67,
      },
    ],
  });
  const tier2AmbiguousMatcher = new EntityMatcher(tier2AmbiguousDb.client, offlineEnricher);
  const tier2AmbiguousRes = await tier2AmbiguousMatcher.resolveOrCreateMasterProduct(s24New);
  assert.equal(tier2AmbiguousRes.isNew, true);
  assert.equal(
    tier2AmbiguousDb.capturedUpserts[0]?.payload.status,
    'draft',
    'Ambiguous Tier 2 similarity (0.65..0.69) must seed new Master Product as draft'
  );
  // DOS/Rate#1200 (#1105 option (a)): a title with no storage never links to a sized
  // master; it seeds a draft. A ':unknown' master still takes it, and earbuds keep
  // their legacy ':64gb' seed keys.
  const zenbookBare = normalizer.normalize(
    createShopeeListing('Laptop ASUS Zenbook S 14 UX5406AA-SU348W')
  );
  assert.equal(zenbookBare.storage_gb, null);
  const zenbook1tb = {
    master_id: 'master-zenbook-1tb',
    name: 'Asus Zenbook S 14 1TB',
    similarity: 0.86,
    model_key: 'asus:zenbook-s-14:1024gb',
  };
  const storagelessDb = createMockSupabase({ fuzzyMatches: [zenbook1tb] });
  const storagelessRes = await new EntityMatcher(
    storagelessDb.client,
    offlineEnricher
  ).resolveOrCreateMasterProduct(zenbookBare);
  assert.equal(storagelessRes.isNew, true, 'a storage-less title must not link to the 1TB master');
  assert.notEqual(storagelessRes.masterId, 'master-zenbook-1tb');
  assert.equal(storagelessDb.capturedUpserts[0]?.payload.model_key, 'asus:zenbook-s-14:unknown');
  assert.equal(storagelessDb.capturedUpserts[0]?.payload.status, 'draft');

  const unknownMasterRes = await new EntityMatcher(
    createMockSupabase({
      fuzzyMatches: [
        zenbook1tb,
        {
          master_id: 'master-zenbook-unknown',
          name: 'Asus Zenbook S 14',
          similarity: 0.8,
          model_key: 'asus:zenbook-s-14:unknown',
        },
      ],
    }).client,
    offlineEnricher
  ).resolveOrCreateMasterProduct(zenbookBare);
  assert.deepEqual(unknownMasterRes, { masterId: 'master-zenbook-unknown', isNew: false });

  // A title that states its storage matches a sized master as before.
  const zenbookSized = normalizer.normalize(
    createShopeeListing('Laptop ASUS Zenbook S 14 UX5406AA 32GB 1TB')
  );
  const sizedRes = await new EntityMatcher(
    createMockSupabase({ fuzzyMatches: [zenbook1tb] }).client,
    offlineEnricher
  ).resolveOrCreateMasterProduct(zenbookSized);
  assert.deepEqual(sizedRes, { masterId: 'master-zenbook-1tb', isNew: false });

  const earbuds = normalizer.normalize(createShopeeListing('Tai nghe Sony WF-1000XM5 chính hãng'));
  assert.equal(earbuds.storage_gb, null);
  const earbudsRes = await new EntityMatcher(
    createMockSupabase({
      fuzzyMatches: [
        {
          master_id: 'master-wf1000xm5',
          name: 'Sony WF-1000XM5',
          similarity: 0.9,
          model_key: 'sony:wf-1000xm5:64gb',
        },
      ],
    }).client,
    offlineEnricher
  ).resolveOrCreateMasterProduct(earbuds);
  assert.deepEqual(earbudsRes, { masterId: 'master-wf1000xm5', isNew: false });
  // Watches too: a line with one storage and no only_storage_gb benchmark (Series 9)
  // still takes its legacy sized seed.
  const watch = normalizer.normalize(createShopeeListing('Apple Watch Series 9 41mm GPS'));
  assert.equal(watch.storage_gb, null);
  const watchRes = await new EntityMatcher(
    createMockSupabase({
      fuzzyMatches: [
        {
          master_id: 'master-series-9-41',
          name: 'Apple Watch Series 9 41mm',
          similarity: 0.9,
          model_key: 'apple:watch-series-9-41mm:64gb',
        },
      ],
    }).client,
    offlineEnricher
  ).resolveOrCreateMasterProduct(watch);
  assert.deepEqual(watchRes, { masterId: 'master-series-9-41', isNew: false });
  // DOS/Rate#1196: an unknown 5G stays null through the normalizer, the enricher and the
  // seed; known values are kept.
  const no5gInfo = normalizer.normalize(createShopeeListing('Samsung Galaxy A26 128GB'));
  assert.equal(no5gInfo.has_5g, null, 'a phone title with no 5G says nothing about it');
  assert.deepEqual(no5gInfo.specifications.cellular ?? {}, {});
  assert.equal(
    normalizer.normalize(createShopeeListing('Samsung Galaxy A26 128GB 5 G')).has_5g,
    true
  );
  assert.equal(
    normalizer.normalize(createShopeeListing('Samsung Galaxy A26 5 GB RAM')).has_5g,
    null
  );
  assert.equal(
    normalizer.normalize(createShopeeListing('Samsung Galaxy A26 5G 128GB')).has_5g,
    true
  );
  assert.equal(normalizer.normalize(createShopeeListing('Xiaomi Pad 7 128GB')).has_5g, null);
  assert.equal(
    normalizer.normalize(createShopeeListing('Laptop ASUS Vivobook 15 X1504VA 512GB')).has_5g,
    false
  );
  assert.equal(
    normalizer.normalize(createShopeeListing('Samsung Galaxy S24 Ultra 256GB')).has_5g,
    true,
    'a registry model keeps its known 5G'
  );
  const enrichedNo5g = await offlineEnricher.enrichCandidate(no5gInfo, 'Samsung Galaxy A26 128GB');
  assert.equal(enrichedNo5g.has_5g, null, 'the enricher must not turn an unknown 5G into false');
  assert.equal(
    (await offlineEnricher.enrichCandidate({ ...no5gInfo, has_5g: false })).has_5g,
    false
  );
  assert.equal((await offlineEnricher.enrichCandidate({ ...no5gInfo, has_5g: true })).has_5g, true);
  const no5gSeedDb = createMockSupabase();
  await new EntityMatcher(no5gSeedDb.client, offlineEnricher).resolveOrCreateMasterProduct(
    no5gInfo
  );
  assert.equal(no5gSeedDb.capturedUpserts[0]?.payload.has_5g, null);
  const known5gSeedDb = createMockSupabase();
  await new EntityMatcher(known5gSeedDb.client, offlineEnricher).resolveOrCreateMasterProduct(
    normalizer.normalize(createShopeeListing('Samsung Galaxy A26 5G 128GB'))
  );
  assert.equal(known5gSeedDb.capturedUpserts[0]?.payload.has_5g, true);
  console.log('  ✅ [3/7] Tier 2 fuzzy match threshold & ambiguous draft fallback passed');

  // 4. Tier 3 Creation Status: benchmark_registry (new) -> published; non-new or crawled_title -> draft
  const tier3PublishedDb = createMockSupabase();
  const tier3PublishedMatcher = new EntityMatcher(tier3PublishedDb.client, offlineEnricher);
  await tier3PublishedMatcher.resolveOrCreateMasterProduct(s24New);
  assert.equal(
    tier3PublishedDb.capturedUpserts[0]?.payload.status,
    'published',
    'Verified benchmark_registry + new condition + confident storage must seed as published'
  );

  const tier3LikeNewDb = createMockSupabase();
  const tier3LikeNewMatcher = new EntityMatcher(tier3LikeNewDb.client, offlineEnricher);
  await tier3LikeNewMatcher.resolveOrCreateMasterProduct(likeNewCandidate);
  assert.equal(
    tier3LikeNewDb.capturedUpserts[0]?.payload.status,
    'draft',
    'Like-new / used listing must seed as draft even when model is in benchmark registry'
  );

  const unverifiedModelCandidate = normalizer.normalize(
    createShopeeListing('Điện thoại Tecno Camon 30 Premier 5G 12GB/512GB Chính hãng')
  );
  assert.equal(unverifiedModelCandidate.is_benchmark_enriched, false);
  assert.equal(unverifiedModelCandidate.spec_source, 'crawled_title');
  const tier3UnverifiedDb = createMockSupabase();
  const tier3UnverifiedMatcher = new EntityMatcher(tier3UnverifiedDb.client, offlineEnricher);
  await tier3UnverifiedMatcher.resolveOrCreateMasterProduct(unverifiedModelCandidate);
  assert.equal(
    tier3UnverifiedDb.capturedUpserts[0]?.payload.status,
    'draft',
    'Unverified crawled_title specs must seed as draft'
  );
  console.log('  ✅ [4/7] Tier 3 creation status rules (published vs draft) passed');

  // 5. Race Condition Winner Refetch
  const raceDb = createMockSupabase({
    upsertRows: [], // Empty array simulates ignoreDuplicates conflict when another worker won the race
    winnerRow: { id: 'winner-from-concurrent-worker' },
  });
  const raceMatcher = new EntityMatcher(raceDb.client, offlineEnricher);
  const raceRes = await raceMatcher.resolveOrCreateMasterProduct(s24New);
  assert.deepEqual(raceRes, {
    masterId: 'winner-from-concurrent-worker',
    isNew: false,
  });
  console.log('  ✅ [5/7] Concurrent worker race-condition winner refetch passed');

  // 6. Labeled Cross-Platform SKU Pair Precision / Recall Benchmark (Audit C6)
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (const pair of LABELED_ENTITY_RESOLUTION_BENCHMARK) {
    const candA = normalizer.normalize(createShopeeListing(pair.titleA));
    const candB = normalizer.normalize(createShopeeListing(pair.titleB));
    const sameModelKey = candA.model_key === candB.model_key;
    const sameCondition = candA.condition === candB.condition;
    const incompatibleOrigin =
      (candA.origin === 'official_vna' && candB.origin === 'imported') ||
      (candA.origin === 'imported' && candB.origin === 'official_vna');
    const predictedMatch =
      sameModelKey &&
      sameCondition &&
      !incompatibleOrigin &&
      !candA.needs_review &&
      !candB.needs_review;

    if (pair.shouldMatchCanonicalCluster && predictedMatch) tp += 1;
    else if (!pair.shouldMatchCanonicalCluster && predictedMatch) fp += 1;
    else if (!pair.shouldMatchCanonicalCluster && !predictedMatch) tn += 1;
    else fn += 1;
  }
  const precision = tp / Math.max(1, tp + fp);
  const recall = tp / Math.max(1, tp + fn);
  const f1 = (2 * precision * recall) / Math.max(1e-9, precision + recall);
  assert.equal(precision, 1, `Expected 100% precision on SKU benchmark, got ${precision}`);
  assert.equal(recall, 1, `Expected 100% recall on SKU benchmark, got ${recall}`);
  assert.equal(f1, 1);
  assert.equal(tp + tn, LABELED_ENTITY_RESOLUTION_BENCHMARK.length);
  console.log(
    `  ✅ [6/7] Labeled SKU pair benchmark (${LABELED_ENTITY_RESOLUTION_BENCHMARK.length} pairs): Precision=${(precision * 100).toFixed(0)}%, Recall=${(recall * 100).toFixed(0)}%, F1=${(f1 * 100).toFixed(0)}%`
  );

  // 7. Audit C8, T15 & Low Verification (Zod 4 JSON Schema, URL/Phone Redaction, MasterProductSchema defaults, Structured Logger)
  const parsedMaster = MasterProductSchema.parse({
    id: '018f1a50-0000-7000-8000-000000000001',
    brand: 'Apple',
    model: 'iPhone 16 Pro Max',
    model_key: 'apple:iphone-16-pro-max:256gb',
    name: 'Apple iPhone 16 Pro Max 256GB',
    slug: 'apple-iphone-16-pro-max-256gb',
  });
  assert.equal(parsedMaster.status, 'draft');
  assert.equal(parsedMaster.average_rating, null);
  // A master whose 5G is unknown parses (DOS/Rate#1196).
  assert.equal(
    MasterProductSchema.parse({
      id: '018f1a50-0000-7000-8000-000000000002',
      brand: 'Samsung',
      model: 'Galaxy A26',
      model_key: 'samsung:galaxy-a26:128gb',
      name: 'Samsung Galaxy A26 128GB',
      slug: 'samsung-galaxy-a26-128gb',
      has_5g: null,
    }).has_5g,
    null
  );

  const reviewJsonSchema = getAiReviewBatchJsonSchema();
  assert.equal(reviewJsonSchema.type, 'object');
  assert.ok(reviewJsonSchema.properties && 'reviews' in (reviewJsonSchema.properties as object));

  const specJsonSchema = getAiSpecEnrichmentJsonSchema();
  assert.equal(specJsonSchema.type, 'object');
  assert.ok(specJsonSchema.properties && 'specifications' in (specJsonSchema.properties as object));

  const sanitizedSummary = sanitizeAiGeneratedText(
    '<b>Máy tốt</b> nhưng liên hệ Zalo 0912.345.678 hoặc +84 987 654 321 tại https://phishing.example.com/deal và shopee.vn/fake-shop để nhận quà!'
  );
  assert.ok(!sanitizedSummary.includes('0912.345.678'));
  assert.ok(!sanitizedSummary.includes('987 654 321'));
  assert.doesNotMatch(sanitizedSummary, /phishing\.example\.com/);
  assert.ok(!sanitizedSummary.includes('shopee.vn/fake-shop'));
  assert.ok(sanitizedSummary.includes('[phone-removed]'));
  assert.ok(sanitizedSummary.includes('[link-removed]'));

  const delay0 = computeRetryDelayMs(0, 250, 2000, () => 0.5);
  const delay1 = computeRetryDelayMs(1, 250, 2000, () => 0.5);
  assert.ok(delay0 >= 125 && delay0 <= 250);
  assert.ok(delay1 >= 250 && delay1 <= 500);

  const testLogger = createImporterLogger('TestComponent', {
    runId: 'run-test-1',
    platform: 'shopee',
  });
  const entry = testLogger.formatEntry(
    'info',
    'test.redaction',
    'Connecting via http://user1:pass1@proxy.vn:8080 with Bearer secret_token_123 for buyer@example.com',
    { apiKey: 'sk-1234567890abcdef' } // gitleaks:allow -- fake key for the redaction test
  );
  assert.equal(entry.service, '@repo/crawlers');
  assert.equal(entry.run_id, 'run-test-1');
  assert.ok(entry.message.includes('http://u***:p***@proxy.vn:8080'));
  assert.ok(entry.message.includes('Bearer [REDACTED]'));
  assert.ok(entry.message.includes('b***@example.com'));
  assert.equal(entry.meta?.apiKey, '[REDACTED]');
  console.log(
    '  ✅ [7/7] Zod 4 JSON Schema, URL/phone prompt-injection filter, MasterProductSchema defaults & structured logger passed'
  );

  // 8. DOS/Rate#821: Tier 2 malformed fuzzy row filtering, Tier 3 image/spec bounds, and enrichMasterProductById zero/out-of-bounds fallback
  assert.equal(sanitizeHttpUrl('https://rate.vn/img/a.png'), 'https://rate.vn/img/a.png');
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeHttpUrl('[object Object]'), null);
  assert.deepEqual(
    sanitizeHttpUrlList([
      'https://rate.vn/img/1.png',
      '[object Object]',
      'javascript:alert(1)',
      'https://rate.vn/img/1.png',
    ]),
    ['https://rate.vn/img/1.png']
  );

  const malformedFuzzyDb = createMockSupabase({
    fuzzyMatches: [
      { master_id: '', name: 'Missing ID', similarity: 0.95 },
      { master_id: 'nan-sim', name: 'NaN Sim', similarity: Number.NaN },
      { master_id: 'valid-fuzzy-821', name: 'Samsung Galaxy S24 Ultra 256GB', similarity: 0.78 },
    ],
  });
  const malformedFuzzyMatcher = new EntityMatcher(malformedFuzzyDb.client, offlineEnricher);
  const malformedFuzzyRes = await malformedFuzzyMatcher.resolveOrCreateMasterProduct(s24New);
  assert.deepEqual(malformedFuzzyRes, { masterId: 'valid-fuzzy-821', isNew: false });

  const tier3BoundsDb = createMockSupabase();
  const tier3BoundsMatcher = new EntityMatcher(tier3BoundsDb.client, offlineEnricher);
  await tier3BoundsMatcher.resolveOrCreateMasterProduct({
    ...s24New,
    ram_gb: 0,
    storage_gb: 999_999,
    screen_size_inch: -5,
    battery_mah: 9_999_999,
    images: ['[object Object]', 'https://rate.vn/img/valid.png', 'javascript:void(0)'],
  });
  const seededRow = tier3BoundsDb.capturedUpserts[0]?.payload;
  assert.equal(seededRow?.ram_gb, null);
  assert.equal(seededRow?.storage_gb, null);
  assert.equal(seededRow?.screen_size_inch, null);
  assert.equal(seededRow?.battery_mah, null);
  assert.deepEqual(seededRow?.images, ['https://rate.vn/img/valid.png']);
  assert.equal(seededRow?.thumbnail, 'https://rate.vn/img/valid.png');

  // DOS/Rate#2868: a new master drops a picture the CDN reports dead, so the next one is its thumbnail.
  const deadImageDb = createMockSupabase();
  const deadImageMatcher = new EntityMatcher(deadImageDb.client, offlineEnricher, {
    imageProbe: async url => (url.includes('dead') ? 'dead' : 'ok'),
  });
  await deadImageMatcher.resolveOrCreateMasterProduct({
    ...s24New,
    images: ['https://cdn.example/dead-1.png', 'https://cdn.example/live-2.png'],
  });
  const deadImageRow = deadImageDb.capturedUpserts[0]?.payload;
  assert.deepEqual(deadImageRow?.images, ['https://cdn.example/live-2.png']);
  assert.equal(deadImageRow?.thumbnail, 'https://cdn.example/live-2.png');

  // DOS/Rate#3061: a candidate with 30 pictures and one dead keeps the other 29 (none dropped unprobed).
  const manyDb = createMockSupabase();
  const manyMatcher = new EntityMatcher(manyDb.client, offlineEnricher, {
    imageProbe: async url => (url.endsWith('/p3.png') ? 'dead' : 'ok'),
  });
  const thirty = Array.from({ length: 30 }, (_, i) => `https://cdn.example/p${i}.png`);
  await manyMatcher.resolveOrCreateMasterProduct({ ...s24New, images: thirty });
  const manyRow = manyDb.capturedUpserts[0]?.payload;
  assert.deepEqual(
    manyRow?.images,
    thirty.filter(u => !u.endsWith('/p3.png'))
  );

  let updatedRow821: Record<string, unknown> | undefined;
  let forwardedParams821: Record<string, unknown> | undefined;
  const enrichDb821 = {
    from(table: string) {
      assert.equal(table, 'master_products');
      return {
        select() {
          return {
            eq() {
              return {
                async maybeSingle() {
                  return {
                    data: {
                      id: 'master-821',
                      brand: 'Samsung',
                      model: 'Galaxy S24 Ultra',
                      storage_gb: 0,
                      ram_gb: 99999,
                      screen_size_inch: 0,
                      battery_mah: -100,
                      has_5g: false,
                      name: 'Samsung Galaxy S24 Ultra 256GB',
                      description: '',
                      colors: ['Titanium Gray'],
                      specifications: { category_slug: 'smartphones' },
                      key_specs: {},
                    },
                    error: null,
                  };
                },
              };
            },
          };
        },
        update(payload: Record<string, unknown>) {
          updatedRow821 = payload;
          return {
            async eq() {
              return { error: null };
            },
          };
        },
      };
    },
  } as unknown as RateSupabaseClient;
  const stubEnricher821 = {
    async fetchSpecsFromAi(params: Record<string, unknown>) {
      forwardedParams821 = params;
      return {
        ram_gb: 12,
        storage_gb: 256,
        screen_size_inch: 6.8,
        battery_mah: 5000,
        has_5g: true,
        specifications: { display: { size_inch: 6.8 } },
        key_specs: { ram: '12GB' },
      };
    },
  } as unknown as AiSpecEnricher;
  const enrichMatcher821 = new EntityMatcher(enrichDb821, stubEnricher821);
  assert.equal(await enrichMatcher821.enrichMasterProductById('master-821'), true);
  assert.equal(forwardedParams821?.storageGb, null);
  assert.equal(forwardedParams821?.ramGb, null);
  assert.equal(updatedRow821?.ram_gb, 12);
  assert.equal(updatedRow821?.storage_gb, 256);
  assert.equal(updatedRow821?.screen_size_inch, 6.8);
  assert.equal(updatedRow821?.battery_mah, 5000);
  // A stored has_5g = false wins over the AI's true, like the other columns (DOS/Rate#1451).
  assert.equal(updatedRow821?.has_5g, false);
  console.log('  ✅ [8/8] DOS/Rate#821 EntityMatcher bounds & HTTP URL sanitization passed');

  // 9. DOS/Rate#876: EntityMatcher URL C1 control/whitespace/port bounds, boolean numeric rejection & logger control-char sanitization
  assert.equal(
    sanitizeHttpUrl('https://rate.vn/img/\u0085bad.png'),
    null,
    'sanitizeHttpUrl must reject C1 control characters'
  );
  assert.equal(
    sanitizeHttpUrl('https://rate.vn/img/\u00A0bad.png'),
    null,
    'sanitizeHttpUrl must reject Unicode non-breaking space'
  );
  assert.equal(
    sanitizeHttpUrl('https://rate.vn:8443/img/bad.png'),
    null,
    'sanitizeHttpUrl must reject non-default ports'
  );
  assert.equal(
    toBoundedPositiveInt(true, 2048),
    null,
    'toBoundedPositiveInt must reject boolean true'
  );
  assert.equal(
    toBoundedPositiveNumber(true, 120),
    null,
    'toBoundedPositiveNumber must reject boolean true'
  );
  assert.equal(
    sanitizeAiGeneratedText('Máy\u0085rất\u0000tốt', Number.NaN),
    'Máy rất tốt',
    'sanitizeAiGeneratedText must strip C1 control chars and fall back to default maxLen when given NaN'
  );
  assert.equal(sanitizeAiGeneratedText('Máy rất tốt', true as unknown as number), 'Máy rất tốt');
  const ctrlLogger = createImporterLogger('Comp\u0000\nName', {
    runId: '  run\u0000\r\n123  ',
    jobId: '  job\u0085456  ',
    platform: '  shopee\u0007  ',
  });
  const ctrlEntry = ctrlLogger.formatEntry('info', '  evt\u0000\nname  ', 'ok');
  assert.equal(ctrlEntry.component, 'Comp Name');
  assert.equal(ctrlEntry.run_id, 'run 123');
  assert.equal(ctrlEntry.job_id, 'job 456');
  assert.equal(ctrlEntry.platform, 'shopee');
  assert.equal(ctrlEntry.event, 'evt name');
  console.log('  ✅ [9/9] DOS/Rate#876 EntityMatcher & Logger control-char/boolean bounds passed');

  // 10. DOS/Rate#1142: masters keep only the spec fields their category has.
  const enrichByCategory = async (
    row: Record<string, unknown>,
    aiResult: Record<string, unknown>
  ): Promise<Record<string, unknown> | undefined> => {
    let updated: Record<string, unknown> | undefined;
    const db = {
      from() {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }),
          }),
          update(payload: Record<string, unknown>) {
            updated = payload;
            return { eq: async () => ({ error: null }) };
          },
        };
      },
    } as unknown as RateSupabaseClient;
    const enricher = { fetchSpecsFromAi: async () => aiResult } as unknown as AiSpecEnricher;
    assert.equal(
      await new EntityMatcher(db, enricher).enrichMasterProductById(String(row.id)),
      true
    );
    return updated;
  };
  const phoneShapedAi = {
    ram_gb: 1,
    storage_gb: 64,
    screen_size_inch: 1,
    battery_mah: 515,
    has_5g: true,
    specifications: {
      display: { size_inch: 1, refresh_rate_hz: 60, ppi: 300 },
      hardware: { ram_gb: 1, storage_gb: 64, chipset: 'BES2700' },
      camera: { main_camera: '3 High-SNR Microphones' },
      cellular: { has_5g: true, bands_5g: 'n78', bands_4g: 'LTE' },
      battery: { capacity_mah: 515 },
      multimedia: { audio_features: 'ANC, LDAC' },
      connectivity: { bluetooth: '5.4', wlan: 'Auto Switch' },
    },
    key_specs: { screen: '1"', camera: 'Mic', ram: '1GB', storage: '64GB', battery: '515 mAh' },
  };
  const budsRow = await enrichByCategory(
    {
      id: 'buds-1142',
      brand: 'Samsung',
      model: 'Galaxy Buds3 Pro',
      name: 'Samsung Galaxy Buds3 Pro',
      ram_gb: 1,
      storage_gb: 64,
      screen_size_inch: 1,
      has_5g: false,
      specifications: { category_slug: 'earbuds', display: { size_inch: 1 } },
      key_specs: { ram: '1GB' },
    },
    phoneShapedAi
  );
  assert.equal(budsRow?.ram_gb, null, 'earbuds keep no RAM, even one stored before');
  assert.equal(budsRow?.storage_gb, null);
  assert.equal(budsRow?.screen_size_inch, null);
  assert.equal(budsRow?.has_5g, false);
  assert.equal(budsRow?.battery_mah, 515);
  const budsSpecs = budsRow?.specifications as Record<string, Record<string, unknown>>;
  assert.equal(budsSpecs.display, undefined);
  assert.deepEqual(budsSpecs.hardware, { chipset: 'BES2700' }, 'the audio chip stays');
  assert.equal(budsSpecs.camera, undefined);
  assert.equal(budsSpecs.cellular, undefined);
  assert.equal(budsSpecs.connectivity?.wlan, undefined);
  assert.equal(budsSpecs.connectivity?.bluetooth, '5.4');
  assert.equal(budsSpecs.multimedia?.audio_features, 'ANC, LDAC');
  assert.equal(budsSpecs.category_slug, 'earbuds');
  assert.deepEqual(budsRow?.key_specs, { battery: '515 mAh' });

  const watchRow = await enrichByCategory(
    {
      id: 'watch-1142',
      brand: 'Apple',
      model: 'Watch Ultra 2',
      name: 'Apple Watch Ultra 2 64GB',
      storage_gb: 64,
      has_5g: true,
      specifications: { category_slug: 'smartwatches' },
      key_specs: {},
    },
    phoneShapedAi
  );
  // A watch keeps its stored 5G facts (a few models have RedCap 5G); only the
  // page hides them, and the camera it cannot have is dropped.
  assert.equal(watchRow?.has_5g, true);
  assert.equal(watchRow?.storage_gb, 64);
  // Only an unknown (null) has_5g takes the AI's answer (DOS/Rate#1451).
  const unknown5gRow = await enrichByCategory(
    {
      id: 'phone-1451',
      brand: 'Samsung',
      model: 'Galaxy S24',
      name: 'Samsung Galaxy S24 256GB',
      has_5g: null,
      specifications: { category_slug: 'smartphones' },
      key_specs: {},
    },
    phoneShapedAi
  );
  assert.equal(unknown5gRow?.has_5g, true);
  const watchSpecs = watchRow?.specifications as Record<string, Record<string, unknown>>;
  assert.equal(watchSpecs.camera, undefined);
  assert.equal(watchSpecs.cellular?.has_5g, true);
  assert.equal(watchSpecs.cellular?.bands_5g, 'n78');
  assert.equal(watchSpecs.cellular?.bands_4g, 'LTE');
  assert.equal(watchSpecs.display?.size_inch, 1);

  // A category guessed from the title does not scope the write: a master
  // without a stored category keeps its RAM even when its name says "tai nghe".
  const guessedRow = await enrichByCategory(
    {
      id: 'guess-1142',
      brand: 'Samsung',
      model: 'Galaxy S25',
      name: 'Samsung Galaxy S25 tặng tai nghe Galaxy Buds',
      ram_gb: 12,
      storage_gb: 256,
      has_5g: true,
      specifications: {},
      key_specs: {},
    },
    phoneShapedAi
  );
  assert.equal(guessedRow?.ram_gb, 12);
  assert.equal(guessedRow?.storage_gb, 256);
  assert.equal(guessedRow?.has_5g, true);

  const budsInsertDb = createMockSupabase();
  await new EntityMatcher(budsInsertDb.client, offlineEnricher).resolveOrCreateMasterProduct({
    ...s24New,
    model_key: 'samsung:galaxy-buds3-pro',
    category_slug: 'earbuds',
    ram_gb: 1,
    storage_gb: 64,
    screen_size_inch: 1,
    has_5g: true,
  });
  const budsInsert = budsInsertDb.capturedUpserts[0]?.payload;
  assert.equal(budsInsert?.ram_gb, null);
  assert.equal(budsInsert?.storage_gb, null);
  assert.equal(budsInsert?.screen_size_inch, null);
  assert.equal(budsInsert?.has_5g, false);
  console.log('  ✅ [10/10] DOS/Rate#1142 category spec templates on master writes passed');

  // 11. DOS/Rate#2618: itemSlugFromExplicitItemKey parity and 50k adversarial linear time
  const slugCases: ReadonlyArray<readonly [string, string]> = [
    ['', ''],
    ['-', ''],
    ['---', ''],
    ['---vinhomes:grand-park---', 'vinhomes-grand-park'],
    ['---brand---name---', 'brand-name'],
    ['a--b--c', 'a-b-c'],
    ['  Hello World!  ', 'hello-world'],
    ['---___---', ''],
    ['a'.repeat(250), 'a'.repeat(200)],
  ];
  for (const [input, expected] of slugCases) {
    assert.equal(itemSlugFromExplicitItemKey(input), expected);
  }
  const adversarialSlugInputs: ReadonlyArray<readonly [string, string]> = [
    ['-'.repeat(50_000), ''],
    [`${'-'.repeat(50_000)}x`, 'x'],
    [`x${'-'.repeat(50_000)}y`, `x-${'y'}`],
    [`x${'-'.repeat(50_000)}`, 'x'],
    ['a'.repeat(50_000), 'a'.repeat(200)],
  ];
  for (const [input, expected] of adversarialSlugInputs) {
    assert.equal(itemSlugFromExplicitItemKey(input), expected);
    // DOS/Rate#3510: judged by growth (the input shrinks with count), not a millisecond budget.
    assertLinearTime(
      `itemSlugFromExplicitItemKey on ${input.length} chars`,
      count => {
        const shrunk = shrink(input, count, 50_000);
        return () => itemSlugFromExplicitItemKey(shrunk);
      },
      50_000,
      REDOS_LINEAR_OPTIONS
    );
  }
  console.log(
    '  ✅ [11/11] DOS/Rate#2618 itemSlugFromExplicitItemKey parity & 50k linear time passed'
  );
  console.log('🎉 All EntityMatcher & Open-Core Audit C6/C8/T15/Low tests passed!');
}

runEntityMatcherSuite().catch(err => {
  console.error(err);
  process.exit(1);
});
