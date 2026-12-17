import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  getMasterProductCategorySlug,
  type MasterProduct,
  type MerchantOffer,
} from '@/lib/rate-api';
import {
  parseMillimeterScopePin,
  scopeOffersByMillimeterPin,
  slugHasMillimeterPinConnectivityConflict,
  slugSatisfiesMillimeterPin,
} from '@/lib/alphanumeric-search';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import { handleMcpHttpPost, type McpDataReaders } from '@/server/rate/mcp';
import {
  buildMcpSpecScopePinSuffix,
  buildSoftSpecRecallQueries,
  filterAndRankMcpSearchCandidates,
  hasDefinitiveProductLevelConflict,
  inferExplicitTechCategoryFromQuery,
  isCoreTechDeviceCategory,
  isTechDeviceSearchCategory,
  parseMcpSearchSpecQualifiers,
  parseMcpSpecScopePin,
  scopeOffersByMcpSpecPin,
  slugHasExplicitConflictWithSpecPin,
  slugMatchesStorageFallbackForSpecPin,
  slugSatisfiesMcpSpecPin,
  stripSearchCategoryNoise,
} from '@/server/rate/mcp-search-scoring';

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCORING_SOURCE_PATH = path.resolve(
  CURRENT_DIR,
  '../mcp-search-scoring.ts'
);

function makeMcpPostRequest(body: unknown, ip = '198.51.100.88'): Request {
  return new Request('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': 'ModelContextProtocol/1.0',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify(body),
  });
}

function makeMasterProduct(
  overrides: Partial<MasterProduct> & {
    id: string;
    slug: string;
    name: string;
    category_id: string;
  }
): MasterProduct {
  return {
    brand: 'TestBrand',
    model: overrides.name,
    model_key: overrides.slug,
    status: 'published',
    min_price: 5_000_000,
    max_price: 5_500_000,
    merchant_count: 1,
    rating_score: 4.7,
    review_count: 18,
    updated_at: '2026-12-17T06:00:00.000Z',
    ...overrides,
  } as unknown as MasterProduct;
}

function makeActiveOffer(params: {
  id: string;
  masterId: string;
  title: string;
  priceCurrent: number;
  merchantId?: string;
  observedIso?: string;
}): MerchantOffer {
  const iso = params.observedIso ?? new Date().toISOString();
  return {
    id: params.id,
    master_product_id: params.masterId,
    merchant_id: params.merchantId ?? 'cellphones.com.vn',
    merchant_name: 'CellphoneS',
    title: params.title,
    url: `https://cellphones.com.vn/${params.id}.html`,
    price_current: params.priceCurrent,
    price_original: params.priceCurrent,
    currency: 'VND',
    in_stock: true,
    availability_status: 'in_stock',
    last_checked_at: iso,
    updated_at: iso,
  } as unknown as MerchantOffer;
}

describe('MCP soft spec-token search recall and variant conflict-guard scoring (DOS/Rate#4212)', () => {
  test('source hygiene: server-only guard, zero em/en-dashes, and zero /10 rating strings', () => {
    const src = fs.readFileSync(SCORING_SOURCE_PATH, 'utf8');
    assert.ok(
      src.startsWith("import 'server-only';"),
      'mcp-search-scoring.ts must start with server-only guard'
    );
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      'mcp-search-scoring.ts must not contain en-dash or em-dash characters'
    );
    assert.equal(
      src.includes(`&${'mdash'};`) || src.includes(`&${'ndash'};`),
      false,
      'mcp-search-scoring.ts must not contain HTML dash entities'
    );
    assert.equal(
      /\b\d+(?:\.\d+)?\s*\/\s*10\b/.test(src),
      false,
      'mcp-search-scoring.ts must not contain 10-point rating strings'
    );
  });

  test('category helpers and stripSearchCategoryNoise handle Vietnamese and English wrappers safely', () => {
    for (const cat of [
      'smartphones',
      'tablets',
      'laptops',
      'smartwatches',
      'earbuds',
    ]) {
      assert.equal(isCoreTechDeviceCategory(cat), true);
      assert.equal(isTechDeviceSearchCategory(cat), true);
    }
    assert.equal(isCoreTechDeviceCategory('all'), false);
    assert.equal(isTechDeviceSearchCategory('all'), true);
    assert.equal(isTechDeviceSearchCategory('cameras'), false);
    assert.equal(isTechDeviceSearchCategory(null), false);

    assert.equal(
      stripSearchCategoryNoise(
        'Đồng hồ thông minh Samsung Galaxy Watch 8 44mm chính hãng'
      ),
      'samsung galaxy watch 8 44mm'
    );
    assert.equal(
      stripSearchCategoryNoise(
        'Điện thoại di động Apple iPhone 16 128GB VN/A giá bao nhiêu'
      ),
      'apple iphone 16 128gb'
    );
    assert.equal(
      stripSearchCategoryNoise('Tai nghe Apple AirPods 4 chống ồn chủ động'),
      'apple airpods 4 anc'
    );
    assert.equal(
      stripSearchCategoryNoise(
        'Tai nghe Apple AirPods 4 bản thường không chống ồn'
      ),
      'apple airpods 4'
    );
    assert.equal(stripSearchCategoryNoise('iPhone \uD800 16'), 'iPhone 16');
  });

  test('parseMcpSearchSpecQualifiers and buildSoftSpecRecallQueries cover Vietnamese and English queries across all 5 tech categories', () => {
    // 1. Smartphones: dual RAM + Storage, 5G, glued "+", and promo SIM gift exclusion
    const redmi14 = parseMcpSearchSpecQualifiers(
      'Xiaomi Redmi Note 14 6GB 128GB',
      'smartphones'
    );
    assert.equal(redmi14.ramGb, 6);
    assert.equal(redmi14.storageGb, 128);
    assert.equal(redmi14.connectivity, 'neutral');
    assert.deepEqual(redmi14.coreTerms, ['xiaomi', 'redmi', 'note', '14']);
    const redmi14Recall = buildSoftSpecRecallQueries(
      'Xiaomi Redmi Note 14 6GB 128GB',
      { category: 'smartphones' }
    );
    assert.ok(
      redmi14Recall.some(
        (q) => q.toLowerCase() === 'xiaomi redmi note 14 128gb'
      ),
      `Expected 'xiaomi redmi note 14 128gb' in ${JSON.stringify(redmi14Recall)}`
    );

    const redmi15ProVi = parseMcpSearchSpecQualifiers(
      'Điện thoại Xiaomi Redmi Note 15 Pro 5G RAM 12GB ROM 256GB chính hãng',
      'smartphones'
    );
    assert.equal(redmi15ProVi.ramGb, 12);
    assert.equal(redmi15ProVi.storageGb, 256);
    assert.equal(redmi15ProVi.connectivity, '5g');
    assert.equal(redmi15ProVi.tierCounts.get('pro'), 1);
    const redmi15Recall = buildSoftSpecRecallQueries(
      'Điện thoại Xiaomi Redmi Note 15 Pro 5G RAM 12GB ROM 256GB chính hãng',
      { category: 'smartphones' }
    );
    assert.ok(
      redmi15Recall.some(
        (q) => q.toLowerCase() === 'xiaomi redmi note 15 pro 5g 256gb'
      )
    );

    const s24PlusPromo = parseMcpSearchSpecQualifiers(
      'Samsung Galaxy S24+ 12GB/256GB [Tặng SIM 5G miễn phí]',
      'smartphones'
    );
    assert.equal(s24PlusPromo.tierCounts.get('plus'), 1);
    assert.equal(s24PlusPromo.ramGb, 12);
    assert.equal(s24PlusPromo.storageGb, 256);
    assert.equal(
      s24PlusPromo.connectivity,
      'neutral',
      'Bracketed promo SIM gift must not trigger 5G requirement'
    );

    // 2. Laptops: Apple "<Model> <Size> <Chip>" -> "<Model> <Chip> <Size> inch", hyphenated MTMs, GPU VRAM immunity
    const mbaM4 = parseMcpSearchSpecQualifiers(
      'MacBook Air 13 M4 16GB 256GB',
      'laptops'
    );
    assert.equal(mbaM4.screenInch, 13);
    assert.equal(mbaM4.appleChipWord, 'm4');
    assert.equal(mbaM4.ramGb, 16);
    assert.equal(mbaM4.storageGb, 256);
    assert.equal(mbaM4.tierCounts.get('air'), 1);
    const mbaM4Recall = buildSoftSpecRecallQueries(
      'MacBook Air 13 M4 16GB 256GB',
      { category: 'laptops' }
    );
    assert.ok(
      mbaM4Recall.some(
        (q) => q.toLowerCase() === 'macbook air m4 13 inch 256gb'
      ),
      `Expected 'macbook air m4 13 inch 256gb' in ${JSON.stringify(mbaM4Recall)}`
    );

    const mbaM5 = buildSoftSpecRecallQueries('MacBook Air 13 M5 16GB 512GB', {
      category: 'laptops',
    });
    assert.ok(
      mbaM5.some((q) => q.toLowerCase() === 'macbook air m5 13 inch 512gb')
    );

    const loqRecall = buildSoftSpecRecallQueries(
      'Lenovo LOQ 15IRH11E-83Y9003VVN',
      { category: 'laptops' }
    );
    assert.ok(
      loqRecall.some(
        (q) => q.toLowerCase() === 'lenovo loq 15irh11e 83y9003vvn'
      ),
      `Expected spaced MTM query in ${JSON.stringify(loqRecall)}`
    );

    const acerGpu = parseMcpSearchSpecQualifiers(
      'Laptop Acer Gaming Aspire 7 A715-59G-53RH RTX 3050 6GB 16GB 512GB',
      'laptops'
    );
    assert.equal(
      acerGpu.ramGb,
      16,
      'RTX 3050 6GB VRAM must not overwrite 16GB system RAM'
    );
    assert.equal(acerGpu.storageGb, 512);
    assert.ok(acerGpu.softTerms.includes('gaming'));

    // 3. Tablets: WiFi / Wi-Fi / 5G, iPad Air 11 M4
    const ipadA16Vi = parseMcpSearchSpecQualifiers(
      'Máy tính bảng iPad A16 bản Wi-Fi 128 GB',
      'tablets'
    );
    assert.equal(ipadA16Vi.connectivity, 'wifi_only');
    assert.equal(ipadA16Vi.storageGb, 128);
    const ipadA16Recall = buildSoftSpecRecallQueries('iPad A16 WiFi 128GB', {
      category: 'tablets',
    });
    assert.ok(ipadA16Recall.some((q) => q.toLowerCase() === 'ipad a16 128gb'));

    const ipadAir11Recall = buildSoftSpecRecallQueries(
      'iPad Air 11 M4 WiFi 128GB',
      { category: 'tablets' }
    );
    assert.ok(
      ipadAir11Recall.some(
        (q) => q.toLowerCase() === 'ipad air m4 11 inch 128gb'
      ),
      `Expected 'ipad air m4 11 inch 128gb' in ${JSON.stringify(ipadAir11Recall)}`
    );

    // 4. Smartwatches: mm case sizes and GPS vs LTE
    const watch11 = parseMcpSearchSpecQualifiers(
      'Apple Watch Series 11 42mm GPS',
      'smartwatches'
    );
    assert.deepEqual(watch11.mmSizes, ['42']);
    assert.equal(watch11.connectivity, 'gps_only');

    // 5. Earbuds: Vietnamese ANC / non-ANC and Wi-Fi 6 immunity
    const airpodsAncVi = parseMcpSearchSpecQualifiers(
      'Tai nghe không dây Apple AirPods 4 chống ồn chủ động',
      'earbuds'
    );
    assert.equal(airpodsAncVi.tierCounts.get('anc'), 1);
    assert.equal(airpodsAncVi.forbidsAnc, false);

    const airpodsBaseVi = parseMcpSearchSpecQualifiers(
      'Tai nghe Apple AirPods 4 bản thường không chống ồn',
      'earbuds'
    );
    assert.equal(airpodsBaseVi.tierCounts.get('anc') ?? 0, 0);
    assert.equal(airpodsBaseVi.forbidsAnc, true);

    const wlanStandardQuery = parseMcpSearchSpecQualifiers(
      'ASUS Vivobook S14 Wi-Fi 6E 16GB 512GB',
      'laptops'
    );
    assert.equal(
      wlanStandardQuery.connectivity,
      'neutral',
      'Wi-Fi 6E WLAN standard must not become a tablet wifi_only selector or model number 6E'
    );
    assert.equal(wlanStandardQuery.coreTerms.includes('6e'), false);

    // Lone surrogate guard returns empty recall list
    assert.deepEqual(
      buildSoftSpecRecallQueries('iPhone \uD800 16', {
        category: 'smartphones',
      }),
      []
    );
  });

  test('strict variant-family conflict guards block sibling tiers, wrong connectivity, wrong sizes, and scope multi-RAM offers', () => {
    // 1. Xiaomi Redmi Pad 2 WiFi 6GB 128GB must reject Redmi Pad 2 Pro and pin base Redmi Pad 2
    const redmiPad2Pro = makeMasterProduct({
      id: 'mp-redmi-pad-2-pro',
      slug: 'xiaomi-redmi-pad-2-pro-128gb',
      name: 'Xiaomi Redmi Pad 2 Pro 128GB',
      brand: 'Xiaomi',
      model: 'Redmi Pad 2 Pro',
      category_id: 'cat-tablets',
      ram_gb: 6,
      storage_gb: 128,
    } as never);
    const redmiPad2Base = makeMasterProduct({
      id: 'mp-redmi-pad-2-base',
      slug: 'xiaomi-redmi-pad-2-128gb',
      name: 'Xiaomi Redmi Pad 2 128GB',
      brand: 'Xiaomi',
      model: 'Redmi Pad 2',
      category_id: 'cat-tablets',
      ram_gb: 6,
      storage_gb: 128,
    } as never);

    const padOnlyProRanked = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Pad 2 WiFi 6GB 128GB',
      category: 'tablets',
      candidates: [redmiPad2Pro],
      offersList: [
        [
          makeActiveOffer({
            id: 'off-pad2-pro',
            masterId: redmiPad2Pro.id,
            title: 'Máy tính bảng Xiaomi Redmi Pad 2 Pro WiFi 6GB 128GB',
            priceCurrent: 6_290_000,
          }),
        ],
      ],
    });
    assert.equal(
      padOnlyProRanked.length,
      0,
      'Must never pin Redmi Pad 2 Pro for base Redmi Pad 2 query'
    );

    const padBothRanked = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Pad 2 WiFi 6GB 128GB',
      category: 'tablets',
      candidates: [redmiPad2Pro, redmiPad2Base],
      offersList: [[], []],
    });
    assert.deepEqual(
      padBothRanked.map((r) => r.product.slug),
      ['xiaomi-redmi-pad-2-128gb']
    );

    // 2. Samsung Galaxy Tab S10 FE 5G 128GB must reject Wi-Fi-only Tab S10 FE and pin 5G when present
    const tabS10FeWifi = makeMasterProduct({
      id: 'mp-tab-s10-fe-wifi',
      slug: 'samsung-galaxy-tab-s10-fe-128gb',
      name: 'Samsung Galaxy Tab S10 FE 128GB',
      brand: 'Samsung',
      model: 'Galaxy Tab S10 FE',
      category_id: 'cat-tablets',
      storage_gb: 128,
    } as never);
    const tabS10Fe5g = makeMasterProduct({
      id: 'mp-tab-s10-fe-5g',
      slug: 'samsung-galaxy-tab-s10-fe-5g-128gb',
      name: 'Samsung Galaxy Tab S10 FE 5G 128GB',
      brand: 'Samsung',
      model: 'Galaxy Tab S10 FE 5G',
      category_id: 'cat-tablets',
      storage_gb: 128,
    } as never);

    assert.equal(
      filterAndRankMcpSearchCandidates({
        query: 'Samsung Galaxy Tab S10 FE 5G 128GB',
        category: 'tablets',
        candidates: [tabS10FeWifi],
        offersList: [
          [
            makeActiveOffer({
              id: 'off-tab-wifi',
              masterId: tabS10FeWifi.id,
              title: 'Samsung Galaxy Tab S10 FE WiFi 8GB 128GB',
              priceCurrent: 8_990_000,
            }),
          ],
        ],
      }).length,
      0,
      'Must reject Wi-Fi-only Tab S10 FE when 5G is explicitly requested'
    );

    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'Samsung Galaxy Tab S10 FE 5G 128GB',
        category: 'tablets',
        candidates: [tabS10FeWifi, tabS10Fe5g],
        offersList: [[], []],
      }).map((r) => r.product.slug),
      ['samsung-galaxy-tab-s10-fe-5g-128gb']
    );

    // Conversely, WiFi tablet query rejects 5G cellular tablet
    const ipadA16Wifi = makeMasterProduct({
      id: 'mp-ipad-a16-wifi',
      slug: 'apple-ipad-a16-128gb',
      name: 'Apple iPad A16 128GB',
      brand: 'Apple',
      model: 'iPad A16',
      category_id: 'cat-tablets',
      storage_gb: 128,
    } as never);
    const ipadA16Cellular = makeMasterProduct({
      id: 'mp-ipad-a16-5g',
      slug: 'apple-ipad-a16-5g-128gb',
      name: 'Apple iPad A16 5G 128GB',
      brand: 'Apple',
      model: 'iPad A16 5G',
      category_id: 'cat-tablets',
      storage_gb: 128,
    } as never);

    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'iPad A16 WiFi 128GB',
        category: 'tablets',
        candidates: [ipadA16Cellular, ipadA16Wifi],
        offersList: [[], []],
      }).map((r) => r.product.slug),
      ['apple-ipad-a16-128gb']
    );

    // 3. iPhone 16 128GB rejects Pro, Pro Max, Plus, 16e, and 256GB
    const iphoneFamily = [
      makeMasterProduct({
        id: 'ip16-promax',
        slug: 'apple-iphone-16-pro-max-256gb',
        name: 'Apple iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 256,
      } as never),
      makeMasterProduct({
        id: 'ip16-pro',
        slug: 'apple-iphone-16-pro-128gb',
        name: 'Apple iPhone 16 Pro 128GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 128,
      } as never),
      makeMasterProduct({
        id: 'ip16-plus',
        slug: 'apple-iphone-16-plus-128gb',
        name: 'Apple iPhone 16 Plus 128GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 128,
      } as never),
      makeMasterProduct({
        id: 'ip16e',
        slug: 'apple-iphone-16e-128gb',
        name: 'Apple iPhone 16e 128GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 128,
      } as never),
      makeMasterProduct({
        id: 'ip16-256',
        slug: 'apple-iphone-16-256gb',
        name: 'Apple iPhone 16 256GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 256,
      } as never),
      makeMasterProduct({
        id: 'ip16-128',
        slug: 'apple-iphone-16-128gb',
        name: 'Apple iPhone 16 128GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 128,
      } as never),
    ];

    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'iPhone 16 128GB',
        category: 'smartphones',
        candidates: iphoneFamily,
        offersList: iphoneFamily.map(() => []),
      }).map((r) => r.product.slug),
      ['apple-iphone-16-128gb']
    );

    // 4. MacBook Pro 14 M4 rejects M4 Pro (double "pro"), M4 Max, and 16-inch
    const mbp14M4Pro = makeMasterProduct({
      id: 'mbp-14-m4-pro',
      slug: 'apple-macbook-pro-14-m4-pro-512gb',
      name: 'Apple MacBook Pro 14 inch M4 Pro 512GB',
      brand: 'Apple',
      category_id: 'cat-laptops',
      storage_gb: 512,
    } as never);
    const mbp14M4Max = makeMasterProduct({
      id: 'mbp-14-m4-max',
      slug: 'apple-macbook-pro-14-m4-max-512gb',
      name: 'Apple MacBook Pro 14 inch M4 Max 512GB',
      brand: 'Apple',
      category_id: 'cat-laptops',
      storage_gb: 512,
    } as never);
    const mbp16M4 = makeMasterProduct({
      id: 'mbp-16-m4',
      slug: 'apple-macbook-pro-16-m4-512gb',
      name: 'Apple MacBook Pro 16 inch M4 512GB',
      brand: 'Apple',
      category_id: 'cat-laptops',
      storage_gb: 512,
    } as never);
    const mbp14M4Base = makeMasterProduct({
      id: 'mbp-14-m4-base',
      slug: 'apple-macbook-pro-14-m4-512gb',
      name: 'Apple MacBook Pro 14 inch M4 512GB',
      brand: 'Apple',
      category_id: 'cat-laptops',
      storage_gb: 512,
    } as never);

    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'MacBook Pro 14 M4 16GB 512GB',
        category: 'laptops',
        candidates: [mbp14M4Pro, mbp14M4Max, mbp16M4, mbp14M4Base],
        offersList: [[], [], [], []],
      }).map((r) => r.product.slug),
      ['apple-macbook-pro-14-m4-512gb']
    );

    // 5. Chipset strings like "Helio G200-Ultra" must never pollute product tier counts
    const redmiNote15Pro4g = makeMasterProduct({
      id: 'rn15-pro-4g',
      slug: 'xiaomi-redmi-note-15-pro-256gb',
      name: 'Xiaomi Redmi Note 15 Pro 256GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      key_specs: { chip: 'MediaTek Helio G200-Ultra' },
    } as never);
    assert.equal(
      hasDefinitiveProductLevelConflict(
        parseMcpSearchSpecQualifiers(
          'Xiaomi Redmi Note 15 Pro 256GB',
          'smartphones'
        ),
        redmiNote15Pro4g
      ),
      false
    );

    // 6. AirPods 4 vs AirPods 4 ANC, Garmin Forerunner 165 vs 165 Music, Watch 42mm vs 46mm
    const airpods4Base = makeMasterProduct({
      id: 'ap4-base',
      slug: 'apple-airpods-4',
      name: 'Apple AirPods 4',
      brand: 'Apple',
      category_id: 'cat-earbuds',
    });
    const airpods4Anc = makeMasterProduct({
      id: 'ap4-anc',
      slug: 'apple-airpods-4-anc',
      name: 'Apple AirPods 4 ANC',
      brand: 'Apple',
      category_id: 'cat-earbuds',
    });
    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'Apple AirPods 4',
        category: 'earbuds',
        candidates: [airpods4Anc, airpods4Base],
        offersList: [[], []],
      }).map((r) => r.product.slug),
      ['apple-airpods-4']
    );
    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'Tai nghe Apple AirPods 4 chống ồn',
        category: 'earbuds',
        candidates: [airpods4Base, airpods4Anc],
        offersList: [[], []],
      }).map((r) => r.product.slug),
      ['apple-airpods-4-anc']
    );

    const garmin165 = makeMasterProduct({
      id: 'gf-165',
      slug: 'garmin-forerunner-165',
      name: 'Garmin Forerunner 165',
      brand: 'Garmin',
      category_id: 'cat-smartwatches',
    });
    const garmin165Music = makeMasterProduct({
      id: 'gf-165-music',
      slug: 'garmin-forerunner-165-music',
      name: 'Garmin Forerunner 165 Music',
      brand: 'Garmin',
      category_id: 'cat-smartwatches',
    });
    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'Garmin Forerunner 165',
        category: 'smartwatches',
        candidates: [garmin165Music, garmin165],
        offersList: [[], []],
      }).map((r) => r.product.slug),
      ['garmin-forerunner-165']
    );

    const watch11Size46 = makeMasterProduct({
      id: 'aw11-46',
      slug: 'apple-watch-series-11-46mm-gps-64gb',
      name: 'Apple Watch Series 11 46mm GPS 64GB',
      brand: 'Apple',
      category_id: 'cat-smartwatches',
    });
    assert.equal(
      filterAndRankMcpSearchCandidates({
        query: 'Apple Watch Series 11 42mm GPS',
        category: 'smartwatches',
        candidates: [watch11Size46],
        offersList: [[]],
      }).length,
      0
    );

    // 7. Multi-RAM parent offer scoping: scopes out 8GB offers when 12GB is queried,
    //    and rejects an 8GB-only candidate when 6GB is queried
    const redmi15Pro5gParent = makeMasterProduct({
      id: 'rn15-pro-5g',
      slug: 'xiaomi-redmi-note-15-pro-5g-256gb',
      name: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 256,
    } as never);
    const scopedRedmi15 = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
      category: 'smartphones',
      candidates: [redmi15Pro5gParent],
      offersList: [
        [
          makeActiveOffer({
            id: 'rn15-8gb',
            masterId: redmi15Pro5gParent.id,
            title: 'Xiaomi Redmi Note 15 Pro 5G 8GB 256GB',
            priceCurrent: 8_490_000,
          }),
          makeActiveOffer({
            id: 'rn15-unlabeled-8gb',
            masterId: redmi15Pro5gParent.id,
            title: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
            priceCurrent: 8_490_000,
          }),
          makeActiveOffer({
            id: 'rn15-12gb',
            masterId: redmi15Pro5gParent.id,
            title: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
            priceCurrent: 9_490_000,
          }),
        ],
      ],
    });
    assert.equal(scopedRedmi15.length, 1);
    assert.deepEqual(
      scopedRedmi15[0]!.offers.map((o) => o.id),
      ['rn15-12gb']
    );

    const redmi14Parent = makeMasterProduct({
      id: 'rn14-parent',
      slug: 'xiaomi-redmi-note-14-128gb',
      name: 'Xiaomi Redmi Note 14 128GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 128,
    } as never);
    const rejected8gbOn6gbQuery = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Note 14 6GB 128GB',
      category: 'smartphones',
      candidates: [redmi14Parent],
      offersList: [
        [
          makeActiveOffer({
            id: 'rn14-8gb-only',
            masterId: redmi14Parent.id,
            title: 'Xiaomi Redmi Note 14 (4G) 8GB 128GB',
            priceCurrent: 5_190_000,
          }),
        ],
      ],
    });
    assert.equal(
      rejected8gbOn6gbQuery.length,
      0,
      'Must reject candidate whose only active offer is 8GB when 6GB was requested'
    );
  });

  test('end-to-end search_verified_catalog recalls soft-spec queries across SQL ILIKE and enforces strict sibling isolation at limit=1', async () => {
    const catalog: MasterProduct[] = [
      // Siblings intentionally placed BEFORE base iPhone 16 128GB in DB order
      makeMasterProduct({
        id: 'cat-ip16-pm',
        slug: 'apple-iphone-16-pro-max-256gb',
        name: 'Apple iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 256,
      } as never),
      makeMasterProduct({
        id: 'cat-ip16-pro',
        slug: 'apple-iphone-16-pro-128gb',
        name: 'Apple iPhone 16 Pro 128GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 128,
      } as never),
      makeMasterProduct({
        id: 'cat-ip16-plus',
        slug: 'apple-iphone-16-plus-128gb',
        name: 'Apple iPhone 16 Plus 128GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 128,
      } as never),
      makeMasterProduct({
        id: 'cat-ip16e',
        slug: 'apple-iphone-16e-128gb',
        name: 'Apple iPhone 16e 128GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 128,
      } as never),
      makeMasterProduct({
        id: 'cat-ip16-base',
        slug: 'apple-iphone-16-128gb',
        name: 'Apple iPhone 16 128GB',
        brand: 'Apple',
        category_id: 'cat-smartphones',
        storage_gb: 128,
      } as never),
      makeMasterProduct({
        id: 'cat-rn15-pro-5g',
        slug: 'xiaomi-redmi-note-15-pro-5g-256gb',
        name: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
        brand: 'Xiaomi',
        category_id: 'cat-smartphones',
        storage_gb: 256,
        min_price: 8_490_000,
        max_price: 10_490_000,
      } as never),
      makeMasterProduct({
        id: 'cat-mba-m4',
        slug: 'apple-macbook-air-m4-13-inch-256gb',
        name: 'Apple MacBook Air M4 13 inch 256GB',
        brand: 'Apple',
        category_id: 'cat-laptops',
        ram_gb: 16,
        storage_gb: 256,
      } as never),
      makeMasterProduct({
        id: 'cat-mba-m5-15',
        slug: 'apple-macbook-air-m5-15-inch-512gb',
        name: 'Apple MacBook Air M5 15 inch 512GB',
        brand: 'Apple',
        category_id: 'cat-laptops',
        ram_gb: 16,
        storage_gb: 512,
      } as never),
      makeMasterProduct({
        id: 'cat-mba-m5-13',
        slug: 'apple-macbook-air-m5-13-inch-512gb',
        name: 'Apple MacBook Air M5 13 inch 512GB',
        brand: 'Apple',
        category_id: 'cat-laptops',
        ram_gb: 16,
        storage_gb: 512,
      } as never),
      makeMasterProduct({
        id: 'cat-loq',
        slug: 'lenovo-loq-15irh11e-83y9003vvn-512gb',
        name: 'Lenovo LOQ 15IRH11E 83Y9003VVN 512GB',
        brand: 'Lenovo',
        category_id: 'cat-laptops',
        ram_gb: 16,
        storage_gb: 512,
      } as never),
      makeMasterProduct({
        id: 'cat-ipad-a16',
        slug: 'apple-ipad-a16-128gb',
        name: 'Apple iPad A16 128GB',
        brand: 'Apple',
        category_id: 'cat-tablets',
        storage_gb: 128,
      } as never),
      makeMasterProduct({
        id: 'cat-ipad-air-11-m4',
        slug: 'apple-ipad-air-m4-11-inch-128gb',
        name: 'Apple iPad Air M4 11 inch 128GB',
        brand: 'Apple',
        category_id: 'cat-tablets',
        storage_gb: 128,
      } as never),
      makeMasterProduct({
        id: 'cat-redmi-pad-2-pro',
        slug: 'xiaomi-redmi-pad-2-pro-128gb',
        name: 'Xiaomi Redmi Pad 2 Pro 128GB',
        brand: 'Xiaomi',
        category_id: 'cat-tablets',
        storage_gb: 128,
      } as never),
      makeMasterProduct({
        id: 'cat-watch8-cluster',
        slug: 'samsung-galaxy-watch8-32gb',
        name: 'Samsung Galaxy Watch8 32GB',
        brand: 'Samsung',
        category_id: 'cat-smartwatches',
        storage_gb: 32,
      } as never),
      makeMasterProduct({
        id: 'cat-airpods-4-anc',
        slug: 'apple-airpods-4-anc',
        name: 'Apple AirPods 4 ANC',
        brand: 'Apple',
        category_id: 'cat-earbuds',
      }),
      makeMasterProduct({
        id: 'cat-sony-lens',
        slug: 'sony-fe-50mm-f1-8',
        name: 'Sony FE 50mm F1.8',
        brand: 'Sony',
        category_id: 'cat-cameras',
        category_slug: 'cameras',
      } as never),
    ];

    const offersById = new Map<string, MerchantOffer[]>([
      [
        'cat-ip16-base',
        [
          makeActiveOffer({
            id: 'off-ip16',
            masterId: 'cat-ip16-base',
            title: 'Apple iPhone 16 128GB Chính hãng VN/A',
            priceCurrent: 18_990_000,
          }),
        ],
      ],
      [
        'cat-rn15-pro-5g',
        [
          makeActiveOffer({
            id: 'off-rn15-8',
            masterId: 'cat-rn15-pro-5g',
            title: 'Xiaomi Redmi Note 15 Pro 5G 8GB 256GB',
            priceCurrent: 8_490_000,
          }),
          makeActiveOffer({
            id: 'off-rn15-12',
            masterId: 'cat-rn15-pro-5g',
            title: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
            priceCurrent: 10_490_000,
          }),
        ],
      ],
      [
        'cat-mba-m4',
        [
          makeActiveOffer({
            id: 'off-mba-m4',
            masterId: 'cat-mba-m4',
            title: 'Laptop Apple MacBook Air 13 inch M4 256GB',
            priceCurrent: 23_990_000,
          }),
        ],
      ],
      [
        'cat-mba-m5-13',
        [
          makeActiveOffer({
            id: 'off-mba-m5',
            masterId: 'cat-mba-m5-13',
            title: 'Laptop Apple MacBook Air 13 inch M5 16GB 512GB',
            priceCurrent: 29_990_000,
          }),
        ],
      ],
      [
        'cat-loq',
        [
          makeActiveOffer({
            id: 'off-loq',
            masterId: 'cat-loq',
            title: 'Laptop Lenovo LOQ 15IRH11E 83Y9003VVN 16GB 512GB',
            priceCurrent: 22_990_000,
          }),
        ],
      ],
      [
        'cat-ipad-a16',
        [
          makeActiveOffer({
            id: 'off-ipad-a16',
            masterId: 'cat-ipad-a16',
            title: 'Apple iPad A16 Wi-Fi 128GB',
            priceCurrent: 8_790_000,
          }),
        ],
      ],
      [
        'cat-ipad-air-11-m4',
        [
          makeActiveOffer({
            id: 'off-ipad-air-11',
            masterId: 'cat-ipad-air-11-m4',
            title: 'Apple iPad Air 11 inch M4 Wi-Fi 128GB',
            priceCurrent: 16_990_000,
          }),
        ],
      ],
      [
        'cat-watch8-cluster',
        [
          makeActiveOffer({
            id: 'off-w8-40',
            masterId: 'cat-watch8-cluster',
            title: 'Samsung Galaxy Watch8 40mm Bluetooth',
            priceCurrent: 4_790_000,
          }),
          makeActiveOffer({
            id: 'off-w8-44',
            masterId: 'cat-watch8-cluster',
            title: 'Samsung Galaxy Watch8 44mm Bluetooth',
            priceCurrent: 5_490_000,
          }),
        ],
      ],
      [
        'cat-airpods-4-anc',
        [
          makeActiveOffer({
            id: 'off-ap4-anc',
            masterId: 'cat-airpods-4-anc',
            title: 'Tai nghe Apple AirPods 4 chống ồn chủ động (ANC)',
            priceCurrent: 4_290_000,
          }),
        ],
      ],
      [
        'cat-sony-lens',
        [
          makeActiveOffer({
            id: 'off-sony-lens',
            masterId: 'cat-sony-lens',
            title: 'Ống kính Sony FE 50mm F1.8',
            priceCurrent: 4_990_000,
          }),
        ],
      ],
    ]);

    // Simulate contiguous Postgres `ILIKE '%<search>%'` + SQL `min_price` / `max_price`
    const readers: Partial<McpDataReaders> = {
      getCachedMasterProducts: async (params) => {
        const catFilter = params?.categorySlug ?? 'all';
        const searchLower = (params?.search ?? '').trim().toLowerCase();
        const lim = params?.limit ?? 10;
        const sqlMinPrice = params?.minPrice;
        const sqlMaxPrice = params?.maxPrice;
        return catalog
          .filter((p) => {
            if (
              catFilter !== 'all' &&
              getMasterProductCategorySlug(p) !== catFilter
            ) {
              return false;
            }
            if (
              typeof sqlMinPrice === 'number' &&
              typeof p.min_price === 'number' &&
              p.min_price < sqlMinPrice
            ) {
              return false;
            }
            if (
              typeof sqlMaxPrice === 'number' &&
              typeof p.min_price === 'number' &&
              p.min_price > sqlMaxPrice
            ) {
              return false;
            }
            if (!searchLower) return true;
            const hay = `${p.name} ${p.slug}`.toLowerCase();
            return hay.includes(searchLower);
          })
          .slice(0, lim);
      },
      getCachedMasterProductOffers: async (id) => offersById.get(id) ?? [],
    };

    const limiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });
    const auditLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });

    async function callSearch(args: Record<string, unknown>) {
      const res = await handleMcpHttpPost(
        makeMcpPostRequest({
          jsonrpc: '2.0',
          id: 'test-search',
          method: 'tools/call',
          params: {
            name: 'search_verified_catalog',
            arguments: args,
          },
        }),
        {
          readers: readers as McpDataReaders,
          rateLimiter: limiter,
          auditUrlRateLimiter: auditLimiter,
        }
      );
      const body = (await res.json()) as {
        result: {
          structuredContent: {
            ok: boolean;
            items: Array<{
              slug: string;
              verified_min_price_vnd: number | null;
            }>;
          };
        };
      };
      assert.equal(body.result.structuredContent.ok, true);
      return body.result.structuredContent.items;
    }

    // limit: 1 must NOT starve base iPhone 16 128GB behind 4 Pro/Plus/16e siblings!
    const ip16Items = await callSearch({
      query: 'iPhone 16 128GB',
      category: 'smartphones',
      limit: 1,
    });
    assert.deepEqual(
      ip16Items.map((i) => i.slug),
      ['apple-iphone-16-128gb']
    );

    // Multi-RAM parent recalls via soft 12GB token, scopes out cheaper 8GB offer,
    // and emits canonical @ram-12gb pin so downstream MCP tools preserve the scope
    const rn15Items = await callSearch({
      query: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
      category: 'smartphones',
      limit: 5,
    });
    assert.deepEqual(
      rn15Items.map((i) => i.slug),
      ['xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb']
    );
    assert.equal(rn15Items[0]!.verified_min_price_vnd, 10_490_000);

    // Apple "<Model> <Size> <Chip> <RAM> <Storage>" recalls "<Model> <Chip> <Size> inch <Storage>"
    const mbaM4Items = await callSearch({
      query: 'MacBook Air 13 M4 16GB 256GB',
      category: 'laptops',
      limit: 5,
    });
    assert.deepEqual(
      mbaM4Items.map((i) => i.slug),
      ['apple-macbook-air-m4-13-inch-256gb']
    );

    const mbaM5Items = await callSearch({
      query: 'MacBook Air 13 M5 16GB 512GB',
      category: 'laptops',
      limit: 5,
    });
    assert.deepEqual(
      mbaM5Items.map((i) => i.slug),
      ['apple-macbook-air-m5-13-inch-512gb']
    );

    // Hyphenated laptop MTM recalls spaced DB name
    const loqItems = await callSearch({
      query: 'Lenovo LOQ 15IRH11E-83Y9003VVN',
      category: 'laptops',
      limit: 5,
    });
    assert.deepEqual(
      loqItems.map((i) => i.slug),
      ['lenovo-loq-15irh11e-83y9003vvn-512gb']
    );

    // Soft WiFi qualifier recalls iPad A16 and iPad Air 11 M4
    const ipadA16Items = await callSearch({
      query: 'iPad A16 WiFi 128GB',
      category: 'tablets',
      limit: 5,
    });
    assert.deepEqual(
      ipadA16Items.map((i) => i.slug),
      ['apple-ipad-a16-128gb']
    );

    const ipadAirItems = await callSearch({
      query: 'iPad Air 11 M4 WiFi 128GB',
      category: 'tablets',
      limit: 5,
    });
    assert.deepEqual(
      ipadAirItems.map((i) => i.slug),
      ['apple-ipad-air-m4-11-inch-128gb']
    );

    // Unseeded base Redmi Pad 2 must return 0 items rather than Redmi Pad 2 Pro
    const redmiPad2Items = await callSearch({
      query: 'Xiaomi Redmi Pad 2 WiFi 6GB 128GB',
      category: 'tablets',
      limit: 5,
    });
    assert.deepEqual(redmiPad2Items, []);

    // Vietnamese smartwatch query with category wrapper scopes @44mm
    const watchViItems = await callSearch({
      query: 'Đồng hồ thông minh Samsung Galaxy Watch 8 44mm',
      category: 'smartwatches',
      limit: 5,
    });
    assert.deepEqual(
      watchViItems.map((i) => i.slug),
      ['samsung-galaxy-watch8-32gb@44mm']
    );
    assert.equal(watchViItems[0]!.verified_min_price_vnd, 5_490_000);

    // Vietnamese earbuds query with "chống ồn" recalls AirPods 4 ANC, while "không chống ồn" rejects it
    const airpodsAncViItems = await callSearch({
      query: 'Tai nghe Apple AirPods 4 chống ồn chủ động',
      category: 'earbuds',
      limit: 5,
    });
    assert.deepEqual(
      airpodsAncViItems.map((i) => i.slug),
      ['apple-airpods-4-anc']
    );

    const airpodsNoAncViItems = await callSearch({
      query: 'Tai nghe Apple AirPods 4 bản thường không chống ồn',
      category: 'earbuds',
      limit: 5,
    });
    assert.deepEqual(airpodsNoAncViItems, []);

    // Soft-spec recall on category='all' must never pull non-tech camera lenses when stripping "256GB"
    const sony256AllItems = await callSearch({
      query: 'Sony 256GB',
      category: 'all',
      limit: 5,
    });
    assert.deepEqual(sony256AllItems, []);

    // Multi-RAM parent with stored SQL min_price=8.49M (from 8GB offer) must still
    // survive minPriceVnd=9.5M when 12GB is queried (verified_min_price_vnd=10.49M),
    // and be rejected when minPriceVnd=11.0M exceeds the scoped 12GB floor.
    const rn15MinPricePass = await callSearch({
      query: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
      category: 'smartphones',
      minPriceVnd: 9_500_000,
      limit: 5,
    });
    assert.deepEqual(
      rn15MinPricePass.map((i) => i.slug),
      ['xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb']
    );
    assert.equal(rn15MinPricePass[0]!.verified_min_price_vnd, 10_490_000);

    const rn15MinPriceReject = await callSearch({
      query: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
      category: 'smartphones',
      minPriceVnd: 11_000_000,
      limit: 5,
    });
    assert.deepEqual(rn15MinPriceReject, []);

    // Apple M4 chipset browse query recalls MacBook Air M4 across device tiers
    const appleM4BrowseItems = await callSearch({
      query: 'Apple M4',
      category: 'laptops',
      limit: 5,
    });
    assert.deepEqual(
      appleM4BrowseItems.map((i) => i.slug),
      ['apple-macbook-air-m4-13-inch-256gb']
    );

    // Smartphone "5G" query recalls "Apple iPhone 16 128GB" even when product & offer omit "5G"
    const ip16With5gItems = await callSearch({
      query: 'iPhone 16 5G 128GB',
      category: 'smartphones',
      limit: 1,
    });
    assert.deepEqual(
      ip16With5gItems.map((i) => i.slug),
      ['apple-iphone-16-128gb']
    );
    assert.equal(ip16With5gItems[0]!.verified_min_price_vnd, 18_990_000);
  });

  test('regression coverage: trailing RAM/ROM labels, cross-tier chipset searches, Wi-Fi + Cellular exclusion, second-pass recall window, and surrogate-pair truncation', async () => {
    // 1. Trailing & mixed RAM/ROM capacity labels never bleed RAM onto following ROM capacity
    for (const q of [
      'iPhone 16 8GB RAM 256GB ROM',
      'iPhone 16 8GB RAM 256GB',
      'iPhone 16 8GB ROM 256GB',
      'iPhone 16 bộ nhớ 256GB RAM 8GB',
      'iPhone 16 8 GB RAM 256 GB ROM',
    ]) {
      const parsed = parseMcpSearchSpecQualifiers(q, 'smartphones');
      assert.equal(parsed.ramGb, 8, `Expected ramGb=8 for "${q}"`);
      assert.equal(parsed.storageGb, 256, `Expected storageGb=256 for "${q}"`);
    }

    const rn15Parent = makeMasterProduct({
      id: 'rn15-ram-rom',
      slug: 'xiaomi-redmi-note-15-pro-5g-256gb',
      name: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 256,
    } as never);
    const ramRomScoped = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Note 15 Pro 5G 12GB RAM 256GB ROM',
      category: 'smartphones',
      candidates: [rn15Parent],
      offersList: [
        [
          makeActiveOffer({
            id: 'off-8gb-ram-256gb-rom',
            masterId: rn15Parent.id,
            title: 'Xiaomi Redmi Note 15 Pro 5G 8GB RAM 256GB ROM',
            priceCurrent: 8_490_000,
          }),
          makeActiveOffer({
            id: 'off-12gb-ram-256gb-rom',
            masterId: rn15Parent.id,
            title: 'Xiaomi Redmi Note 15 Pro 5G 12GB RAM 256GB ROM',
            priceCurrent: 9_990_000,
          }),
        ],
      ],
    });
    assert.equal(ramRomScoped.length, 1);
    assert.deepEqual(
      ramRomScoped[0]!.offers.map((o) => o.id),
      ['off-12gb-ram-256gb-rom']
    );

    // 2. Cross-tier chipset searches ("Snapdragon 8 Elite", "Intel Core Ultra 7", "Apple M4")
    //    preserve Ultra/Slim/Pro/Air devices while device queries still block sibling tiers.
    const s25Ultra = makeMasterProduct({
      id: 's25-ultra',
      slug: 'samsung-galaxy-s25-ultra-256gb',
      name: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      key_specs: { chip: 'Snapdragon 8 Elite for Galaxy' },
    } as never);
    const xiaomi15Base = makeMasterProduct({
      id: 'xiaomi-15',
      slug: 'xiaomi-15-256gb',
      name: 'Xiaomi 15 256GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      key_specs: { chip: 'Snapdragon 8 Elite' },
    } as never);

    const snapdragonRanked = filterAndRankMcpSearchCandidates({
      query: 'Snapdragon 8 Elite',
      category: 'smartphones',
      candidates: [s25Ultra, xiaomi15Base],
      offersList: [[], []],
    });
    assert.equal(snapdragonRanked.length, 2);
    assert.ok(
      snapdragonRanked.some(
        (r) => r.product.slug === 'samsung-galaxy-s25-ultra-256gb'
      ),
      'Snapdragon 8 Elite query must preserve Samsung Galaxy S25 Ultra'
    );

    // Device query "Samsung S25 256GB" still strictly rejects S25 Ultra
    assert.equal(
      filterAndRankMcpSearchCandidates({
        query: 'Samsung S25 256GB',
        category: 'smartphones',
        candidates: [s25Ultra],
        offersList: [[]],
      }).length,
      0
    );

    const vivobookCoreUltra = makeMasterProduct({
      id: 'vivobook-cu7',
      slug: 'asus-vivobook-s14-oled-core-ultra-7-512gb',
      name: 'ASUS Vivobook S14 OLED Intel Core Ultra 7 155H 512GB',
      brand: 'ASUS',
      category_id: 'cat-laptops',
      ram_gb: 16,
      storage_gb: 512,
      key_specs: { chip: 'Intel Core Ultra 7 155H' },
    } as never);
    const yogaSlimCoreUltra = makeMasterProduct({
      id: 'yoga-slim-7i',
      slug: 'lenovo-yoga-slim-7i-512gb',
      name: 'Lenovo Yoga Slim 7i 14IMH9 512GB',
      brand: 'Lenovo',
      category_id: 'cat-laptops',
      ram_gb: 16,
      storage_gb: 512,
      key_specs: { chip: 'Intel Core Ultra 7 155H' },
    } as never);

    const coreUltraBrowse = filterAndRankMcpSearchCandidates({
      query: 'Intel Core Ultra 7',
      category: 'laptops',
      candidates: [vivobookCoreUltra, yogaSlimCoreUltra],
      offersList: [[], []],
    });
    assert.equal(
      coreUltraBrowse.length,
      2,
      'Intel Core Ultra 7 query must match both Vivobook S14 and Yoga Slim 7i'
    );

    // And querying "ASUS Vivobook S14 16GB 512GB" must not reject Vivobook whose title contains "Core Ultra 7"
    const vivobookDirect = filterAndRankMcpSearchCandidates({
      query: 'ASUS Vivobook S14 16GB 512GB',
      category: 'laptops',
      candidates: [vivobookCoreUltra],
      offersList: [[]],
    });
    assert.deepEqual(
      vivobookDirect.map((r) => r.product.slug),
      ['asus-vivobook-s14-oled-core-ultra-7-512gb']
    );

    // 3. Connectivity-neutral tablet master excludes "Wi-Fi + Cellular" offers on wifi_only queries
    const ipadA16NeutralMaster = makeMasterProduct({
      id: 'ipad-a16-neutral',
      slug: 'apple-ipad-a16-128gb',
      name: 'Apple iPad A16 128GB',
      brand: 'Apple',
      category_id: 'cat-tablets',
      storage_gb: 128,
    } as never);
    const wifiScopedIpad = filterAndRankMcpSearchCandidates({
      query: 'iPad A16 WiFi 128GB',
      category: 'tablets',
      candidates: [ipadA16NeutralMaster],
      offersList: [
        [
          makeActiveOffer({
            id: 'ipad-wifi-only',
            masterId: ipadA16NeutralMaster.id,
            title: 'Apple iPad A16 Wi-Fi 128GB',
            priceCurrent: 8_790_000,
          }),
          makeActiveOffer({
            id: 'ipad-wifi-cellular',
            masterId: ipadA16NeutralMaster.id,
            title: 'Apple iPad A16 Wi-Fi + Cellular 128GB',
            priceCurrent: 12_490_000,
          }),
        ],
      ],
    });
    assert.equal(wifiScopedIpad.length, 1);
    assert.deepEqual(
      wifiScopedIpad[0]!.offers.map((o) => o.id),
      ['ipad-wifi-only'],
      'Wi-Fi + Cellular offer must be excluded on Wi-Fi-only tablet query'
    );

    // If Wi-Fi + Cellular is the ONLY active offer on a neutral master, reject it on Wi-Fi-only query
    assert.equal(
      filterAndRankMcpSearchCandidates({
        query: 'iPad A16 WiFi 128GB',
        category: 'tablets',
        candidates: [ipadA16NeutralMaster],
        offersList: [
          [
            makeActiveOffer({
              id: 'ipad-wifi-cellular-only',
              masterId: ipadA16NeutralMaster.id,
              title: 'Apple iPad A16 Wi-Fi + Cellular 128GB',
              priceCurrent: 12_490_000,
            }),
          ],
        ],
      }).length,
      0
    );

    // 4. Second-pass recall advances past an entire queryFetchLimit window of offer-rejected hits at limit=1
    const staleRawHits = Array.from({ length: 10 }, (_, idx) =>
      makeMasterProduct({
        id: `raw-hit-8gb-only-${idx}`,
        slug: `xiaomi-redmi-note-14-6gb-128gb-legacy-${idx}`,
        name: `Xiaomi Redmi Note 14 6GB 128GB Legacy ${idx}`,
        brand: 'Xiaomi',
        category_id: 'cat-smartphones',
        storage_gb: 128,
      } as never)
    );
    const true6gbCluster = makeMasterProduct({
      id: 'recalled-6gb-cluster',
      slug: 'xiaomi-redmi-note-14-128gb',
      name: 'Xiaomi Redmi Note 14 128GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 128,
    } as never);
    const secondPassReaders: Partial<McpDataReaders> = {
      getCachedMasterProducts: async (params) => {
        const s = (params?.search ?? '').toLowerCase();
        if (s.includes('6gb')) return staleRawHits;
        if (s.includes('xiaomi redmi note 14')) {
          return [...staleRawHits, true6gbCluster];
        }
        return [];
      },
      getCachedMasterProductOffers: async (id) => {
        if (id.startsWith('raw-hit-8gb-only-')) {
          return [
            makeActiveOffer({
              id: `wrong-8gb-offer-${id}`,
              masterId: id,
              title: 'Xiaomi Redmi Note 14 8GB 128GB',
              priceCurrent: 5_190_000,
            }),
          ];
        }
        return [
          makeActiveOffer({
            id: 'right-6gb-offer',
            masterId: id,
            title: 'Xiaomi Redmi Note 14 6GB 128GB',
            priceCurrent: 4_490_000,
          }),
        ];
      },
    };
    const resSecondPass = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'second-pass-test',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            query: 'Xiaomi Redmi Note 14 6GB 128GB',
            category: 'smartphones',
            limit: 1,
          },
        },
      }),
      {
        readers: secondPassReaders as McpDataReaders,
        rateLimiter: new BoundedSlidingWindowRateLimiter({
          maxRequests: 50,
          windowMs: 60_000,
        }),
        auditUrlRateLimiter: new BoundedSlidingWindowRateLimiter({
          maxRequests: 50,
          windowMs: 60_000,
        }),
      }
    );
    const secondPassJson = (await resSecondPass.json()) as {
      result: {
        structuredContent: {
          items: Array<{ slug: string; verified_min_price_vnd: number | null }>;
        };
      };
    };
    assert.deepEqual(
      secondPassJson.result.structuredContent.items.map((i) => i.slug),
      ['xiaomi-redmi-note-14-128gb']
    );
    assert.equal(
      secondPassJson.result.structuredContent.items[0]!.verified_min_price_vnd,
      4_490_000
    );

    // 5. Surrogate-pair safe truncation when astral emoji straddles maxLen boundary
    const boundaryEmojiTitle = `Apple iPhone 16 128GB ${'x'.repeat(1001)}\uD83D\uDE80`;
    assert.equal(boundaryEmojiTitle.length, 1025);
    const emojiProduct = makeMasterProduct({
      id: 'emoji-ip16',
      slug: 'apple-iphone-16-128gb',
      name: boundaryEmojiTitle,
      brand: 'Apple',
      category_id: 'cat-smartphones',
      storage_gb: 128,
    } as never);
    const emojiRanked = filterAndRankMcpSearchCandidates({
      query: `iPhone 16 128GB ${' '.repeat(239)}\uD83D\uDE80`,
      category: 'smartphones',
      candidates: [emojiProduct],
      offersList: [
        [
          makeActiveOffer({
            id: 'emoji-off',
            masterId: 'emoji-ip16',
            title: boundaryEmojiTitle,
            priceCurrent: 18_990_000,
          }),
        ],
      ],
    });
    assert.equal(emojiRanked.length, 1);

    // 6. Glued tier+digit tokens ("Z Flip6" <-> "Z Flip 6", "Z Fold6" <-> "Z Fold 6")
    //    count tiers symmetrically in both directions without merging "Z" + "6" into "z6".
    const zFlip6Glued = makeMasterProduct({
      id: 'z-flip6-glued',
      slug: 'samsung-galaxy-z-flip6-256gb',
      name: 'Samsung Galaxy Z Flip6 256GB',
      brand: 'Samsung',
      category_id: 'cat-smartphones',
      storage_gb: 256,
    } as never);
    const zFlip6Spaced = makeMasterProduct({
      id: 'z-flip6-spaced',
      slug: 'samsung-galaxy-z-flip-6-256gb',
      name: 'Samsung Galaxy Z Flip 6 256GB',
      brand: 'Samsung',
      category_id: 'cat-smartphones',
      storage_gb: 256,
    } as never);
    const zFold6Glued = makeMasterProduct({
      id: 'z-fold6-glued',
      slug: 'samsung-galaxy-z-fold6-256gb',
      name: 'Samsung Galaxy Z Fold6 256GB',
      brand: 'Samsung',
      category_id: 'cat-smartphones',
      storage_gb: 256,
    } as never);

    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'Samsung Galaxy Z Flip 6 256GB',
        category: 'smartphones',
        candidates: [zFold6Glued, zFlip6Glued],
        offersList: [[], []],
      }).map((r) => r.product.slug),
      ['samsung-galaxy-z-flip6-256gb']
    );
    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'Samsung Galaxy Z Flip6 256GB',
        category: 'smartphones',
        candidates: [zFold6Glued, zFlip6Spaced],
        offersList: [[], []],
      }).map((r) => r.product.slug),
      ['samsung-galaxy-z-flip-6-256gb']
    );

    // HP factory MTM code "14-fe0015TU" must never falsely trigger "fe" tier count
    const hpPavilionMtm = makeMasterProduct({
      id: 'hp-pavilion-fe0015tu',
      slug: 'hp-pavilion-14-fe0015tu-512gb',
      name: 'HP Pavilion 14-fe0015TU 512GB',
      brand: 'HP',
      category_id: 'cat-laptops',
      storage_gb: 512,
    } as never);
    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'HP Pavilion 512GB',
        category: 'laptops',
        candidates: [hpPavilionMtm],
        offersList: [[]],
      }).map((r) => r.product.slug),
      ['hp-pavilion-14-fe0015tu-512gb']
    );

    // 7. Smartphone 5G queries preserve unlabeled 5G flagships ("iPhone 16 128GB"),
    //    reject 4G-only phones/offers, and drop unlabeled 4G siblings when an explicit
    //    5G sibling matches.
    const iphone16Unlabeled5g = makeMasterProduct({
      id: 'ip16-unlabeled-5g',
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      category_id: 'cat-smartphones',
      storage_gb: 128,
    } as never);
    const ip16RankedOn5g = filterAndRankMcpSearchCandidates({
      query: 'iPhone 16 5G 128GB',
      category: 'smartphones',
      candidates: [iphone16Unlabeled5g],
      offersList: [
        [
          makeActiveOffer({
            id: 'ip16-vna',
            masterId: iphone16Unlabeled5g.id,
            title: 'Apple iPhone 16 128GB Chính hãng VN/A',
            priceCurrent: 18_990_000,
          }),
        ],
      ],
    });
    assert.equal(ip16RankedOn5g.length, 1);
    assert.equal(ip16RankedOn5g[0]!.offers.length, 1);

    // Explicit 4G offer on neutral phone is rejected on 5G query
    const redmi14Neutral = makeMasterProduct({
      id: 'rn14-4g-offers',
      slug: 'xiaomi-redmi-note-14-128gb',
      name: 'Xiaomi Redmi Note 14 128GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 128,
    } as never);
    assert.equal(
      filterAndRankMcpSearchCandidates({
        query: 'Xiaomi Redmi Note 14 5G 128GB',
        category: 'smartphones',
        candidates: [redmi14Neutral],
        offersList: [
          [
            makeActiveOffer({
              id: 'rn14-4g-off',
              masterId: redmi14Neutral.id,
              title: 'Xiaomi Redmi Note 14 4G 8GB 128GB',
              priceCurrent: 4_790_000,
            }),
          ],
        ],
      }).length,
      0
    );

    // Unlabeled 4G sibling is dropped when explicit 5G sibling matches
    const rn15Pro4gUnlabeled = makeMasterProduct({
      id: 'rn15-pro-unlabeled-4g',
      slug: 'xiaomi-redmi-note-15-pro-256gb',
      name: 'Xiaomi Redmi Note 15 Pro 256GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 256,
    } as never);
    const rn15Pro5gExplicit = makeMasterProduct({
      id: 'rn15-pro-explicit-5g',
      slug: 'xiaomi-redmi-note-15-pro-5g-256gb',
      name: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 256,
    } as never);
    assert.deepEqual(
      filterAndRankMcpSearchCandidates({
        query: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
        category: 'smartphones',
        candidates: [rn15Pro4gUnlabeled, rn15Pro5gExplicit],
        offersList: [[], []],
      }).map((r) => r.product.slug),
      ['xiaomi-redmi-note-15-pro-5g-256gb']
    );
  });

  test('linear O(n) runtime on long inputs and isolation against hostile/revoked objects', () => {
    const adversarialQuery = `${'Apple MacBook Air 13 M4 16GB 256GB WiFi '.repeat(40)}[Tặng SIM 5G]`;
    const parsedAdversarial = parseMcpSearchSpecQualifiers(
      adversarialQuery,
      'laptops'
    );
    const adversarialRecall = buildSoftSpecRecallQueries(adversarialQuery, {
      category: 'laptops',
      includeAlphanumericVariants: true,
    });
    assert.ok(parsedAdversarial.coreTerms.length <= 64);
    assert.ok(adversarialRecall.length <= 4);

    const startMs = performance.now();
    for (let iter = 0; iter < 100; iter += 1) {
      parseMcpSearchSpecQualifiers(adversarialQuery, 'laptops');
      buildSoftSpecRecallQueries(adversarialQuery, {
        category: 'laptops',
        includeAlphanumericVariants: true,
      });
    }
    const elapsedMs = performance.now() - startMs;
    assert.ok(
      elapsedMs < 5000,
      `Expected 100 adversarial parses under 5000ms, took ${elapsedMs.toFixed(1)}ms`
    );

    const { proxy: revokedProduct, revoke } = Proxy.revocable(
      { id: 'revoked' },
      {}
    );
    revoke();

    const getterBomb = Object.defineProperty({}, 'name', {
      enumerable: true,
      get() {
        throw new Error('getter explosion');
      },
    });

    const validLaptop = makeMasterProduct({
      id: 'valid-mba',
      slug: 'apple-macbook-air-m4-13-inch-256gb',
      name: 'Apple MacBook Air M4 13 inch 256GB',
      brand: 'Apple',
      category_id: 'cat-laptops',
      ram_gb: 16,
      storage_gb: 256,
    } as never);

    const ranked = filterAndRankMcpSearchCandidates({
      query: 'MacBook Air 13 M4 16GB 256GB',
      category: 'laptops',
      candidates: [
        revokedProduct as unknown as MasterProduct,
        getterBomb as unknown as MasterProduct,
        validLaptop,
      ],
      offersList: [[], [], []],
    });
    assert.deepEqual(
      ranked.map((r) => r.product.slug),
      ['apple-macbook-air-m4-13-inch-256gb']
    );
  });

  test('regression coverage: bundled-gift offer scoping, device component phrases, post-scope 5G credit, and end-to-end @<spec-pin> propagation across MCP tools', async () => {
    // 1. Disjoint canonical @<spec-pin> parser & helpers
    assert.equal(
      buildMcpSpecScopePinSuffix({
        ramGb: 12,
        storageGb: 256,
        connectivity: '5g',
      }),
      'ram-12gb-rom-256gb-5g'
    );
    assert.equal(parseMcpSpecScopePin('iphone-16-pro-max@256gb'), null);
    assert.equal(parseMcpSpecScopePin('samsung-galaxy-watch8-32gb@44mm'), null);
    assert.equal(parseMcpSpecScopePin('__proto__@ram-12gb'), null);
    assert.equal(parseMcpSpecScopePin('apple-iphone-16@__proto__'), null);

    const parsedRamPin = parseMcpSpecScopePin(
      'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb'
    );
    assert.deepEqual(parsedRamPin, {
      baseSlug: 'xiaomi-redmi-note-15-pro-5g-256gb',
      pin: 'ram-12gb',
      ramGb: 12,
      storageGb: null,
      mmSize: null,
      screenInch: null,
      partTerms: [],
      connectivity: 'neutral',
    });
    assert.equal(
      slugSatisfiesMcpSpecPin(
        'xiaomi-redmi-note-15-pro-5g-12gb-256gb',
        parsedRamPin!
      ),
      true
    );
    assert.equal(
      slugSatisfiesMcpSpecPin(
        'xiaomi-redmi-note-15-pro-5g-256gb',
        parsedRamPin!
      ),
      false
    );

    // 2. Bundled accessory gifts ("tặng ốp lưng", "kèm bao da", "free case") MUST undergo
    //    variant checks (never bypass RAM/storage/connectivity scoping), while standalone
    //    accessory listings are excluded and device component words ("Charging Case",
    //    "Aluminum Case with Sport Band") are preserved as genuine device offers.
    const rn15GiftParent = makeMasterProduct({
      id: 'rn15-gift-parent',
      slug: 'xiaomi-redmi-note-15-pro-5g-256gb',
      name: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      min_price: 8_490_000,
      max_price: 10_490_000,
      metadata: { category_slug: 'smartphones' },
    } as never);

    const rn15GiftScoped = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
      category: 'smartphones',
      candidates: [rn15GiftParent],
      offersList: [
        [
          makeActiveOffer({
            id: 'rn15-8gb-bundled-case',
            masterId: rn15GiftParent.id,
            title:
              'Xiaomi Redmi Note 15 Pro 5G 8GB 256GB tặng ốp lưng chính hãng',
            priceCurrent: 8_490_000,
          }),
          makeActiveOffer({
            id: 'rn15-8gb-free-case-en',
            masterId: rn15GiftParent.id,
            title: 'Xiaomi Redmi Note 15 Pro 5G 8GB 256GB with free case',
            priceCurrent: 8_590_000,
          }),
          makeActiveOffer({
            id: 'rn15-standalone-case',
            masterId: rn15GiftParent.id,
            title: 'Ốp lưng Xiaomi Redmi Note 15 Pro 5G chống sốc trong suốt',
            priceCurrent: 190_000,
          }),
          makeActiveOffer({
            id: 'rn15-promo-standalone-case',
            masterId: rn15GiftParent.id,
            title: 'Mua 1 tặng 1 ốp lưng Xiaomi Redmi Note 15 Pro 5G 12GB',
            priceCurrent: 250_000,
          }),
          makeActiveOffer({
            id: 'rn15-12gb-bundled-leather',
            masterId: rn15GiftParent.id,
            title: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB kèm bao da cao cấp',
            priceCurrent: 10_490_000,
          }),
        ],
      ],
    });
    assert.equal(rn15GiftScoped.length, 1);
    assert.equal(rn15GiftScoped[0]!.specScopePin, 'ram-12gb');
    assert.deepEqual(
      rn15GiftScoped[0]!.offers.map((o) => o.id),
      ['rn15-12gb-bundled-leather']
    );

    const airpods4Product = makeMasterProduct({
      id: 'airpods-4-usb-c',
      slug: 'apple-airpods-4',
      name: 'Apple AirPods 4',
      brand: 'Apple',
      category_id: 'cat-earbuds',
      metadata: { category_slug: 'earbuds' },
    } as never);
    const airpodsScoped = filterAndRankMcpSearchCandidates({
      query: 'Apple AirPods 4',
      category: 'earbuds',
      candidates: [airpods4Product],
      offersList: [
        [
          makeActiveOffer({
            id: 'ap4-charging-case-device',
            masterId: airpods4Product.id,
            title: 'Apple AirPods 4 with USB-C Charging Case VN/A',
            priceCurrent: 3_490_000,
          }),
          makeActiveOffer({
            id: 'ap4-silicone-cover',
            masterId: airpods4Product.id,
            title: 'Bao case silicone cho Apple AirPods 4',
            priceCurrent: 150_000,
          }),
        ],
      ],
    });
    assert.equal(airpodsScoped.length, 1);

    const watch11Product = makeMasterProduct({
      id: 'watch-s11-42',
      slug: 'apple-watch-series-11-42mm',
      name: 'Apple Watch Series 11 42mm',
      brand: 'Apple',
      category_id: 'cat-smartwatches',
      metadata: { category_slug: 'smartwatches' },
    } as never);
    const watch11Scoped = filterAndRankMcpSearchCandidates({
      query: 'Apple Watch Series 11 42mm GPS',
      category: 'smartwatches',
      candidates: [watch11Product],
      offersList: [
        [
          makeActiveOffer({
            id: 'w11-aluminum-case-band',
            masterId: watch11Product.id,
            title:
              'Apple Watch Series 11 42mm GPS Aluminum Case with Sport Band',
            priceCurrent: 9_990_000,
          }),
          makeActiveOffer({
            id: 'w11-standalone-strap',
            masterId: watch11Product.id,
            title: 'Dây đeo thay thế cho Apple Watch Series 11 42mm',
            priceCurrent: 290_000,
          }),
        ],
      ],
    });
    assert.equal(watch11Scoped.length, 1);
    assert.deepEqual(
      watch11Scoped[0]!.offers.map((o) => o.id),
      ['w11-aluminum-case-band']
    );

    // 3. `hasConfirmed5g` is evaluated strictly from surviving offers AFTER RAM scoping:
    //    an 8GB 5G offer on Candidate A must NOT give Candidate A 5G credit on a 12GB 5G query.
    const mixed5gOn8gbOnly = makeMasterProduct({
      id: 'phone-a-5g-on-8gb',
      slug: 'acme-nova-x-256gb',
      name: 'Acme Nova X 256GB',
      brand: 'Acme',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      metadata: { category_slug: 'smartphones' },
    } as never);
    const confirmed5gOn12gb = makeMasterProduct({
      id: 'phone-b-5g-on-12gb',
      slug: 'acme-nova-x-5g-edition-256gb',
      name: 'Acme Nova X 256GB',
      brand: 'Acme',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      metadata: { category_slug: 'smartphones' },
    } as never);
    const postScope5gRanked = filterAndRankMcpSearchCandidates({
      query: 'Acme Nova X 5G 12GB 256GB',
      category: 'smartphones',
      candidates: [mixed5gOn8gbOnly, confirmed5gOn12gb],
      offersList: [
        [
          makeActiveOffer({
            id: 'nova-a-8gb-5g',
            masterId: mixed5gOn8gbOnly.id,
            title: 'Acme Nova X 5G 8GB 256GB',
            priceCurrent: 7_990_000,
          }),
          makeActiveOffer({
            id: 'nova-a-12gb-unlabeled',
            masterId: mixed5gOn8gbOnly.id,
            title: 'Acme Nova X 12GB 256GB',
            priceCurrent: 8_990_000,
          }),
        ],
        [
          makeActiveOffer({
            id: 'nova-b-12gb-5g',
            masterId: confirmed5gOn12gb.id,
            title: 'Acme Nova X 5G 12GB 256GB',
            priceCurrent: 9_190_000,
          }),
        ],
      ],
    });
    // Candidate A had 5G only on its filtered-out 8GB offer, so Candidate B (with surviving 12GB 5G) wins
    assert.deepEqual(
      postScope5gRanked.map((r) => r.product.slug),
      ['acme-nova-x-5g-edition-256gb']
    );

    // 4. End-to-end multi-tool propagation with production @-splitting resolvers:
    //    `search_verified_catalog` -> `get_22_store_offers_and_price_truth`,
    //    `compare_devices_by_use_case`, `calculate_effective_price`, and `optimize_combo_cart`.
    const snapshotIso = new Date().toISOString();
    const trustedMerchant = {
      id: '00000000-0000-4000-8000-000000004212',
      name: 'CellphoneS Official',
      platform: 'cellphones',
      is_official: true,
      rating_star: 4.9,
      follower_count: 120_000,
      location: 'TP.HCM',
      risk_score: 4,
      dosafe_risk_score: 4,
      review_risk_score: 4,
      review_risk_breakdown: { total_reviews: 45 },
    };

    const multiRamPhone = {
      ...rn15GiftParent,
      id: 'e2e-rn15-pro-5g',
      rating_score: 4.7,
      authentic_review_count: 24,
      expert_score_10: 8.4,
    } as unknown as MasterProduct;
    const peerPhone = makeMasterProduct({
      id: 'e2e-galaxy-a56',
      slug: 'samsung-galaxy-a56-5g-256gb',
      name: 'Samsung Galaxy A56 5G 256GB',
      brand: 'Samsung',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      min_price: 9_690_000,
      max_price: 9_690_000,
      rating_score: 4.6,
      metadata: { category_slug: 'smartphones' },
    } as never);
    const mixedConnIpad = makeMasterProduct({
      id: 'e2e-ipad-a16-mixed',
      slug: 'apple-ipad-a16-128gb',
      name: 'Apple iPad A16 11 inch 128GB',
      brand: 'Apple',
      category_id: 'cat-tablets',
      storage_gb: 128,
      min_price: 8_790_000,
      max_price: 12_490_000,
      rating_score: 4.8,
      metadata: { category_slug: 'tablets' },
    } as never);

    const e2eCatalog = [multiRamPhone, peerPhone, mixedConnIpad];
    const bySlug = new Map(e2eCatalog.map((p) => [p.slug.toLowerCase(), p]));
    const offersById = new Map<string, MerchantOffer[]>([
      [
        multiRamPhone.id,
        [
          {
            ...makeActiveOffer({
              id: 'e2e-rn15-8gb-gift',
              masterId: multiRamPhone.id,
              title: 'Xiaomi Redmi Note 15 Pro 5G 8GB 256GB tặng ốp lưng',
              priceCurrent: 8_490_000,
              observedIso: snapshotIso,
            }),
            platform: 'cellphones',
            availability: 'in_stock',
            stock: 10,
            observed_at: snapshotIso,
            merchant: trustedMerchant,
          } as unknown as MerchantOffer,
          {
            ...makeActiveOffer({
              id: 'e2e-rn15-unlabeled',
              masterId: multiRamPhone.id,
              title: 'Xiaomi Redmi Note 15 Pro 5G 256GB Chính hãng',
              priceCurrent: 8_590_000,
              observedIso: snapshotIso,
            }),
            platform: 'cellphones',
            availability: 'in_stock',
            stock: 10,
            observed_at: snapshotIso,
            merchant: trustedMerchant,
          } as unknown as MerchantOffer,
          {
            ...makeActiveOffer({
              id: 'e2e-rn15-12gb',
              masterId: multiRamPhone.id,
              title: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB Chính hãng',
              priceCurrent: 10_490_000,
              observedIso: snapshotIso,
            }),
            platform: 'cellphones',
            availability: 'in_stock',
            stock: 10,
            observed_at: snapshotIso,
            merchant: trustedMerchant,
          } as unknown as MerchantOffer,
        ],
      ],
      [
        peerPhone.id,
        [
          {
            ...makeActiveOffer({
              id: 'e2e-a56-256gb',
              masterId: peerPhone.id,
              title: 'Samsung Galaxy A56 5G 8GB 256GB Chính hãng',
              priceCurrent: 9_690_000,
              observedIso: snapshotIso,
            }),
            platform: 'cellphones',
            availability: 'in_stock',
            stock: 10,
            observed_at: snapshotIso,
            merchant: trustedMerchant,
          } as unknown as MerchantOffer,
        ],
      ],
      [
        mixedConnIpad.id,
        [
          {
            ...makeActiveOffer({
              id: 'e2e-ipad-wifi',
              masterId: mixedConnIpad.id,
              title: 'Apple iPad A16 11 inch Wi-Fi 128GB Chính hãng',
              priceCurrent: 8_790_000,
              observedIso: snapshotIso,
            }),
            platform: 'cellphones',
            availability: 'in_stock',
            stock: 8,
            observed_at: snapshotIso,
            merchant: trustedMerchant,
          } as unknown as MerchantOffer,
          {
            ...makeActiveOffer({
              id: 'e2e-ipad-5g',
              masterId: mixedConnIpad.id,
              title: 'Apple iPad A16 11 inch Wi-Fi + 5G 128GB Chính hãng',
              priceCurrent: 12_490_000,
              observedIso: snapshotIso,
            }),
            platform: 'cellphones',
            availability: 'in_stock',
            stock: 8,
            observed_at: snapshotIso,
            merchant: trustedMerchant,
          } as unknown as MerchantOffer,
        ],
      ],
    ]);

    // Bogus @ram-16gb pin must return matches=false even when an unlabeled offer exists
    const bogus16Pin = parseMcpSpecScopePin(
      'xiaomi-redmi-note-15-pro-5g-256gb@ram-16gb'
    );
    assert.ok(bogus16Pin);
    assert.equal(
      scopeOffersByMcpSpecPin({
        product: multiRamPhone,
        offers: offersById.get(multiRamPhone.id)!,
        pin: bogus16Pin,
      }).matches,
      false
    );

    const prodSplitReaders = {
      nowIso: () => snapshotIso,
      resolveCompareTokenTarget: async (rawToken: string) => {
        const atIdx = rawToken.indexOf('@');
        const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
          .trim()
          .toLowerCase();
        const hit = bySlug.get(base);
        return hit
          ? { variantSlug: hit.slug, itemId: `item-${hit.id}` }
          : { variantSlug: null, itemId: null };
      },
      resolveWatchlistSlug: async (rawToken: string) => {
        const atIdx = rawToken.indexOf('@');
        const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
          .trim()
          .toLowerCase();
        const hit = bySlug.get(base);
        return hit
          ? ({
              itemId: `item-${hit.id}`,
              itemSlug: hit.slug,
              itemName: hit.name,
              itemBrand: hit.brand,
              itemCategoryId: hit.category_id,
              variantId: hit.id,
              variantSlug: hit.slug,
              variantKey: '256gb',
              variantName: hit.name,
              sizeRequired: false,
            } as never)
          : null;
      },
      getCachedMasterProducts: async (params?: {
        categorySlug?: string;
        search?: string;
      }) => {
        const q = (params?.search ?? '').trim().toLowerCase();
        return e2eCatalog.filter((p) => {
          const cat = getMasterProductCategorySlug(p);
          if (
            params?.categorySlug &&
            params.categorySlug !== 'all' &&
            cat !== params.categorySlug
          ) {
            return false;
          }
          if (!q) return true;
          const hay = `${p.brand ?? ''} ${p.name}`.toLowerCase();
          return q
            .split(/\s+/)
            .filter(Boolean)
            .every((tok) => hay.includes(tok));
        }) as never;
      },
      getCachedMasterProductBySlug: async (s: string) =>
        (bySlug.get(s.toLowerCase()) as never) ?? null,
      getCachedCompareMasterProducts: async (csv: string) =>
        csv
          .split(',')
          .map((s) => bySlug.get(s.trim().toLowerCase()))
          .filter(Boolean) as never,
      getCachedMasterProductOffers: async (id: string) =>
        (offersById.get(id) as never) ?? [],
      getMasterProductOffersBatch: async (ids: readonly string[]) => {
        const m = new Map<string, MerchantOffer[]>();
        for (const id of ids) {
          m.set(id, offersById.get(id) ?? []);
        }
        return m;
      },
      getCachedMasterProductReviews: async () => [],
      getCachedMasterProductReviewSummary: async () => null,
      getCachedMasterProductPriceHistory: async () => ({
        points: [],
        byOffer: {},
      }),
      getCachedFilteredReviewCountsByMaster: async () => ({}),
      getCachedInspectProductOrShopUrl: async () => null as never,
      getCrossPlatformDealRadar: async () => null as never,
    } as unknown as McpDataReaders;

    const limiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });
    const auditLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await handleMcpHttpPost(
        makeMcpPostRequest({
          jsonrpc: '2.0',
          id: `e2e-${name}`,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
        {
          readers: prodSplitReaders,
          rateLimiter: limiter,
          auditUrlRateLimiter: auditLimiter,
        }
      );
      const json = (await res.json()) as {
        result: { structuredContent: Record<string, unknown> };
      };
      return json.result.structuredContent;
    };

    // 4a. Search emits @ram-12gb for multi-RAM Redmi Note 15 Pro 5G and @wifi for mixed iPad A16
    const searchRn15 = await callTool('search_verified_catalog', {
      query: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
      category: 'smartphones',
      limit: 5,
    });
    assert.equal(searchRn15.ok, true);
    const emittedRn15Slug = (
      searchRn15.items as Array<{
        slug: string;
        verified_min_price_vnd: number;
      }>
    )[0]!;
    assert.equal(
      emittedRn15Slug.slug,
      'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb'
    );
    assert.equal(emittedRn15Slug.verified_min_price_vnd, 10_490_000);

    const searchIpadWifi = await callTool('search_verified_catalog', {
      query: 'iPad A16 WiFi 128GB',
      category: 'tablets',
      limit: 5,
    });
    assert.equal(searchIpadWifi.ok, true);
    const emittedIpadWifi = (
      searchIpadWifi.items as Array<{
        slug: string;
        verified_min_price_vnd: number;
      }>
    )[0]!;
    assert.equal(emittedIpadWifi.slug, 'apple-ipad-a16-128gb@wifi');
    assert.equal(emittedIpadWifi.verified_min_price_vnd, 8_790_000);

    // 4b. get_22_store_offers_and_price_truth preserves @ram-12gb (10.49M, never 8.49M) and @wifi (8.79M, never 12.49M)
    const offersRn15 = await callTool('get_22_store_offers_and_price_truth', {
      slug: emittedRn15Slug.slug,
      limit: 10,
    });
    assert.equal(offersRn15.ok, true);
    assert.equal(
      (offersRn15.product as { slug: string }).slug,
      'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb'
    );
    assert.equal(
      String(offersRn15.canonical_citation_url).includes('@'),
      false
    );
    assert.deepEqual(
      (
        offersRn15.offers as Array<{ id: string; price_current_vnd: number }>
      ).map((o) => ({ id: o.id, price: o.price_current_vnd })),
      [{ id: 'e2e-rn15-12gb', price: 10_490_000 }]
    );

    const offersIpadWifi = await callTool(
      'get_22_store_offers_and_price_truth',
      {
        slug: emittedIpadWifi.slug,
        limit: 10,
      }
    );
    assert.equal(offersIpadWifi.ok, true);
    assert.deepEqual(
      (
        offersIpadWifi.offers as Array<{
          id: string;
          price_current_vnd: number;
        }>
      ).map((o) => ({ id: o.id, price: o.price_current_vnd })),
      [{ id: 'e2e-ipad-wifi', price: 8_790_000 }]
    );

    const offersBogus16 = await callTool(
      'get_22_store_offers_and_price_truth',
      {
        slug: 'xiaomi-redmi-note-15-pro-5g-256gb@ram-16gb',
        limit: 10,
      }
    );
    assert.equal(offersBogus16.ok, false);

    // 4c. compare_devices_by_use_case preserves @ram-12gb floor (10.49M) and emits pinned slug
    const cmpRn15 = await callTool('compare_devices_by_use_case', {
      slugs: [emittedRn15Slug.slug, 'samsung-galaxy-a56-5g-256gb'],
    });
    assert.equal(cmpRn15.ok, true);
    const cmpRn15Device = (
      cmpRn15.devices as Array<{
        slug: string;
        verified_min_price_vnd: number | null;
      }>
    ).find((d) => d.slug.startsWith('xiaomi-redmi-note-15-pro-5g-256gb'));
    assert.ok(cmpRn15Device);
    assert.equal(
      cmpRn15Device.slug,
      'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb'
    );
    assert.equal(cmpRn15Device.verified_min_price_vnd, 10_490_000);

    // 4d. calculate_effective_price preserves @ram-12gb (10.49M) and rejects bogus @ram-16gb without leaking min_price=8.49M
    const effRn15 = await callTool('calculate_effective_price', {
      slug: emittedRn15Slug.slug,
    });
    assert.equal(effRn15.ok, true);
    assert.equal(
      (effRn15.product as { slug: string }).slug,
      'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb'
    );
    assert.equal(String(effRn15.canonical_citation_url).includes('@'), false);
    assert.equal(
      (
        effRn15.best_plausible_offer as {
          id: string;
          price_current_vnd: number;
        }
      ).price_current_vnd,
      10_490_000
    );

    const effBogus16 = await callTool('calculate_effective_price', {
      slug: 'xiaomi-redmi-note-15-pro-5g-256gb@ram-16gb',
    });
    assert.equal(effBogus16.ok, false);

    // 4e. optimize_combo_cart preserves @ram-12gb + @wifi (10.49M + 8.79M) and strips @ pins from canonical_citation_url
    const comboRes = await callTool('optimize_combo_cart', {
      items: [emittedRn15Slug.slug, emittedIpadWifi.slug],
    });
    assert.equal(comboRes.ok, true);
    assert.equal(
      (comboRes.single_store_best as { items_subtotal_vnd: number })
        .items_subtotal_vnd,
      10_490_000 + 8_790_000
    );
    assert.equal(
      comboRes.canonical_citation_url,
      'https://rate.vn/watchlist?items=xiaomi-redmi-note-15-pro-5g-256gb,apple-ipad-a16-128gb'
    );
  });

  test('spec-pin baseSlug preservation, >96 offer scans, glued series stems, @part / @inch pins, bracketed cellular qualifiers, and category=all tech inference', async () => {
    const snapshotIso = new Date().toISOString();
    const trustedMerchant = {
      id: '00000000-0000-4000-8000-000000004213',
      name: 'FPT Shop Official',
      platform: 'fptshop',
      is_official: true,
      rating_star: 4.9,
      follower_count: 150_000,
      location: 'Ha Noi',
      risk_score: 3,
      dosafe_risk_score: 3,
      review_risk_score: 3,
      review_risk_breakdown: { total_reviews: 60 },
    };
    const mkTrustedOffer = (params: {
      id: string;
      masterId: string;
      title: string;
      priceCurrent: number;
    }): MerchantOffer =>
      ({
        ...makeActiveOffer({ ...params, observedIso: snapshotIso }),
        platform: 'fptshop',
        availability: 'in_stock',
        stock: 10,
        observed_at: snapshotIso,
        merchant: trustedMerchant,
      }) as unknown as MerchantOffer;

    // 1. >96 offer scan: 120 cheaper 8GB offers followed by 1 12GB offer at index 120.
    const highOfferCountPhone = makeMasterProduct({
      id: 'p-rn15-121-offers',
      slug: 'xiaomi-redmi-note-15-pro-5g-256gb',
      name: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      min_price: 8_490_000,
      max_price: 10_490_000,
      metadata: { category_slug: 'smartphones' },
    } as never);
    const manyOffers: MerchantOffer[] = [];
    for (let idx = 0; idx < 120; idx += 1) {
      manyOffers.push(
        mkTrustedOffer({
          id: `off-8gb-${idx}`,
          masterId: highOfferCountPhone.id,
          title: `Xiaomi Redmi Note 15 Pro 5G 8GB 256GB Store #${idx}`,
          priceCurrent: 8_490_000 + idx * 1_000,
        })
      );
    }
    manyOffers.push(
      mkTrustedOffer({
        id: 'off-12gb-120',
        masterId: highOfferCountPhone.id,
        title: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB Flagship Store',
        priceCurrent: 10_490_000,
      })
    );
    const ranked121 = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
      category: 'smartphones',
      candidates: [highOfferCountPhone],
      offersList: [manyOffers],
    });
    assert.equal(ranked121.length, 1);
    assert.equal(ranked121[0]!.specScopePin, 'ram-12gb');
    assert.deepEqual(
      ranked121[0]!.offers.map((o) => o.id),
      ['off-12gb-120']
    );

    // 2. Glued series stems: TabA9, FindX8, MateX6, WatchGT5 match spaced catalog titles and reject wrong generations.
    const gluedCases: Array<{
      query: string;
      category: string;
      goodSlug: string;
      goodName: string;
      badSlug: string;
      badName: string;
    }> = [
      {
        query: 'Samsung Galaxy TabA9 128GB',
        category: 'tablets',
        goodSlug: 'samsung-galaxy-tab-a9-128gb',
        goodName: 'Samsung Galaxy Tab A9 WiFi 128GB',
        badSlug: 'samsung-galaxy-tab-a8-128gb',
        badName: 'Samsung Galaxy Tab A8 WiFi 128GB',
      },
      {
        query: 'OPPO FindX8 256GB',
        category: 'smartphones',
        goodSlug: 'oppo-find-x8-256gb',
        goodName: 'OPPO Find X8 5G 256GB',
        badSlug: 'oppo-find-x7-256gb',
        badName: 'OPPO Find X7 5G 256GB',
      },
      {
        query: 'Huawei MateX6 512GB',
        category: 'smartphones',
        goodSlug: 'huawei-mate-x6-512gb',
        goodName: 'Huawei Mate X6 512GB',
        badSlug: 'huawei-mate-x5-512gb',
        badName: 'Huawei Mate X5 512GB',
      },
      {
        query: 'Huawei WatchGT5 46mm',
        category: 'smartwatches',
        goodSlug: 'huawei-watch-gt-5-46mm',
        goodName: 'Huawei Watch GT 5 46mm',
        badSlug: 'huawei-watch-gt-4-46mm',
        badName: 'Huawei Watch GT 4 46mm',
      },
    ];
    for (const tc of gluedCases) {
      const goodProd = makeMasterProduct({
        id: `good-${tc.goodSlug}`,
        slug: tc.goodSlug,
        name: tc.goodName,
        category_id: `cat-${tc.category}`,
        metadata: { category_slug: tc.category },
      } as never);
      const badProd = makeMasterProduct({
        id: `bad-${tc.badSlug}`,
        slug: tc.badSlug,
        name: tc.badName,
        category_id: `cat-${tc.category}`,
        metadata: { category_slug: tc.category },
      } as never);
      const res = filterAndRankMcpSearchCandidates({
        query: tc.query,
        category: tc.category,
        candidates: [badProd, goodProd],
        offersList: [
          [
            mkTrustedOffer({
              id: `o-${tc.badSlug}`,
              masterId: badProd.id,
              title: tc.badName,
              priceCurrent: 6_990_000,
            }),
          ],
          [
            mkTrustedOffer({
              id: `o-${tc.goodSlug}`,
              masterId: goodProd.id,
              title: tc.goodName,
              priceCurrent: 7_990_000,
            }),
          ],
        ],
      });
      assert.deepEqual(
        res.map((r) => r.product.slug),
        [tc.goodSlug],
        `glued stem query "${tc.query}" must recall only ${tc.goodSlug}`
      );
    }

    // 3. Bracketed connectivity qualifiers vs promo SIM gift brackets on Wi-Fi-only tablet searches.
    const bracketIpad = makeMasterProduct({
      id: 'p-ipad-brackets',
      slug: 'apple-ipad-a16-128gb',
      name: 'Apple iPad A16 11 inch 128GB',
      brand: 'Apple',
      category_id: 'cat-tablets',
      storage_gb: 128,
      metadata: { category_slug: 'tablets' },
    } as never);
    const bracketOffers: MerchantOffer[] = [
      mkTrustedOffer({
        id: 'off-cellular-parens',
        masterId: bracketIpad.id,
        title: 'Apple iPad A16 11 inch 128GB (Wi-Fi + Cellular, eSIM)',
        priceCurrent: 8_190_000,
      }),
      mkTrustedOffer({
        id: 'off-5g-parens',
        masterId: bracketIpad.id,
        title: 'Apple iPad A16 11 inch 128GB (5G eSIM)',
        priceCurrent: 8_290_000,
      }),
      mkTrustedOffer({
        id: 'off-wifi-promo-sim',
        masterId: bracketIpad.id,
        title:
          'Apple iPad A16 11 inch Wi-Fi 128GB [Tặng SIM 5G data] (Kèm eSIM du lịch)',
        priceCurrent: 8_990_000,
      }),
    ];
    const rankedBrackets = filterAndRankMcpSearchCandidates({
      query: 'iPad A16 WiFi 128GB',
      category: 'tablets',
      candidates: [bracketIpad],
      offersList: [bracketOffers],
    });
    assert.equal(rankedBrackets.length, 1);
    assert.equal(rankedBrackets[0]!.specScopePin, 'wifi');
    assert.deepEqual(
      rankedBrackets[0]!.offers.map((o) => o.id),
      ['off-wifi-promo-sim']
    );

    // 4. Bare Apple screen inch conflict guard ("Apple MacBook Air M4 15 256GB" and 15-inch-only offer rejected on 13-inch query).
    const bare15Mac = makeMasterProduct({
      id: 'p-mba-m4-bare-15',
      slug: 'apple-macbook-air-m4-15-256gb',
      name: 'Apple MacBook Air M4 15 256GB',
      brand: 'Apple',
      category_id: 'cat-laptops',
      storage_gb: 256,
      metadata: { category_slug: 'laptops' },
    } as never);
    const neutral15OnlyMac = makeMasterProduct({
      id: 'p-mba-m4-neutral-15-only',
      slug: 'apple-macbook-air-m4-256gb',
      name: 'Apple MacBook Air M4 256GB',
      brand: 'Apple',
      category_id: 'cat-laptops',
      storage_gb: 256,
      metadata: { category_slug: 'laptops' },
    } as never);
    const ranked13Check = filterAndRankMcpSearchCandidates({
      query: 'MacBook Air 13 M4 16GB 256GB',
      category: 'laptops',
      candidates: [bare15Mac, neutral15OnlyMac],
      offersList: [
        [
          mkTrustedOffer({
            id: 'off-bare-15',
            masterId: bare15Mac.id,
            title: 'Apple MacBook Air M4 15 16GB 256GB',
            priceCurrent: 31_490_000,
          }),
        ],
        [
          mkTrustedOffer({
            id: 'off-neutral-15-inch',
            masterId: neutral15OnlyMac.id,
            title: 'Apple MacBook Air M4 15 inch 16GB 256GB',
            priceCurrent: 31_490_000,
          }),
        ],
      ],
    });
    assert.equal(ranked13Check.length, 0);

    // 5. End-to-end MCP verification for:
    //    - Item-fallback @-splitting resolver preserving 256GB on `samsung-galaxy-tab-s10-fe-5g-256gb@5g`
    //      and resolving `<itemSlug>@rom-256gb` (`samsung-galaxy-tab-s10-fe-5g@rom-256gb`)
    //    - Neutral MTM parent `lenovo-loq-15irh11e-512gb@part-83y9003vvn` + `minPriceVnd` deferral
    //    - Neutral MacBook parent `apple-macbook-air-m4-256gb@inch-15` + `minPriceVnd` deferral
    //    - Explicit tech category inference on `category: 'all'` ("Laptop Apple") + batch offer reader
    assert.equal(inferExplicitTechCategoryFromQuery('Laptop Apple'), 'laptops');
    assert.equal(
      inferExplicitTechCategoryFromQuery('Máy tính bảng Xiaomi'),
      'tablets'
    );
    assert.equal(
      inferExplicitTechCategoryFromQuery('Ốp lưng cho điện thoại iPhone'),
      null
    );

    const tab128 = makeMasterProduct({
      id: 'm-tab-s10-fe-5g-128',
      slug: 'samsung-galaxy-tab-s10-fe-5g-128gb',
      name: 'Samsung Galaxy Tab S10 FE 5G 128GB',
      brand: 'Samsung',
      category_id: 'cat-tablets',
      storage_gb: 128,
      min_price: 11_490_000,
      max_price: 11_490_000,
      metadata: { category_slug: 'tablets' },
    } as never);
    const tab256 = makeMasterProduct({
      id: 'm-tab-s10-fe-5g-256',
      slug: 'samsung-galaxy-tab-s10-fe-5g-256gb',
      name: 'Samsung Galaxy Tab S10 FE 5G 256GB',
      brand: 'Samsung',
      category_id: 'cat-tablets',
      storage_gb: 256,
      min_price: 11_490_000,
      max_price: 13_490_000,
      metadata: { category_slug: 'tablets' },
    } as never);
    const peerTablet = makeMasterProduct({
      id: 'm-ipad-air-m3-128',
      slug: 'apple-ipad-air-m3-11-inch-wifi-128gb',
      name: 'Apple iPad Air M3 11 inch WiFi 128GB',
      brand: 'Apple',
      category_id: 'cat-tablets',
      storage_gb: 128,
      min_price: 16_490_000,
      max_price: 16_490_000,
      metadata: { category_slug: 'tablets' },
    } as never);
    const loqParent = makeMasterProduct({
      id: 'm-lenovo-loq-parent',
      slug: 'lenovo-loq-15irh11e-512gb',
      name: 'Lenovo LOQ 15IRH11E 16GB 512GB',
      brand: 'Lenovo',
      category_id: 'cat-laptops',
      ram_gb: 16,
      storage_gb: 512,
      min_price: 19_990_000,
      max_price: 22_490_000,
      metadata: { category_slug: 'laptops' },
    } as never);
    const mbaMixedInch = makeMasterProduct({
      id: 'm-mba-m4-mixed-inch',
      slug: 'apple-macbook-air-m4-256gb',
      name: 'Apple MacBook Air M4 16GB 256GB',
      brand: 'Apple',
      category_id: 'cat-laptops',
      ram_gb: 16,
      storage_gb: 256,
      min_price: 26_990_000,
      max_price: 31_990_000,
      metadata: { category_slug: 'laptops' },
    } as never);
    const iphoneDecoy = makeMasterProduct({
      id: 'm-iphone-16-decoy',
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      category_id: 'cat-smartphones',
      storage_gb: 128,
      min_price: 18_990_000,
      max_price: 18_990_000,
      metadata: { category_slug: 'smartphones' },
    } as never);
    const airpodsDecoy = makeMasterProduct({
      id: 'm-airpods-4-decoy',
      slug: 'apple-airpods-4',
      name: 'Apple AirPods 4',
      brand: 'Apple',
      category_id: 'cat-earbuds',
      min_price: 3_490_000,
      max_price: 3_490_000,
      metadata: { category_slug: 'earbuds' },
    } as never);

    const catalog = [
      iphoneDecoy,
      airpodsDecoy,
      tab128,
      tab256,
      peerTablet,
      loqParent,
      mbaMixedInch,
    ];
    const bySlug = new Map(catalog.map((p) => [p.slug.toLowerCase(), p]));
    const offersMap = new Map<string, MerchantOffer[]>([
      [
        tab128.id,
        [
          mkTrustedOffer({
            id: 'off-tab-128-5g',
            masterId: tab128.id,
            title: 'Samsung Galaxy Tab S10 FE 5G 128GB',
            priceCurrent: 11_490_000,
          }),
        ],
      ],
      [
        tab256.id,
        [
          mkTrustedOffer({
            id: 'off-tab-256-wifi-mislinked',
            masterId: tab256.id,
            title: 'Samsung Galaxy Tab S10 FE Wi-Fi 256GB',
            priceCurrent: 11_490_000,
          }),
          mkTrustedOffer({
            id: 'off-tab-256-5g',
            masterId: tab256.id,
            title: 'Samsung Galaxy Tab S10 FE 5G 256GB',
            priceCurrent: 13_490_000,
          }),
        ],
      ],
      [
        peerTablet.id,
        [
          mkTrustedOffer({
            id: 'off-ipad-air-m3',
            masterId: peerTablet.id,
            title: 'Apple iPad Air M3 11 inch Wi-Fi 128GB',
            priceCurrent: 16_490_000,
          }),
        ],
      ],
      [
        loqParent.id,
        [
          mkTrustedOffer({
            id: 'off-loq-004vvn',
            masterId: loqParent.id,
            title: 'Laptop Lenovo LOQ 15IRH11E 83Y9004VVN i5 16GB 512GB',
            priceCurrent: 19_990_000,
          }),
          mkTrustedOffer({
            id: 'off-loq-003vvn',
            masterId: loqParent.id,
            title: 'Laptop Lenovo LOQ 15IRH11E 83Y9003VVN i7 16GB 512GB',
            priceCurrent: 22_490_000,
          }),
        ],
      ],
      [
        mbaMixedInch.id,
        [
          mkTrustedOffer({
            id: 'off-mba-13',
            masterId: mbaMixedInch.id,
            title: 'Apple MacBook Air M4 13 inch 16GB 256GB',
            priceCurrent: 26_990_000,
          }),
          mkTrustedOffer({
            id: 'off-mba-15',
            masterId: mbaMixedInch.id,
            title: 'Apple MacBook Air M4 15 inch 16GB 256GB',
            priceCurrent: 31_990_000,
          }),
        ],
      ],
      [
        iphoneDecoy.id,
        [
          mkTrustedOffer({
            id: 'off-iphone-16',
            masterId: iphoneDecoy.id,
            title: 'Apple iPhone 16 128GB VN/A',
            priceCurrent: 18_990_000,
          }),
        ],
      ],
      [
        airpodsDecoy.id,
        [
          mkTrustedOffer({
            id: 'off-airpods-4',
            masterId: airpodsDecoy.id,
            title: 'Apple AirPods 4 Chính hãng',
            priceCurrent: 3_490_000,
          }),
        ],
      ],
    ]);

    // Simulate production `compareTarget` / `resolveWatchlistSlug` behavior on a multi-variant Item:
    // - Item slug: `samsung-galaxy-tab-s10-fe-5g` with variants `128gb` (default) and `256gb`.
    // - Whenever ANY `@<key>` is passed that isn't `'256gb'`, the Item resolver ignores `256gb`
    //   on the base variant and falls back to the default `128gb` variant!
    const resolveTabItem = (rawToken: string) => {
      const atIdx = rawToken.indexOf('@');
      const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
        .trim()
        .toLowerCase();
      const key =
        atIdx === -1
          ? null
          : rawToken
              .slice(atIdx + 1)
              .trim()
              .toLowerCase();
      const isTabFamily =
        base === 'samsung-galaxy-tab-s10-fe-5g' ||
        base === tab128.slug ||
        base === tab256.slug;
      if (isTabFamily) {
        if (key !== null) {
          const picked = key === '256gb' ? tab256 : tab128;
          return {
            itemId: 'item-tab-s10-fe-5g',
            itemSlug: 'samsung-galaxy-tab-s10-fe-5g',
            variantSlug: picked.slug,
            variantId: picked.id,
            variantKey: picked === tab256 ? '256gb' : '128gb',
            categoryId: 'cat-tablets',
          };
        }
        const picked = base === tab256.slug ? tab256 : tab128;
        return {
          itemId: 'item-tab-s10-fe-5g',
          itemSlug: 'samsung-galaxy-tab-s10-fe-5g',
          variantSlug: picked.slug,
          variantId: picked.id,
          variantKey: picked === tab256 ? '256gb' : '128gb',
          categoryId: 'cat-tablets',
        };
      }
      const hit = bySlug.get(base);
      if (!hit) return null;
      return {
        itemId: `item-${hit.id}`,
        itemSlug: hit.slug,
        variantSlug: hit.slug,
        variantId: hit.id,
        variantKey: 'default',
        categoryId: hit.category_id,
      };
    };

    const recordedProductQueries: Array<{
      categorySlug?: string;
      search?: string;
    }> = [];
    let batchOfferCalls = 0;

    const itemFallbackReaders = {
      nowIso: () => snapshotIso,
      resolveCompareTokenTarget: async (rawToken: string) => {
        const res = resolveTabItem(rawToken);
        return res
          ? { variantSlug: res.variantSlug, itemId: res.itemId }
          : { variantSlug: null, itemId: null };
      },
      resolveWatchlistSlug: async (rawToken: string) => {
        // Production `item-compare.ts` `resolveWatchlistSlug` rejects `@` tokens!
        if (rawToken.includes('@')) return null;
        const res = resolveTabItem(rawToken);
        if (!res) return null;
        const master = bySlug.get(res.variantSlug);
        return {
          itemId: res.itemId,
          itemSlug: res.itemSlug,
          itemName: master?.name ?? res.variantSlug,
          itemBrand: master?.brand ?? 'Test',
          itemCategoryId: res.categoryId,
          variantId: res.variantId,
          variantSlug: res.variantSlug,
          variantKey: res.variantKey,
          variantName: master?.name ?? res.variantSlug,
          sizeRequired: true,
        } as never;
      },
      getCachedMasterProducts: async (params?: {
        categorySlug?: string;
        search?: string;
        minPrice?: number;
      }) => {
        recordedProductQueries.push({
          categorySlug: params?.categorySlug,
          search: params?.search,
        });
        const q = (params?.search ?? '').trim().toLowerCase();
        return catalog.filter((p) => {
          const cat = getMasterProductCategorySlug(p);
          if (
            params?.categorySlug &&
            params.categorySlug !== 'all' &&
            cat !== params.categorySlug
          ) {
            return false;
          }
          if (
            typeof params?.minPrice === 'number' &&
            (p.min_price ?? 0) < params.minPrice
          ) {
            return false;
          }
          if (!q) return true;
          const hay = `${p.brand ?? ''} ${p.name}`.toLowerCase();
          return q
            .split(/\s+/)
            .filter(Boolean)
            .every((tok) => hay.includes(tok));
        }) as never;
      },
      getCachedMasterProductBySlug: async (s: string) =>
        (bySlug.get(s.toLowerCase()) as never) ?? null,
      getCachedCompareMasterProducts: async (csv: string) =>
        csv
          .split(',')
          .map((s) => bySlug.get(s.trim().toLowerCase()))
          .filter(Boolean) as never,
      getCachedMasterProductOffers: async (id: string) =>
        (offersMap.get(id) as never) ?? [],
      getMasterProductOffersBatch: async (ids: readonly string[]) => {
        batchOfferCalls += 1;
        const m = new Map<string, MerchantOffer[]>();
        for (const id of ids) {
          m.set(id, offersMap.get(id) ?? []);
        }
        return m;
      },
      getCachedMasterProductReviews: async () => [],
      getCachedMasterProductReviewSummary: async () => null,
      getCachedMasterProductPriceHistory: async () => ({
        points: [],
        byOffer: {},
      }),
      getCachedFilteredReviewCountsByMaster: async () => ({}),
      getCachedInspectProductOrShopUrl: async () => null as never,
      getCrossPlatformDealRadar: async () => null as never,
      getCachedMerchantProfileById: async () => null,
      getCachedCategorySlugById: async () =>
        new Map([
          ['cat-tablets', 'tablets'],
          ['cat-laptops', 'laptops'],
          ['cat-smartphones', 'smartphones'],
          ['cat-earbuds', 'earbuds'],
        ]),
      getCategorySlugByIdUncached: async (cid: string) =>
        cid.replace(/^cat-/, ''),
    } as unknown as McpDataReaders;

    const limiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });
    const auditLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 200,
      windowMs: 60_000,
    });
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await handleMcpHttpPost(
        makeMcpPostRequest({
          jsonrpc: '2.0',
          id: `reg-${name}`,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
        {
          readers: itemFallbackReaders,
          rateLimiter: limiter,
          auditUrlRateLimiter: auditLimiter,
        }
      );
      const json = (await res.json()) as {
        result: { structuredContent: Record<string, unknown> };
      };
      return json.result.structuredContent;
    };

    // 5a. `samsung-galaxy-tab-s10-fe-5g-256gb@5g` preserves 256GB (13.49M, never falling back to 128GB 11.49M!)
    const tabSearch = await callTool('search_verified_catalog', {
      query: 'Samsung Galaxy Tab S10 FE 5G 256GB',
      category: 'tablets',
      limit: 5,
    });
    assert.equal(tabSearch.ok, true);
    const tabHit = (
      tabSearch.items as Array<{ slug: string; verified_min_price_vnd: number }>
    )[0]!;
    assert.equal(tabHit.slug, 'samsung-galaxy-tab-s10-fe-5g-256gb@5g');
    assert.equal(tabHit.verified_min_price_vnd, 13_490_000);

    const tabOffers = await callTool('get_22_store_offers_and_price_truth', {
      slug: tabHit.slug,
      limit: 10,
    });
    assert.equal(tabOffers.ok, true);
    assert.equal(
      (tabOffers.product as { slug: string }).slug,
      'samsung-galaxy-tab-s10-fe-5g-256gb@5g'
    );
    assert.deepEqual(
      (
        tabOffers.offers as Array<{ id: string; price_current_vnd: number }>
      ).map((o) => ({ id: o.id, price: o.price_current_vnd })),
      [{ id: 'off-tab-256-5g', price: 13_490_000 }]
    );

    const tabItemRomOffers = await callTool(
      'get_22_store_offers_and_price_truth',
      {
        slug: 'samsung-galaxy-tab-s10-fe-5g@rom-256gb-5g',
        limit: 10,
      }
    );
    assert.equal(tabItemRomOffers.ok, true);
    assert.equal(
      (tabItemRomOffers.product as { slug: string }).slug,
      'samsung-galaxy-tab-s10-fe-5g-256gb@rom-256gb-5g'
    );

    const tabCompare = await callTool('compare_devices_by_use_case', {
      slugs: [tabHit.slug, peerTablet.slug],
    });
    assert.equal(tabCompare.ok, true);
    const tabCompared = (
      tabCompare.devices as Array<{
        slug: string;
        verified_min_price_vnd: number;
      }>
    ).find((d) => d.slug.startsWith('samsung-galaxy-tab-s10-fe-5g'));
    assert.ok(tabCompared);
    assert.equal(tabCompared.slug, 'samsung-galaxy-tab-s10-fe-5g-256gb@5g');
    assert.equal(tabCompared.verified_min_price_vnd, 13_490_000);

    const tabEff = await callTool('calculate_effective_price', {
      slug: tabHit.slug,
    });
    assert.equal(tabEff.ok, true);
    assert.equal(
      (tabEff.best_plausible_offer as { price_current_vnd: number })
        .price_current_vnd,
      13_490_000
    );

    const tabCombo = await callTool('optimize_combo_cart', {
      items: [tabHit.slug, peerTablet.slug],
    });
    assert.equal(tabCombo.ok, true);
    assert.equal(
      (tabCombo.single_store_best as { items_subtotal_vnd: number })
        .items_subtotal_vnd,
      13_490_000 + 16_490_000
    );

    // 5b. Neutral MTM parent `lenovo-loq-15irh11e-512gb` with `minPriceVnd: 21_000_000` defers SQL min_price,
    //     emits `@part-83y9003vvn` (22.49M, never 19.99M), and propagates across downstream tools.
    const loqSearch = await callTool('search_verified_catalog', {
      query: 'Lenovo LOQ 15IRH11E-83Y9003VVN',
      category: 'laptops',
      minPriceVnd: 21_000_000,
      limit: 5,
    });
    assert.equal(loqSearch.ok, true);
    const loqHit = (
      loqSearch.items as Array<{ slug: string; verified_min_price_vnd: number }>
    )[0]!;
    assert.equal(loqHit.slug, 'lenovo-loq-15irh11e-512gb@part-83y9003vvn');
    assert.equal(loqHit.verified_min_price_vnd, 22_490_000);

    const loqOffers = await callTool('get_22_store_offers_and_price_truth', {
      slug: loqHit.slug,
      limit: 10,
    });
    assert.equal(loqOffers.ok, true);
    assert.deepEqual(
      (
        loqOffers.offers as Array<{ id: string; price_current_vnd: number }>
      ).map((o) => ({ id: o.id, price: o.price_current_vnd })),
      [{ id: 'off-loq-003vvn', price: 22_490_000 }]
    );

    const loqBogusPart = await callTool('get_22_store_offers_and_price_truth', {
      slug: 'lenovo-loq-15irh11e-512gb@part-83y9999vvn',
      limit: 10,
    });
    assert.equal(loqBogusPart.ok, false);

    // 5c. Neutral MacBook parent with 13-inch (26.99M) + 15-inch (31.99M) offers + `minPriceVnd: 30_000_000`
    //     emits `apple-macbook-air-m4-256gb@inch-15` and preserves 31.99M across compare & combo cart.
    const mba15Search = await callTool('search_verified_catalog', {
      query: 'MacBook Air 15 M4 16GB 256GB',
      category: 'laptops',
      minPriceVnd: 30_000_000,
      limit: 5,
    });
    assert.equal(mba15Search.ok, true);
    const mba15Hit = (
      mba15Search.items as Array<{
        slug: string;
        verified_min_price_vnd: number;
      }>
    )[0]!;
    assert.equal(mba15Hit.slug, 'apple-macbook-air-m4-256gb@inch-15');
    assert.equal(mba15Hit.verified_min_price_vnd, 31_990_000);

    const laptopCmp = await callTool('compare_devices_by_use_case', {
      slugs: [loqHit.slug, mba15Hit.slug],
    });
    assert.equal(laptopCmp.ok, true);
    assert.deepEqual(
      (
        laptopCmp.devices as Array<{
          slug: string;
          verified_min_price_vnd: number;
        }>
      ).map((d) => ({ slug: d.slug, min: d.verified_min_price_vnd })),
      [
        {
          slug: 'lenovo-loq-15irh11e-512gb@part-83y9003vvn',
          min: 22_490_000,
        },
        {
          slug: 'apple-macbook-air-m4-256gb@inch-15',
          min: 31_990_000,
        },
      ]
    );

    const laptopCombo = await callTool('optimize_combo_cart', {
      items: [loqHit.slug, mba15Hit.slug],
    });
    assert.equal(laptopCombo.ok, true);
    assert.equal(
      (laptopCombo.single_store_best as { items_subtotal_vnd: number })
        .items_subtotal_vnd,
      22_490_000 + 31_990_000
    );

    // 5d. `category: 'all'` with explicit category noun "Laptop Apple" infers `laptops` on recall,
    //     rejects iPhone + AirPods decoys, and invokes `getMasterProductOffersBatch`.
    recordedProductQueries.length = 0;
    const beforeBatchCalls = batchOfferCalls;
    const laptopAllSearch = await callTool('search_verified_catalog', {
      query: 'Laptop Apple',
      category: 'all',
      limit: 5,
    });
    assert.equal(laptopAllSearch.ok, true);
    assert.deepEqual(
      (laptopAllSearch.items as Array<{ slug: string }>).map((i) => i.slug),
      ['apple-macbook-air-m4-256gb']
    );
    assert.equal(
      recordedProductQueries.some(
        (q) =>
          q.categorySlug === 'laptops' && q.search?.toLowerCase() === 'apple'
      ),
      true,
      'recall query after stripping "Laptop" must scope getCachedMasterProducts to inferred category "laptops"'
    );
    assert.equal(
      batchOfferCalls > beforeBatchCalls,
      true,
      'executeSearchVerifiedCatalog must use getMasterProductOffersBatch when configured'
    );

    // 6. [P1-1] Mixed spec + promo brackets, nested brackets, SIM-plan continuations,
    //    accessory-first promo brackets, and mid-title unbracketed SIM-gift clauses.
    const mixedPromoPad = makeMasterProduct({
      id: 'm-ipad-mixed-promo',
      slug: 'apple-ipad-a16-128gb',
      name: 'Apple iPad A16 11 inch 128GB',
      brand: 'Apple',
      category_id: 'cat-tablets',
      storage_gb: 128,
      min_price: 8_490_000,
      max_price: 11_990_000,
      metadata: { category_slug: 'tablets' },
    } as never);
    const mixedPromoPadOffers: MerchantOffer[] = [
      mkTrustedOffer({
        id: 'off-pad-5g-gift-case',
        masterId: mixedPromoPad.id,
        title: 'Apple iPad A16 128GB (5G - Tặng bao da)',
        priceCurrent: 11_490_000,
      }),
      mkTrustedOffer({
        id: 'off-pad-nested-5g-gift',
        masterId: mixedPromoPad.id,
        title: '(Apple iPad A16 5G 128GB [Tặng bao da])',
        priceCurrent: 11_690_000,
      }),
      mkTrustedOffer({
        id: 'off-pad-wifi-mid-sim-gift',
        masterId: mixedPromoPad.id,
        title: 'Tặng SIM 5G Viettel 12 tháng khi mua Apple iPad A16 WiFi 128GB',
        priceCurrent: 8_790_000,
      }),
      mkTrustedOffer({
        id: 'off-pad-wifi-bracket-sim-cont',
        masterId: mixedPromoPad.id,
        title:
          'Apple iPad A16 (Tặng SIM 5G - Bản WiFi 128GB) [Tặng SIM - Data 5G không giới hạn]',
        priceCurrent: 8_890_000,
      }),
      mkTrustedOffer({
        id: 'off-pad-wifi-trailing-sim-and-case',
        masterId: mixedPromoPad.id,
        title: 'Apple iPad A16 WiFi 128GB Tặng SIM 5G + Bao da',
        priceCurrent: 8_990_000,
      }),
      mkTrustedOffer({
        id: 'off-pad-accessory-promo-bracket',
        masterId: mixedPromoPad.id,
        title: '[Bao da - Khuyến mãi] Apple iPad A16 WiFi 5G 128GB',
        priceCurrent: 390_000,
      }),
    ];

    const rankedPad5g = filterAndRankMcpSearchCandidates({
      query: 'iPad A16 5G 128GB',
      category: 'tablets',
      candidates: [mixedPromoPad],
      offersList: [mixedPromoPadOffers],
    });
    assert.equal(rankedPad5g.length, 1);
    assert.equal(rankedPad5g[0]!.specScopePin, '5g');
    assert.deepEqual(
      rankedPad5g[0]!.offers.map((o) => o.id),
      ['off-pad-5g-gift-case', 'off-pad-nested-5g-gift']
    );

    const rankedPadWifi = filterAndRankMcpSearchCandidates({
      query: 'iPad A16 WiFi 128GB',
      category: 'tablets',
      candidates: [mixedPromoPad],
      offersList: [mixedPromoPadOffers],
    });
    assert.equal(rankedPadWifi.length, 1);
    assert.equal(rankedPadWifi[0]!.specScopePin, 'wifi');
    assert.deepEqual(
      rankedPadWifi[0]!.offers.map((o) => o.id),
      [
        'off-pad-wifi-mid-sim-gift',
        'off-pad-wifi-bracket-sim-cont',
        'off-pad-wifi-trailing-sim-and-case',
      ]
    );

    const midSimPhone = makeMasterProduct({
      id: 'm-redmi-note-14-midsim',
      slug: 'xiaomi-redmi-note-14',
      name: 'Xiaomi Redmi Note 14',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      min_price: 4_490_000,
      max_price: 5_490_000,
      metadata: { category_slug: 'smartphones' },
    } as never);
    const midSimPhoneOffers: MerchantOffer[] = [
      mkTrustedOffer({
        id: 'off-rn14-bracket-8-128',
        masterId: midSimPhone.id,
        title: 'Xiaomi Redmi Note 14 (8GB/128GB - Tặng ốp lưng)',
        priceCurrent: 4_790_000,
      }),
      mkTrustedOffer({
        id: 'off-rn14-esim-daily-quota-8-128',
        masterId: midSimPhone.id,
        title:
          'Xiaomi Redmi Note 14 Tặng ngay 01 eSIM 5G 6GB/ngày Bản 8GB/128GB',
        priceCurrent: 4_890_000,
      }),
      mkTrustedOffer({
        id: 'off-rn14-mid-sim-8-256',
        masterId: midSimPhone.id,
        title: 'Xiaomi Redmi Note 14 Tặng SIM 4G - Bản 8GB/256GB',
        priceCurrent: 5_390_000,
      }),
      mkTrustedOffer({
        id: 'off-rn14-acc-case',
        masterId: midSimPhone.id,
        title:
          '[Ốp lưng - Khuyến mãi] Xiaomi Redmi Note 14 8GB/128GB 8GB/256GB',
        priceCurrent: 150_000,
      }),
    ];

    const rankedRn14_128 = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Note 14 8GB 128GB',
      category: 'smartphones',
      candidates: [midSimPhone],
      offersList: [midSimPhoneOffers],
    });
    assert.equal(rankedRn14_128.length, 1);
    assert.deepEqual(
      rankedRn14_128[0]!.offers.map((o) => o.id),
      ['off-rn14-bracket-8-128', 'off-rn14-esim-daily-quota-8-128']
    );

    const rankedRn14_256 = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Note 14 8GB 256GB',
      category: 'smartphones',
      candidates: [midSimPhone],
      offersList: [midSimPhoneOffers],
    });
    assert.equal(rankedRn14_256.length, 1);
    assert.deepEqual(
      rankedRn14_256[0]!.offers.map((o) => o.id),
      ['off-rn14-mid-sim-8-256']
    );

    // 7. [P1-2] + #4211 Insights + [P2] End-to-end verification:
    //    - Shared-slug Item `pixel-9a` (default variant `pixel-9a` 128GB @ 11.49M + sibling `pixel-9a-256gb` @ 13.99M)
    //      resolves `pixel-9a@rom-256gb` -> `pixel-9a-256gb` across offers, compare, effective price,
    //      combo cart (with production `@`-rejecting `resolveWatchlistSlug`), price history, and review highlights.
    //    - Watch Item `samsung-galaxy-watch8` (`@44mm` -> `samsung-galaxy-watch8-44mm`) works in `optimize_combo_cart`
    //      when `resolveWatchlistSlug` rejects `@`.
    //    - `get_price_history_summary` and `get_item_review_highlights` (`mcp-insights.ts`) honor `@ram-12gb`
    //      offer/history scoping and reject bogus `@ram-16gb`.
    //    - Neutral implicit-5G smartphone `apple-iphone-16-128gb@5g` succeeds end-to-end while explicit 4G
    //      smartphone `xiaomi-redmi-note-14-4g-128gb@5g` is rejected.
    const pixel128 = makeMasterProduct({
      id: 'm-pixel-9a-128',
      slug: 'pixel-9a',
      name: 'Google Pixel 9a 128GB',
      brand: 'Google',
      category_id: 'cat-smartphones',
      storage_gb: 128,
      min_price: 11_490_000,
      max_price: 11_490_000,
      metadata: { category_slug: 'smartphones' },
    } as never);
    const pixel256 = makeMasterProduct({
      id: 'm-pixel-9a-256',
      slug: 'pixel-9a-256gb',
      name: 'Google Pixel 9a 256GB',
      brand: 'Google',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      min_price: 13_990_000,
      max_price: 13_990_000,
      metadata: { category_slug: 'smartphones' },
    } as never);
    const note15MixedRam = makeMasterProduct({
      id: 'm-note15-pro-5g-mixed-ram',
      slug: 'xiaomi-redmi-note-15-pro-5g-256gb',
      name: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 256,
      min_price: 7_990_000,
      max_price: 9_290_000,
      metadata: { category_slug: 'smartphones' },
    } as never);
    const note14Explicit4g = makeMasterProduct({
      id: 'm-note14-4g-128',
      slug: 'xiaomi-redmi-note-14-4g-128gb',
      name: 'Xiaomi Redmi Note 14 4G 128GB',
      brand: 'Xiaomi',
      category_id: 'cat-smartphones',
      storage_gb: 128,
      min_price: 4_490_000,
      max_price: 4_490_000,
      metadata: { category_slug: 'smartphones' },
    } as never);
    const watch8_40 = makeMasterProduct({
      id: 'm-watch8-40',
      slug: 'samsung-galaxy-watch8-40mm',
      name: 'Samsung Galaxy Watch8 40mm',
      brand: 'Samsung',
      category_id: 'cat-smartwatches',
      min_price: 7_490_000,
      max_price: 7_490_000,
      metadata: { category_slug: 'smartwatches' },
    } as never);
    const watch8_44 = makeMasterProduct({
      id: 'm-watch8-44',
      slug: 'samsung-galaxy-watch8-44mm',
      name: 'Samsung Galaxy Watch8 44mm',
      brand: 'Samsung',
      category_id: 'cat-smartwatches',
      min_price: 8_490_000,
      max_price: 8_490_000,
      metadata: { category_slug: 'smartwatches' },
    } as never);

    for (const extra of [
      pixel128,
      pixel256,
      note15MixedRam,
      note14Explicit4g,
      watch8_40,
      watch8_44,
    ]) {
      catalog.push(extra);
      bySlug.set(extra.slug.toLowerCase(), extra);
    }

    offersMap.set(pixel128.id, [
      mkTrustedOffer({
        id: 'off-pixel-9a-128',
        masterId: pixel128.id,
        title: 'Google Pixel 9a 8GB 128GB',
        priceCurrent: 11_490_000,
      }),
    ]);
    offersMap.set(pixel256.id, [
      mkTrustedOffer({
        id: 'off-pixel-9a-256',
        masterId: pixel256.id,
        title: 'Google Pixel 9a 8GB 256GB',
        priceCurrent: 13_990_000,
      }),
    ]);
    offersMap.set(note15MixedRam.id, [
      mkTrustedOffer({
        id: 'off-note15-8-256',
        masterId: note15MixedRam.id,
        title: 'Xiaomi Redmi Note 15 Pro 5G 8GB 256GB',
        priceCurrent: 7_990_000,
      }),
      mkTrustedOffer({
        id: 'off-note15-12-256',
        masterId: note15MixedRam.id,
        title: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
        priceCurrent: 9_290_000,
      }),
    ]);
    offersMap.set(note14Explicit4g.id, [
      mkTrustedOffer({
        id: 'off-note14-4g-only',
        masterId: note14Explicit4g.id,
        title: 'Xiaomi Redmi Note 14 4G 8GB 128GB',
        priceCurrent: 4_490_000,
      }),
    ]);
    offersMap.set(watch8_40.id, [
      mkTrustedOffer({
        id: 'off-watch8-40',
        masterId: watch8_40.id,
        title: 'Samsung Galaxy Watch8 Bluetooth 40mm',
        priceCurrent: 7_490_000,
      }),
    ]);
    offersMap.set(watch8_44.id, [
      mkTrustedOffer({
        id: 'off-watch8-44',
        masterId: watch8_44.id,
        title: 'Samsung Galaxy Watch8 Bluetooth 44mm',
        priceCurrent: 8_490_000,
      }),
    ]);

    const resolveExtendedItem = (rawToken: string) => {
      const atIdx = rawToken.indexOf('@');
      const base = (atIdx === -1 ? rawToken : rawToken.slice(0, atIdx))
        .trim()
        .toLowerCase();
      const key =
        atIdx === -1
          ? null
          : rawToken
              .slice(atIdx + 1)
              .trim()
              .toLowerCase();
      if (base === 'pixel-9a' || base === 'pixel-9a-256gb') {
        const picked =
          base === 'pixel-9a-256gb' || key === '256gb' ? pixel256 : pixel128;
        return {
          itemId: 'item-pixel-9a',
          itemSlug: 'pixel-9a',
          variantSlug: picked.slug,
          variantId: picked.id,
          variantKey: picked === pixel256 ? '256gb' : '128gb',
          categoryId: 'cat-smartphones',
        };
      }
      if (
        base === 'samsung-galaxy-watch8' ||
        base === watch8_40.slug ||
        base === watch8_44.slug
      ) {
        const picked =
          base === watch8_44.slug || key === '44mm' ? watch8_44 : watch8_40;
        return {
          itemId: 'item-watch8',
          itemSlug: 'samsung-galaxy-watch8',
          variantSlug: picked.slug,
          variantId: picked.id,
          variantKey: picked === watch8_44 ? '44mm' : '40mm',
          categoryId: 'cat-smartwatches',
        };
      }
      return resolveTabItem(rawToken);
    };

    const extendedReaders = {
      ...itemFallbackReaders,
      resolveCompareTokenTarget: async (rawToken: string) => {
        const res = resolveExtendedItem(rawToken);
        return res
          ? { variantSlug: res.variantSlug, itemId: res.itemId }
          : { variantSlug: null, itemId: null };
      },
      resolveWatchlistSlug: async (rawToken: string) => {
        if (rawToken.includes('@')) return null;
        const res = resolveExtendedItem(rawToken);
        if (!res) return null;
        const master = bySlug.get(res.variantSlug);
        return {
          itemId: res.itemId,
          itemSlug: res.itemSlug,
          itemName: master?.name ?? res.variantSlug,
          itemBrand: master?.brand ?? 'Test',
          itemCategoryId: res.categoryId,
          variantId: res.variantId,
          variantSlug: res.variantSlug,
          variantKey: res.variantKey,
          variantName: master?.name ?? res.variantSlug,
          sizeRequired: true,
        } as never;
      },
      getCachedCategorySlugById: async () =>
        new Map([
          ['cat-tablets', 'tablets'],
          ['cat-laptops', 'laptops'],
          ['cat-smartphones', 'smartphones'],
          ['cat-earbuds', 'earbuds'],
          ['cat-smartwatches', 'smartwatches'],
        ]),
      getCachedMasterProductPriceHistory: async (masterId: string) => {
        if (masterId === note15MixedRam.id) {
          const snapMs = Date.parse(snapshotIso);
          const d5 = new Date(snapMs - 5 * 86_400_000).toISOString();
          const d2 = new Date(snapMs - 2 * 86_400_000).toISOString();
          return {
            points: [
              {
                price: 7_790_000,
                recorded_at: d5,
                platform: 'shopee',
                offer_id: 'off-note15-8-256',
              },
              {
                price: 9_190_000,
                recorded_at: d5,
                platform: 'tgdd',
                offer_id: 'off-note15-12-256',
              },
              {
                price: 9_490_000,
                recorded_at: d2,
                platform: 'tgdd',
                offer_id: 'off-note15-12-256',
              },
            ],
            byOffer: {},
            lowestEverPrice: 9_190_000,
            lowestEverDate: d5,
            highestEverPrice: 9_490_000,
          };
        }
        return { points: [], byOffer: {} };
      },
      getCachedMasterProductReviewSummary: async () => ({
        total_analyzed: 12,
        authentic_pct: 91.7,
        suspicious_pct: 8.3,
        fake_pct: 0,
        ai_summary: 'Pin khoe, man hinh dep.',
      }),
    } as unknown as McpDataReaders;

    const callExtendedTool = async (
      name: string,
      args: Record<string, unknown>
    ) => {
      const res = await handleMcpHttpPost(
        makeMcpPostRequest({
          jsonrpc: '2.0',
          id: `ext-${name}`,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
        {
          readers: extendedReaders,
          rateLimiter: limiter,
          auditUrlRateLimiter: auditLimiter,
        }
      );
      const json = (await res.json()) as {
        result: { structuredContent: Record<string, unknown> };
      };
      return json.result.structuredContent;
    };

    // 7a. Shared-slug Item `pixel-9a@rom-256gb` resolves `pixel-9a-256gb` (13.99M, never 11.49M!)
    const pixelOffers = await callExtendedTool(
      'get_22_store_offers_and_price_truth',
      {
        slug: 'pixel-9a@rom-256gb',
        limit: 10,
      }
    );
    assert.equal(pixelOffers.ok, true);
    assert.equal(
      (pixelOffers.product as { slug: string }).slug,
      'pixel-9a-256gb@rom-256gb'
    );
    assert.equal(
      (pixelOffers.price_truth as { verified_min_price_vnd: number })
        .verified_min_price_vnd,
      13_990_000
    );

    const pixelCompare = await callExtendedTool('compare_devices_by_use_case', {
      slugs: [
        'pixel-9a@rom-256gb',
        'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb',
      ],
    });
    assert.equal(pixelCompare.ok, true);
    assert.deepEqual(
      (
        pixelCompare.devices as Array<{
          slug: string;
          verified_min_price_vnd: number;
        }>
      ).map((d) => ({ slug: d.slug, min: d.verified_min_price_vnd })),
      [
        { slug: 'pixel-9a-256gb@rom-256gb', min: 13_990_000 },
        {
          slug: 'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb',
          min: 9_290_000,
        },
      ]
    );

    // 7b. `optimize_combo_cart` resolves both `pixel-9a@rom-256gb` and `samsung-galaxy-watch8@44mm`
    //     even though `resolveWatchlistSlug` strictly returns `null` for any `@` token!
    const pinnedCombo = await callExtendedTool('optimize_combo_cart', {
      items: ['pixel-9a@rom-256gb', 'samsung-galaxy-watch8@44mm'],
    });
    assert.equal(pinnedCombo.ok, true);
    assert.equal(
      (pinnedCombo.single_store_best as { items_subtotal_vnd: number })
        .items_subtotal_vnd,
      13_990_000 + 8_490_000
    );

    // Contradictory explicit variant slug `apple-iphone-16-128gb@rom-256gb` is still rejected!
    const contradictoryStorage = await callExtendedTool(
      'get_22_store_offers_and_price_truth',
      {
        slug: 'apple-iphone-16-128gb@rom-256gb',
        limit: 10,
      }
    );
    assert.equal(contradictoryStorage.ok, false);

    // 7c. #4211 `get_price_history_summary` & `get_item_review_highlights` accept `@ram-12gb`,
    //     scope 30d price history strictly to 12GB offers (min 9.19M, current 9.29M, max 9.49M, never 7.79M/7.99M!),
    //     resolve shared-slug `pixel-9a@rom-256gb`, and reject bogus `@ram-16gb`.
    const note15Search = await callExtendedTool('search_verified_catalog', {
      query: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
      category: 'smartphones',
      limit: 5,
    });
    assert.equal(note15Search.ok, true);
    const note15HitSlug = (note15Search.items as Array<{ slug: string }>)[0]!
      .slug;
    assert.equal(note15HitSlug, 'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb');

    const note15History = await callExtendedTool('get_price_history_summary', {
      slug: note15HitSlug,
      days: 30,
    });
    assert.equal(note15History.ok, true);
    assert.equal(
      (note15History.product as { slug: string }).slug,
      'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb'
    );
    assert.equal(
      note15History.canonical_citation_url,
      'https://rate.vn/smartphones/xiaomi-redmi-note-15-pro-5g-256gb'
    );
    const note15PriceSummary = note15History.price_summary as {
      current_lowest_price_vnd: number;
      min_price_vnd: number;
      max_price_vnd: number;
      active_offer_count: number;
    };
    assert.equal(note15PriceSummary.current_lowest_price_vnd, 9_290_000);
    assert.equal(note15PriceSummary.min_price_vnd, 9_190_000);
    assert.equal(note15PriceSummary.max_price_vnd, 9_490_000);
    assert.equal(note15PriceSummary.active_offer_count, 1);

    const pixelHistory = await callExtendedTool('get_price_history_summary', {
      slug: 'pixel-9a@rom-256gb',
      days: 30,
    });
    assert.equal(pixelHistory.ok, true);
    assert.equal(
      (pixelHistory.price_summary as { current_lowest_price_vnd: number })
        .current_lowest_price_vnd,
      13_990_000
    );

    const note15Highlights = await callExtendedTool(
      'get_item_review_highlights',
      {
        slug: note15HitSlug,
        limit: 5,
      }
    );
    assert.equal(note15Highlights.ok, true);
    assert.equal(
      (note15Highlights.item as { slug: string }).slug,
      'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb'
    );

    const bogusRamHistory = await callExtendedTool(
      'get_price_history_summary',
      {
        slug: 'xiaomi-redmi-note-15-pro-5g-256gb@ram-16gb',
        days: 30,
      }
    );
    assert.equal(bogusRamHistory.ok, false);

    const bogusRamHighlights = await callExtendedTool(
      'get_item_review_highlights',
      {
        slug: 'xiaomi-redmi-note-15-pro-5g-256gb@ram-16gb',
        limit: 5,
      }
    );
    assert.equal(bogusRamHighlights.ok, false);

    // 7d. [P2] Neutral implicit-5G smartphone `@5g` pin succeeds end-to-end,
    //     while explicit 4G smartphone `@5g` pin is rejected.
    const iphone5gPin = await callExtendedTool(
      'get_22_store_offers_and_price_truth',
      {
        slug: 'apple-iphone-16-128gb@5g',
        limit: 10,
      }
    );
    assert.equal(iphone5gPin.ok, true);
    assert.equal(
      (iphone5gPin.product as { slug: string }).slug,
      'apple-iphone-16-128gb@5g'
    );
    assert.equal(
      (iphone5gPin.price_truth as { verified_min_price_vnd: number })
        .verified_min_price_vnd,
      18_990_000
    );

    const note14_4gWith5gPin = await callExtendedTool(
      'get_22_store_offers_and_price_truth',
      {
        slug: 'xiaomi-redmi-note-14-4g-128gb@5g',
        limit: 10,
      }
    );
    assert.equal(note14_4gWith5gPin.ok, false);
  });

  test('resolves flexibleCapacityGb against product/offer evidence, distinguishes Wi-Fi 6/6E/7 from Wi-Fi-only SKUs, and excludes zero/invalid-priced offers from variant evidence', async () => {
    const observedIso = '2026-12-17T09:30:00.000Z';

    // 1. Flexible capacity (`MacBook Pro M4 Max 64GB` -> `flexibleCapacityGb: 64`):
    //    - Multi-RAM parent (`48GB` @ 84.99M + `64GB` @ 94.99M) scopes strictly to 64GB,
    //      emits `@ram-64gb`, and defers `minPriceVnd` in SQL until after 64GB scoping.
    //    - Single unlabeled `64GB` offer title (`"MacBook Pro 16 M4 Max 64GB"`) also
    //      scopes cleanly and round-trips through `@ram-64gb`.
    //    - 48GB-only parent and unlabeled parent without 64GB evidence are rejected.
    const mbpMultiRamParent = makeMasterProduct({
      id: 'lp-mbp-m4-max-multi',
      slug: 'apple-macbook-pro-16-m4-max-1tb',
      name: 'Apple MacBook Pro 16 M4 Max 1TB',
      brand: 'Apple',
      model: 'MacBook Pro 16 M4 Max',
      category_id: 'laptops',
      storage_gb: 1024,
      min_price: 84_990_000,
      max_price: 94_990_000,
    });
    const mbp48OnlyParent = makeMasterProduct({
      id: 'lp-mbp-m4-max-48only',
      slug: 'apple-macbook-pro-16-m4-max-48-parent',
      name: 'Apple MacBook Pro 16 M4 Max 1TB',
      brand: 'Apple',
      model: 'MacBook Pro 16 M4 Max',
      category_id: 'laptops',
      storage_gb: 1024,
      min_price: 84_990_000,
      max_price: 85_990_000,
    });
    const mbpUnlabeledParent = makeMasterProduct({
      id: 'lp-mbp-m4-max-unlabeled',
      slug: 'apple-macbook-pro-16-m4-max-unlabeled',
      name: 'Apple MacBook Pro 16 M4 Max 1TB',
      brand: 'Apple',
      model: 'MacBook Pro 16 M4 Max',
      category_id: 'laptops',
      storage_gb: 1024,
      min_price: 82_990_000,
      max_price: 82_990_000,
    });

    const mbpMultiOffers = [
      makeActiveOffer({
        id: 'off-mbp-48',
        masterId: mbpMultiRamParent.id,
        title: 'Apple MacBook Pro 16 M4 Max 48GB 1TB Chính hãng',
        priceCurrent: 84_990_000,
        observedIso,
      }),
      makeActiveOffer({
        id: 'off-mbp-64',
        masterId: mbpMultiRamParent.id,
        title: 'Apple MacBook Pro 16 M4 Max 64GB Chính hãng',
        priceCurrent: 94_990_000,
        merchantId: 'fptshop.com.vn',
        observedIso,
      }),
    ];
    const mbp48Offers = [
      makeActiveOffer({
        id: 'off-mbp-48-only',
        masterId: mbp48OnlyParent.id,
        title: 'Apple MacBook Pro 16 M4 Max 48GB 1TB Chính hãng',
        priceCurrent: 84_990_000,
        observedIso,
      }),
    ];
    const mbpUnlabeledOffers = [
      makeActiveOffer({
        id: 'off-mbp-unlabeled',
        masterId: mbpUnlabeledParent.id,
        title: 'Apple MacBook Pro 16 M4 Max 1TB Chính hãng',
        priceCurrent: 82_990_000,
        observedIso,
      }),
    ];

    const rankedMbp64 = filterAndRankMcpSearchCandidates({
      query: 'MacBook Pro M4 Max 64GB',
      category: 'laptops',
      candidates: [mbp48OnlyParent, mbpUnlabeledParent, mbpMultiRamParent],
      offersList: [mbp48Offers, mbpUnlabeledOffers, mbpMultiOffers],
    });
    assert.equal(rankedMbp64.length, 1);
    assert.equal(rankedMbp64[0]!.product.slug, mbpMultiRamParent.slug);
    assert.equal(rankedMbp64[0]!.specScopePin, 'ram-64gb');
    assert.deepEqual(
      rankedMbp64[0]!.offers.map((o) => o.id),
      ['off-mbp-64']
    );

    const parsedRam64Pin = parseMcpSpecScopePin(
      'apple-macbook-pro-16-m4-max-1tb@ram-64gb'
    );
    assert.ok(parsedRam64Pin);
    const scopedRam64 = scopeOffersByMcpSpecPin({
      product: mbpMultiRamParent,
      offers: mbpMultiOffers,
      pin: parsedRam64Pin,
    });
    assert.equal(scopedRam64.matches, true);
    assert.deepEqual(
      scopedRam64.scopedOffers.map((o) => o.id),
      ['off-mbp-64']
    );

    // 2. Wi-Fi 6 / Wi-Fi 6E / Wi-Fi 7 vs plain Wi-Fi:
    //    - Master labeled `iPad A16 Wi-Fi 6 128GB` is NOT classified as `wifi_only`,
    //      so a `5G` search inspects its offers, keeps the 5G offer, and emits `@5g`.
    //    - Plain `iPad A16 Wi-Fi 128GB` remains `wifi_only` and is rejected on `5G`.
    const ipadWifi6NeutralMaster = makeMasterProduct({
      id: 'tb-ipad-a16-wifi6-parent',
      slug: 'apple-ipad-a16-wi-fi-6-128gb',
      name: 'Apple iPad A16 Wi-Fi 6 128GB',
      brand: 'Apple',
      model: 'iPad A16',
      category_id: 'tablets',
      storage_gb: 128,
      min_price: 9_490_000,
      max_price: 13_490_000,
    });
    const ipadWifiOnlyMaster = makeMasterProduct({
      id: 'tb-ipad-a16-wifionly',
      slug: 'apple-ipad-a16-wi-fi-128gb',
      name: 'Apple iPad A16 Wi-Fi 128GB',
      brand: 'Apple',
      model: 'iPad A16',
      category_id: 'tablets',
      storage_gb: 128,
      min_price: 9_490_000,
      max_price: 9_990_000,
    });
    const ipadWifi6Offers = [
      makeActiveOffer({
        id: 'off-ipad-wifi',
        masterId: ipadWifi6NeutralMaster.id,
        title: 'Apple iPad A16 Wi-Fi 128GB Chính hãng',
        priceCurrent: 9_490_000,
        observedIso,
      }),
      makeActiveOffer({
        id: 'off-ipad-5g',
        masterId: ipadWifi6NeutralMaster.id,
        title: 'Apple iPad A16 5G 128GB Chính hãng',
        priceCurrent: 13_490_000,
        merchantId: 'fptshop.com.vn',
        observedIso,
      }),
    ];

    assert.equal(
      hasDefinitiveProductLevelConflict(
        parseMcpSearchSpecQualifiers('iPad A16 5G 128GB', 'tablets'),
        ipadWifi6NeutralMaster
      ),
      false
    );
    assert.equal(
      hasDefinitiveProductLevelConflict(
        parseMcpSearchSpecQualifiers('iPad A16 5G 128GB', 'tablets'),
        ipadWifiOnlyMaster
      ),
      true
    );

    const rankedIpad5g = filterAndRankMcpSearchCandidates({
      query: 'iPad A16 5G 128GB',
      category: 'tablets',
      candidates: [ipadWifiOnlyMaster, ipadWifi6NeutralMaster],
      offersList: [ipadWifi6Offers, ipadWifi6Offers],
    });
    assert.equal(rankedIpad5g.length, 1);
    assert.equal(rankedIpad5g[0]!.product.slug, ipadWifi6NeutralMaster.slug);
    assert.equal(rankedIpad5g[0]!.specScopePin, '5g');
    assert.deepEqual(
      rankedIpad5g[0]!.offers.map((o) => o.id),
      ['off-ipad-5g']
    );

    const pin5g = parseMcpSpecScopePin('apple-ipad-a16-wi-fi-6@5g');
    const pinWifi = parseMcpSpecScopePin('apple-ipad-a16-wi-fi-6@wifi');
    const pinRom256And5g = parseMcpSpecScopePin(
      'apple-ipad-a16-wi-fi-6@rom-256gb-5g'
    );
    assert.ok(pin5g && pinWifi && pinRom256And5g);
    assert.equal(
      slugHasExplicitConflictWithSpecPin('apple-ipad-a16-wi-fi-6-128gb', pin5g),
      false
    );
    assert.equal(
      slugHasExplicitConflictWithSpecPin('apple-ipad-a16-wifi-6e-128gb', pin5g),
      false
    );
    assert.equal(
      slugHasExplicitConflictWithSpecPin('apple-ipad-a16-wifi-7-128gb', pin5g),
      false
    );
    assert.equal(
      slugHasExplicitConflictWithSpecPin('apple-ipad-a16-wi-fi-128gb', pin5g),
      true
    );
    assert.equal(
      slugSatisfiesMcpSpecPin('apple-ipad-a16-wi-fi-128gb', pinWifi),
      true
    );
    assert.equal(
      slugSatisfiesMcpSpecPin('apple-ipad-a16-wi-fi-6-128gb', pinWifi),
      false
    );
    assert.equal(
      slugMatchesStorageFallbackForSpecPin(
        'apple-ipad-a16-wi-fi-6-256gb',
        '256gb',
        pinRom256And5g
      ),
      true
    );
    assert.equal(
      slugMatchesStorageFallbackForSpecPin(
        'apple-ipad-a16-wi-fi-256gb',
        '256gb',
        pinRom256And5g
      ),
      false
    );

    // 3. Zero-priced / invalid-priced offers cannot confirm a variant:
    const note15Parent = makeMasterProduct({
      id: 'sp-note15-zero-price-test',
      slug: 'xiaomi-redmi-note-15-pro-5g-256gb',
      name: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
      brand: 'Xiaomi',
      model: 'Redmi Note 15 Pro 5G',
      category_id: 'smartphones',
      storage_gb: 256,
      min_price: 8_490_000,
      max_price: 8_490_000,
    });
    const note15OffersWithZero12Gb: MerchantOffer[] = [
      makeActiveOffer({
        id: 'off-note15-8gb-priced',
        masterId: note15Parent.id,
        title: 'Xiaomi Redmi Note 15 Pro 5G 8GB 256GB',
        priceCurrent: 8_490_000,
        observedIso,
      }),
      makeActiveOffer({
        id: 'off-note15-12gb-zero',
        masterId: note15Parent.id,
        title: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
        priceCurrent: 0,
        merchantId: 'fptshop.com.vn',
        observedIso,
      }),
      {
        ...makeActiveOffer({
          id: 'off-note15-12gb-invalid',
          masterId: note15Parent.id,
          title: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
          priceCurrent: 9_290_000,
          merchantId: 'hoanghamobile.com',
          observedIso,
        }),
        price_current: Number.NaN,
      } as unknown as MerchantOffer,
    ];

    const rankedZero12Gb = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
      category: 'smartphones',
      candidates: [note15Parent],
      offersList: [note15OffersWithZero12Gb],
    });
    assert.equal(rankedZero12Gb.length, 0);

    const pin12Gb = parseMcpSpecScopePin(
      'xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb'
    );
    assert.ok(pin12Gb);
    const scopedZero12Gb = scopeOffersByMcpSpecPin({
      product: note15Parent,
      offers: note15OffersWithZero12Gb,
      pin: pin12Gb,
    });
    assert.equal(scopedZero12Gb.matches, false);

    // 4. End-to-end MCP `search_verified_catalog` verifies `deferSqlMinPrice`
    //    for `flexibleCapacityGb` (`minPriceVnd: 90_000_000` does NOT drop the
    //    `min_price: 84_990_000` multi-RAM parent before scoping to 94_990_000).
    let capturedSqlMinPrice: number | undefined;
    const flexReaders: Partial<McpDataReaders> = {
      getCachedMasterProducts: async (params) => {
        capturedSqlMinPrice = params?.minPrice;
        if (
          typeof params?.minPrice === 'number' &&
          typeof mbpMultiRamParent.min_price === 'number' &&
          mbpMultiRamParent.min_price < params.minPrice
        ) {
          return [];
        }
        return [mbpMultiRamParent];
      },
      getCachedMasterProductOffers: async () => mbpMultiOffers,
    };
    const flexLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 120,
      windowMs: 60_000,
    });
    const flexAuditLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 120,
      windowMs: 60_000,
    });

    const mcpRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'flex-64gb-minprice',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            query: 'MacBook Pro M4 Max 64GB',
            category: 'laptops',
            minPriceVnd: 90_000_000,
            limit: 5,
          },
        },
      }),
      {
        readers: flexReaders as McpDataReaders,
        rateLimiter: flexLimiter,
        auditUrlRateLimiter: flexAuditLimiter,
      }
    );
    const mcpJson = (await mcpRes.json()) as {
      result?: { structuredContent?: Record<string, unknown> };
    };
    const payload = mcpJson.result?.structuredContent ?? {};
    assert.equal(capturedSqlMinPrice, undefined);
    assert.equal(payload.ok, true);
    const items = payload.items as Array<{
      slug: string;
      verified_min_price_vnd: number;
    }>;
    assert.equal(items.length, 1);
    assert.equal(items[0]!.slug, 'apple-macbook-pro-16-m4-max-1tb@ram-64gb');
    assert.equal(items[0]!.verified_min_price_vnd, 94_990_000);
  });

  test('normalizes RAM/storage shorthand pairs before cellular/Wi-Fi-6 detection and preserves incomplete series prefix recall (DOS/Rate#4220)', () => {
    const observedIso = new Date().toISOString();

    // 1. RAM/storage shorthand pairs normalized BEFORE cellular & Wi-Fi 6 detection:
    const padWifi4g128 = parseMcpSearchSpecQualifiers(
      'Redmi Pad 2 WiFi 4G/128GB',
      'tablets'
    );
    assert.equal(padWifi4g128.ramGb, 4);
    assert.equal(padWifi4g128.storageGb, 128);
    assert.equal(padWifi4g128.connectivity, 'wifi_only');

    const padParen4g128g = parseMcpSearchSpecQualifiers(
      'Redmi Pad 2 (4G/128G)',
      'tablets'
    );
    assert.equal(padParen4g128g.ramGb, 4);
    assert.equal(padParen4g128g.storageGb, 128);
    assert.equal(padParen4g128g.connectivity, 'neutral');

    const padCellular4gAndRam = parseMcpSearchSpecQualifiers(
      'Xiaomi Redmi Pad 2 4G 4G/128GB',
      'tablets'
    );
    assert.equal(padCellular4gAndRam.ramGb, 4);
    assert.equal(padCellular4gAndRam.storageGb, 128);
    assert.equal(padCellular4gAndRam.connectivity, '4g_only');

    const padWifi6Plus128 = parseMcpSearchSpecQualifiers(
      'Xiaomi Redmi Pad 2 WiFi 6+128GB',
      'tablets'
    );
    assert.equal(padWifi6Plus128.ramGb, 6);
    assert.equal(padWifi6Plus128.storageGb, 128);
    assert.equal(padWifi6Plus128.connectivity, 'wifi_only');

    const padWifiSpaced6Plus128 = parseMcpSearchSpecQualifiers(
      'Redmi Pad 2 Wi-Fi 6 + 128GB',
      'tablets'
    );
    assert.equal(padWifiSpaced6Plus128.ramGb, 6);
    assert.equal(padWifiSpaced6Plus128.storageGb, 128);
    assert.equal(padWifiSpaced6Plus128.connectivity, 'wifi_only');

    const padWifiRam4g = parseMcpSearchSpecQualifiers(
      'Redmi Pad 2 WiFi RAM 4G 128GB',
      'tablets'
    );
    assert.equal(padWifiRam4g.ramGb, 4);
    assert.equal(padWifiRam4g.storageGb, 128);
    assert.equal(padWifiRam4g.connectivity, 'wifi_only');

    // True cellular 4G followed by "RAM 8GB" or hyphenated slug must stay `4g_only`.
    const note4gRam8 = parseMcpSearchSpecQualifiers(
      'Redmi Note 15 Pro 4G RAM 8GB 256GB',
      'smartphones'
    );
    assert.equal(note4gRam8.connectivity, '4g_only');
    assert.equal(note4gRam8.ramGb, 8);
    assert.equal(note4gRam8.storageGb, 256);

    const hyphenSlug4g = parseMcpSearchSpecQualifiers(
      'xiaomi-redmi-note-15-pro-4g-128gb',
      'smartphones'
    );
    assert.equal(hyphenSlug4g.connectivity, '4g_only');
    assert.equal(hyphenSlug4g.ramGb, null);
    assert.equal(hyphenSlug4g.storageGb, 128);

    // Offer scoping & candidate ranking agree with Wave 8 normalizer on Redmi Pad 2 variants.
    const redmiPad2WifiMaster = makeMasterProduct({
      id: 'tab-redmi-pad-2-wifi',
      slug: 'xiaomi-redmi-pad-2-wifi-128gb',
      name: 'Xiaomi Redmi Pad 2 WiFi 128GB',
      brand: 'Xiaomi',
      model: 'Redmi Pad 2 WiFi',
      category_id: 'tablets',
      storage_gb: 128,
      min_price: 4_390_000,
      max_price: 5_290_000,
    });
    const redmiPad2WifiOffers: MerchantOffer[] = [
      makeActiveOffer({
        id: 'off-pad2-wifi-4g-128',
        masterId: redmiPad2WifiMaster.id,
        title: 'Xiaomi Redmi Pad 2 WiFi 4G/128GB Chính hãng',
        priceCurrent: 4_390_000,
        observedIso,
      }),
      makeActiveOffer({
        id: 'off-pad2-wifi-6-128',
        masterId: redmiPad2WifiMaster.id,
        title: 'Xiaomi Redmi Pad 2 Wi-Fi 6+128GB Chính hãng',
        priceCurrent: 5_290_000,
        merchantId: 'fptshop.com.vn',
        observedIso,
      }),
    ];

    const rankedPad2Wifi4 = filterAndRankMcpSearchCandidates({
      query: 'Redmi Pad 2 WiFi 4G/128GB',
      category: 'tablets',
      candidates: [redmiPad2WifiMaster],
      offersList: [redmiPad2WifiOffers],
    });
    assert.equal(rankedPad2Wifi4.length, 1);
    assert.deepEqual(
      rankedPad2Wifi4[0]!.offers.map((o) => o.id),
      ['off-pad2-wifi-4g-128']
    );

    const rankedPad2Wifi6 = filterAndRankMcpSearchCandidates({
      query: 'Redmi Pad 2 WiFi 6+128GB',
      category: 'tablets',
      candidates: [redmiPad2WifiMaster],
      offersList: [redmiPad2WifiOffers],
    });
    assert.equal(rankedPad2Wifi6.length, 1);
    assert.deepEqual(
      rankedPad2Wifi6[0]!.offers.map((o) => o.id),
      ['off-pad2-wifi-6-128']
    );

    // 2. Incomplete series/model prefix queries ("Samsung Galaxy S", "Galaxy A", "Galaxy Tab S")
    //    match in BOTH filtering passes while fully specified models retain strict token equality.
    const galaxyS25 = makeMasterProduct({
      id: 'sp-galaxy-s25',
      slug: 'samsung-galaxy-s25-256gb',
      name: 'Samsung Galaxy S25 256GB',
      brand: 'Samsung',
      model: 'Galaxy S25',
      category_id: 'smartphones',
      storage_gb: 256,
      min_price: 21_990_000,
      max_price: 21_990_000,
    });
    const galaxyS25Ultra = makeMasterProduct({
      id: 'sp-galaxy-s25-ultra',
      slug: 'samsung-galaxy-s25-ultra-256gb',
      name: 'Samsung Galaxy S25 Ultra 256GB',
      brand: 'Samsung',
      model: 'Galaxy S25 Ultra',
      category_id: 'smartphones',
      storage_gb: 256,
      min_price: 31_990_000,
      max_price: 31_990_000,
    });
    const galaxyA56 = makeMasterProduct({
      id: 'sp-galaxy-a56',
      slug: 'samsung-galaxy-a56-5g-256gb',
      name: 'Samsung Galaxy A56 5G 256GB',
      brand: 'Samsung',
      model: 'Galaxy A56 5G',
      category_id: 'smartphones',
      storage_gb: 256,
      min_price: 9_990_000,
      max_price: 9_990_000,
    });
    const galaxyS250 = makeMasterProduct({
      id: 'sp-galaxy-s250',
      slug: 'samsung-galaxy-s250-256gb',
      name: 'Samsung Galaxy S250 256GB',
      brand: 'Samsung',
      model: 'Galaxy S250',
      category_id: 'smartphones',
      storage_gb: 256,
      min_price: 15_990_000,
      max_price: 15_990_000,
    });
    const phoneCandidates = [galaxyS25, galaxyS25Ultra, galaxyA56, galaxyS250];
    const phoneOffers = phoneCandidates.map((p) => [
      makeActiveOffer({
        id: `off-${p.id}`,
        masterId: p.id,
        title: p.name,
        priceCurrent: p.min_price ?? 10_000_000,
        observedIso,
      }),
    ]);

    const parsedGalaxyS = parseMcpSearchSpecQualifiers(
      'Samsung Galaxy S',
      'smartphones'
    );
    assert.equal(
      hasDefinitiveProductLevelConflict(parsedGalaxyS, galaxyS25),
      false
    );
    assert.equal(
      hasDefinitiveProductLevelConflict(parsedGalaxyS, galaxyS25Ultra),
      false
    );
    assert.equal(
      hasDefinitiveProductLevelConflict(parsedGalaxyS, galaxyA56),
      true,
      '"s" prefix must never false-match "samsung" on Galaxy A56'
    );

    const rankedGalaxyS = filterAndRankMcpSearchCandidates({
      query: 'Samsung Galaxy S',
      category: 'smartphones',
      candidates: phoneCandidates,
      offersList: phoneOffers,
    });
    const rankedGalaxySSlugs = rankedGalaxyS.map((r) => r.product.slug);
    assert.ok(rankedGalaxySSlugs.includes(galaxyS25.slug));
    assert.ok(rankedGalaxySSlugs.includes(galaxyS25Ultra.slug));
    assert.equal(rankedGalaxySSlugs.includes(galaxyA56.slug), false);

    const parsedGalaxyA = parseMcpSearchSpecQualifiers(
      'Galaxy A',
      'smartphones'
    );
    assert.equal(
      hasDefinitiveProductLevelConflict(parsedGalaxyA, galaxyA56),
      false
    );
    assert.equal(
      hasDefinitiveProductLevelConflict(parsedGalaxyA, galaxyS25),
      true
    );

    const rankedGalaxyA = filterAndRankMcpSearchCandidates({
      query: 'Galaxy A',
      category: 'smartphones',
      candidates: phoneCandidates,
      offersList: phoneOffers,
    });
    assert.deepEqual(
      rankedGalaxyA.map((r) => r.product.slug),
      [galaxyA56.slug]
    );

    // Fully specified model (`Samsung Galaxy S25`) keeps strict token equality & tier guarding.
    const rankedExactS25 = filterAndRankMcpSearchCandidates({
      query: 'Samsung Galaxy S25',
      category: 'smartphones',
      candidates: phoneCandidates,
      offersList: phoneOffers,
    });
    assert.deepEqual(
      rankedExactS25.map((r) => r.product.slug),
      [galaxyS25.slug]
    );

    // Numeric Plus model names followed by storage ("iPhone 16+ 256GB", "iPhone 8+ 64GB",
    // "Samsung Galaxy S 24+ 256GB") must NOT be misparsed as RAM+storage shorthand.
    const parsedIphone16Plus = parseMcpSearchSpecQualifiers(
      'iPhone 16+ 256GB',
      'smartphones'
    );
    assert.equal(parsedIphone16Plus.ramGb, null);
    assert.equal(parsedIphone16Plus.storageGb, 256);
    assert.equal(parsedIphone16Plus.tierCounts.get('plus'), 1);
    assert.ok(parsedIphone16Plus.coreTerms.includes('16'));

    const parsedIphone8Plus = parseMcpSearchSpecQualifiers(
      'iPhone 8+ 64GB',
      'smartphones'
    );
    assert.equal(parsedIphone8Plus.ramGb, null);
    assert.equal(parsedIphone8Plus.storageGb, 64);
    assert.equal(parsedIphone8Plus.tierCounts.get('plus'), 1);
    assert.ok(parsedIphone8Plus.coreTerms.includes('8'));

    const parsedIphone16PlusNoSpace = parseMcpSearchSpecQualifiers(
      'iPhone 16+256GB',
      'smartphones'
    );
    assert.equal(parsedIphone16PlusNoSpace.ramGb, null);
    assert.equal(parsedIphone16PlusNoSpace.storageGb, 256);
    assert.equal(parsedIphone16PlusNoSpace.tierCounts.get('plus'), 1);
    assert.ok(parsedIphone16PlusNoSpace.coreTerms.includes('16'));

    const parsedIphone8PlusNoSpace = parseMcpSearchSpecQualifiers(
      'iPhone 8+64GB',
      'smartphones'
    );
    assert.equal(parsedIphone8PlusNoSpace.ramGb, null);
    assert.equal(parsedIphone8PlusNoSpace.storageGb, 64);
    assert.equal(parsedIphone8PlusNoSpace.tierCounts.get('plus'), 1);
    assert.ok(parsedIphone8PlusNoSpace.coreTerms.includes('8'));

    const parsedIphoneX = parseMcpSearchSpecQualifiers(
      'iPhone X',
      'smartphones'
    );
    assert.equal(parsedIphoneX.hasSpecificModelIdentifier, true);

    const parsedGalaxyS24Plus = parseMcpSearchSpecQualifiers(
      'Samsung Galaxy S 24+ 256GB',
      'smartphones'
    );
    assert.equal(parsedGalaxyS24Plus.ramGb, null);
    assert.equal(parsedGalaxyS24Plus.storageGb, 256);
    assert.equal(parsedGalaxyS24Plus.tierCounts.get('plus'), 1);
    assert.ok(parsedGalaxyS24Plus.coreTerms.includes('s24'));

    // 32GB storage shorthand ("Redmi 9A 2G/32G", "3G/32GB") must preserve RAM constraints
    // across query parsing and offer scoping.
    const parsedRedmi2g32g = parseMcpSearchSpecQualifiers(
      'Redmi 9A 2G/32G',
      'smartphones'
    );
    assert.equal(parsedRedmi2g32g.ramGb, 2);
    assert.equal(parsedRedmi2g32g.storageGb, 32);

    const redmi9a = makeMasterProduct({
      id: 'sp-redmi-9a',
      slug: 'xiaomi-redmi-9a-32gb',
      name: 'Xiaomi Redmi 9A 32GB',
      brand: 'Xiaomi',
      model: 'Redmi 9A',
      category_id: 'smartphones',
      storage_gb: 32,
      min_price: 1_990_000,
      max_price: 2_390_000,
    });
    const rankedRedmi2g32g = filterAndRankMcpSearchCandidates({
      query: 'Redmi 9A 2G/32G',
      category: 'smartphones',
      candidates: [redmi9a],
      offersList: [
        [
          makeActiveOffer({
            id: 'off-redmi-2g-32g',
            masterId: redmi9a.id,
            title: 'Xiaomi Redmi 9A 2G/32G Chính hãng',
            priceCurrent: 1_990_000,
            observedIso,
          }),
          makeActiveOffer({
            id: 'off-redmi-3g-32g',
            masterId: redmi9a.id,
            title: 'Xiaomi Redmi 9A 3G/32GB Chính hãng',
            priceCurrent: 2_390_000,
            observedIso,
          }),
        ],
      ],
    });
    assert.equal(rankedRedmi2g32g.length, 1);
    assert.deepEqual(
      rankedRedmi2g32g[0]!.offers.map((o) => o.id),
      ['off-redmi-2g-32g']
    );
  });

  test('enforces smartwatch connectivity recall and GPS vs LTE isolation even when millimeter size matches (DOS/Rate#4226)', () => {
    const observedIso = new Date().toISOString();

    // 1. Soft spec recall queries emit mm + watch connectivity variants for smartwatches,
    //    while keeping non-connectivity watch queries untouched.
    const aw11EsimRecall = buildSoftSpecRecallQueries(
      'Apple Watch Series 11 42mm eSIM',
      { category: 'smartwatches' }
    ).map((q) => q.toLowerCase());
    assert.ok(
      aw11EsimRecall.includes('apple watch series 11 42mm lte'),
      `Expected 42mm lte recall in ${JSON.stringify(aw11EsimRecall)}`
    );
    assert.ok(
      aw11EsimRecall.includes('apple watch series 11 42mm'),
      `Expected 42mm recall in ${JSON.stringify(aw11EsimRecall)}`
    );

    const gw8GpsRecall = buildSoftSpecRecallQueries(
      'Samsung Galaxy Watch 8 44mm GPS',
      { category: 'smartwatches' }
    ).map((q) => q.toLowerCase());
    assert.ok(
      gw8GpsRecall.includes('samsung galaxy watch 8 44mm'),
      `Expected 44mm fallback recall in ${JSON.stringify(gw8GpsRecall)}`
    );

    const neutralWatchRecall = buildSoftSpecRecallQueries(
      'Apple Watch Series 11 42mm',
      { category: 'smartwatches' }
    ).map((q) => q.toLowerCase());
    assert.equal(
      neutralWatchRecall.some((q) => /\b(lte|gps)\b/.test(q)),
      false,
      'Non-connectivity watch query must not invent LTE/GPS recall tokens'
    );

    // 2. Millimeter pin helpers enforce connectivity symmetry with
    //    `scopeOffersByMillimeterPin`: explicit `@42mm-lte` rejects GPS,
    //    explicit `@42mm-gps` rejects LTE/4G/5G, and bare `@42mm` excludes
    //    strict watch cellular (`lte`/`esim`/`cellular`) while accepting
    //    standard/GPS variants and leaving non-strict `5g` tokens unaffected.
    const pin42Lte = parseMillimeterScopePin('apple-watch-series-11@42mm-lte')!;
    const pin42Gps = parseMillimeterScopePin('apple-watch-series-11@42mm-gps')!;
    const pin44Gps = parseMillimeterScopePin(
      'samsung-galaxy-watch-8@44mm-gps'
    )!;
    const pin42Plain = parseMillimeterScopePin('apple-watch-series-11@42mm')!;
    assert.ok(pin42Lte && pin42Gps && pin44Gps && pin42Plain);
    assert.equal(
      slugHasMillimeterPinConnectivityConflict(
        'apple-watch-series-11-42mm-gps',
        pin42Lte
      ),
      true
    );
    assert.equal(
      slugHasMillimeterPinConnectivityConflict(
        'apple-watch-series-11-42mm-lte',
        pin42Gps
      ),
      true
    );
    assert.equal(
      slugHasMillimeterPinConnectivityConflict(
        'samsung-galaxy-watch-8-44mm-lte',
        pin44Gps
      ),
      true
    );
    assert.equal(
      slugHasMillimeterPinConnectivityConflict(
        'apple-watch-series-11-42mm-lte',
        pin42Plain
      ),
      true
    );
    assert.equal(
      slugHasMillimeterPinConnectivityConflict(
        'apple-watch-series-11-42mm-cellular',
        pin42Plain
      ),
      true
    );
    assert.equal(
      slugHasMillimeterPinConnectivityConflict(
        'apple-watch-series-11-42mm-gps',
        pin42Plain
      ),
      false
    );
    assert.equal(
      slugHasMillimeterPinConnectivityConflict(
        'apple-watch-series-11-42mm-5g',
        pin42Plain
      ),
      false
    );
    assert.equal(
      slugHasMillimeterPinConnectivityConflict(
        'apple-watch-series-11-42mm-5g',
        pin42Gps
      ),
      true
    );
    assert.equal(
      slugSatisfiesMillimeterPin('apple-watch-series-11-42mm-gps', pin42Lte),
      false
    );
    assert.equal(
      slugSatisfiesMillimeterPin('apple-watch-series-11-42mm', pin42Lte),
      false
    );
    assert.equal(
      slugSatisfiesMillimeterPin('apple-watch-series-11-42mm-lte', pin42Lte),
      true
    );
    assert.equal(
      slugSatisfiesMillimeterPin('apple-watch-series-11-42mm-lte', pin42Gps),
      false
    );
    assert.equal(
      slugSatisfiesMillimeterPin('apple-watch-series-11-42mm-gps', pin42Gps),
      true
    );
    assert.equal(
      slugSatisfiesMillimeterPin('apple-watch-series-11-42mm', pin42Plain),
      true
    );
    assert.equal(
      slugSatisfiesMillimeterPin('apple-watch-series-11-42mm-gps', pin42Plain),
      true
    );
    assert.equal(
      slugSatisfiesMillimeterPin('apple-watch-series-11-42mm-lte', pin42Plain),
      false
    );
    assert.equal(
      slugSatisfiesMillimeterPin(
        'apple-watch-series-11-42mm-cellular',
        pin42Plain
      ),
      false
    );
    assert.equal(
      scopeOffersByMillimeterPin({
        product: {
          brand: 'Apple',
          name: 'Apple Watch Series 11 42mm LTE',
          slug: 'apple-watch-series-11-42mm-lte',
        },
        offers: [{ title: 'Apple Watch Series 11 42mm LTE' }],
        pin: pin42Plain,
      }).matches,
      false,
      'scopeOffersByMillimeterPin must agree with slug helpers on bare @42mm vs -42mm-lte'
    );
    assert.equal(
      scopeOffersByMillimeterPin({
        product: {
          brand: 'Apple',
          name: 'Apple Watch Series 11 42mm GPS',
          slug: 'apple-watch-series-11-42mm-gps',
        },
        offers: [{ title: 'Apple Watch Series 11 42mm GPS' }],
        pin: pin42Plain,
      }).matches,
      true,
      'scopeOffersByMillimeterPin must agree with slug helpers on bare @42mm vs -42mm-gps'
    );

    // 3. Spec pin parsing & conflict checks for esim / cellular / bluetooth / gps
    const esimPin = parseMcpSpecScopePin('apple-watch-series-11-42mm@esim');
    assert.equal(esimPin?.connectivity, 'cellular_lte');
    const cellularPin = parseMcpSpecScopePin(
      'apple-watch-series-11-42mm@cellular'
    );
    assert.equal(cellularPin?.connectivity, 'cellular_lte');
    const btPin = parseMcpSpecScopePin('galaxy-watch-8-44mm@bluetooth');
    assert.equal(btPin?.connectivity, 'gps_only');

    assert.equal(
      slugHasExplicitConflictWithSpecPin(
        'apple-watch-series-11-42mm-gps',
        esimPin!
      ),
      true
    );
    assert.equal(
      slugSatisfiesMcpSpecPin('apple-watch-series-11-42mm-lte', esimPin!),
      true
    );
    assert.equal(
      slugHasExplicitConflictWithSpecPin('galaxy-watch-8-44mm-lte', btPin!),
      true
    );
    assert.equal(
      slugSatisfiesMcpSpecPin('galaxy-watch-8-44mm-gps', btPin!),
      true
    );

    // 4. Smartwatch GPS vs LTE isolation when millimeter case size already matches
    const aw11Gps = makeMasterProduct({
      id: 'aw11-42-gps',
      slug: 'apple-watch-series-11-42mm-gps',
      name: 'Apple Watch Series 11 42mm GPS',
      brand: 'Apple',
      model: 'Watch Series 11 42mm GPS',
      category_id: 'smartwatches',
      min_price: 10_490_000,
      max_price: 10_990_000,
    });
    const aw11Lte = makeMasterProduct({
      id: 'aw11-42-lte',
      slug: 'apple-watch-series-11-42mm-lte',
      name: 'Apple Watch Series 11 42mm LTE',
      brand: 'Apple',
      model: 'Watch Series 11 42mm LTE',
      category_id: 'smartwatches',
      min_price: 12_990_000,
      max_price: 13_490_000,
    });
    const aw11Neutral = makeMasterProduct({
      id: 'aw11-42-neutral',
      slug: 'apple-watch-series-11-42mm',
      name: 'Apple Watch Series 11 42mm',
      brand: 'Apple',
      model: 'Watch Series 11 42mm',
      category_id: 'smartwatches',
      min_price: 10_490_000,
      max_price: 13_490_000,
    });

    // GPS query rejects LTE product and ranks explicit GPS above neutral
    const gpsRanked = filterAndRankMcpSearchCandidates({
      query: 'Apple Watch Series 11 42mm GPS',
      category: 'smartwatches',
      candidates: [aw11Lte, aw11Neutral, aw11Gps],
      offersList: [
        [
          makeActiveOffer({
            id: 'off-aw11-lte',
            masterId: aw11Lte.id,
            title: 'Apple Watch Series 11 42mm LTE',
            priceCurrent: 12_990_000,
            observedIso,
          }),
        ],
        [
          makeActiveOffer({
            id: 'off-aw11-neutral-gps',
            masterId: aw11Neutral.id,
            title: 'Apple Watch Series 11 42mm',
            priceCurrent: 10_490_000,
            observedIso,
          }),
        ],
        [
          makeActiveOffer({
            id: 'off-aw11-gps',
            masterId: aw11Gps.id,
            title: 'Apple Watch Series 11 42mm GPS',
            priceCurrent: 10_490_000,
            observedIso,
          }),
        ],
      ],
    });
    assert.deepEqual(
      gpsRanked.map((r) => r.product.slug),
      ['apple-watch-series-11-42mm-gps', 'apple-watch-series-11-42mm']
    );

    // LTE / Cellular / eSIM query rejects GPS-only watch even though 42mm matches
    for (const lteQuery of [
      'Apple Watch Series 11 42mm LTE',
      'Apple Watch Series 11 42mm Cellular',
      'Apple Watch Series 11 42mm eSIM',
    ]) {
      const parsedLte = parseMcpSearchSpecQualifiers(lteQuery, 'smartwatches');
      assert.equal(
        hasDefinitiveProductLevelConflict(parsedLte, aw11Gps),
        true,
        `${lteQuery} must reject explicit GPS watch`
      );
      const lteOnlyGps = filterAndRankMcpSearchCandidates({
        query: lteQuery,
        category: 'smartwatches',
        candidates: [aw11Gps],
        offersList: [
          [
            makeActiveOffer({
              id: 'off-aw11-gps-only',
              masterId: aw11Gps.id,
              title: 'Apple Watch Series 11 42mm GPS',
              priceCurrent: 10_490_000,
              observedIso,
            }),
          ],
        ],
      });
      assert.equal(
        lteOnlyGps.length,
        0,
        `${lteQuery} must not return GPS-only watch when only GPS exists`
      );
    }

    // Neutral 44mm watch cluster queried for LTE:
    // - Rejected if it only has GPS or unlabeled offers
    // - Accepted and scoped strictly to LTE offer when an LTE offer exists
    const gw8Neutral = makeMasterProduct({
      id: 'gw8-44-neutral',
      slug: 'samsung-galaxy-watch-8-44mm',
      name: 'Samsung Galaxy Watch 8 44mm',
      brand: 'Samsung',
      model: 'Galaxy Watch 8 44mm',
      category_id: 'smartwatches',
      min_price: 7_990_000,
      max_price: 9_490_000,
    });
    const gw8BtOnly = filterAndRankMcpSearchCandidates({
      query: 'Samsung Galaxy Watch 8 44mm LTE',
      category: 'smartwatches',
      candidates: [gw8Neutral],
      offersList: [
        [
          makeActiveOffer({
            id: 'off-gw8-bt',
            masterId: gw8Neutral.id,
            title: 'Samsung Galaxy Watch 8 44mm Bluetooth GPS',
            priceCurrent: 7_990_000,
            observedIso,
          }),
        ],
      ],
    });
    assert.equal(
      gw8BtOnly.length,
      0,
      'LTE watch query must reject neutral 44mm cluster with only Bluetooth/GPS offers'
    );

    const gw8Mixed = filterAndRankMcpSearchCandidates({
      query: 'Samsung Galaxy Watch 8 44mm LTE',
      category: 'smartwatches',
      candidates: [gw8Neutral],
      offersList: [
        [
          makeActiveOffer({
            id: 'off-gw8-bt',
            masterId: gw8Neutral.id,
            title: 'Samsung Galaxy Watch 8 44mm Bluetooth',
            priceCurrent: 7_990_000,
            observedIso,
          }),
          makeActiveOffer({
            id: 'off-gw8-lte',
            masterId: gw8Neutral.id,
            title: 'Samsung Galaxy Watch 8 44mm LTE eSIM',
            priceCurrent: 9_490_000,
            observedIso,
          }),
        ],
      ],
    });
    assert.equal(gw8Mixed.length, 1);
    assert.deepEqual(
      gw8Mixed[0]!.offers.map((o) => o.id),
      ['off-gw8-lte']
    );

    // Normal non-connectivity query ("Apple Watch Series 11 42mm") keeps all 42mm variants
    const neutralRanked = filterAndRankMcpSearchCandidates({
      query: 'Apple Watch Series 11 42mm',
      category: 'smartwatches',
      candidates: [aw11Gps, aw11Lte, aw11Neutral],
      offersList: [[], [], []],
    });
    assert.equal(neutralRanked.length, 3);

    // Neutral tablet with 0 offers still passes 4G recall (no regression on empty-offer tablets)
    const neutralPad = makeMasterProduct({
      id: 'tab-redmi-pad-2-neutral',
      slug: 'xiaomi-redmi-pad-2-128gb',
      name: 'Xiaomi Redmi Pad 2 128GB',
      brand: 'Xiaomi',
      model: 'Redmi Pad 2',
      category_id: 'tablets',
      storage_gb: 128,
    } as never);
    const pad4gRanked = filterAndRankMcpSearchCandidates({
      query: 'Xiaomi Redmi Pad 2 4G 128GB',
      category: 'tablets',
      candidates: [neutralPad],
      offersList: [[]],
    });
    assert.deepEqual(
      pad4gRanked.map((r) => r.product.slug),
      ['xiaomi-redmi-pad-2-128gb']
    );
  });

  test('end-to-end search_verified_catalog issues watch connectivity recall on original millimeter query (DOS/Rate#4226)', async () => {
    const observedIso = new Date().toISOString();
    const issuedQueries: string[] = [];
    const aw11LteRow = makeMasterProduct({
      id: 'mp-aw11-42-lte-e2e',
      slug: 'apple-watch-series-11-42mm-lte',
      name: 'Apple Watch Series 11 42mm LTE',
      brand: 'Apple',
      model: 'Watch Series 11 42mm LTE',
      category_id: 'smartwatches',
      min_price: 12_990_000,
      max_price: 13_490_000,
    });
    const aw11GpsRow = makeMasterProduct({
      id: 'mp-aw11-42-gps-e2e',
      slug: 'apple-watch-series-11-42mm-gps',
      name: 'Apple Watch Series 11 42mm GPS',
      brand: 'Apple',
      model: 'Watch Series 11 42mm GPS',
      category_id: 'smartwatches',
      min_price: 10_490_000,
      max_price: 10_990_000,
    });

    const readers: Partial<McpDataReaders> = {
      getCachedMasterProducts: async (opts) => {
        const q = String(opts?.search ?? '');
        issuedQueries.push(q.toLowerCase());
        const needle = q.toLowerCase();
        // Contiguous ILIKE simulation: "apple watch series 11 42mm esim" misses both rows,
        // while recall query "apple watch series 11 42mm lte" hits aw11LteRow directly.
        return [aw11GpsRow, aw11LteRow].filter((p) =>
          p.name.toLowerCase().includes(needle)
        );
      },
      getCachedMasterProductOffers: async (id) =>
        id === aw11LteRow.id
          ? [
              makeActiveOffer({
                id: 'off-aw11-42-lte-e2e',
                masterId: aw11LteRow.id,
                title: 'Apple Watch Series 11 42mm LTE eSIM',
                priceCurrent: 12_990_000,
                observedIso,
              }),
            ]
          : [
              makeActiveOffer({
                id: 'off-aw11-42-gps-e2e',
                masterId: aw11GpsRow.id,
                title: 'Apple Watch Series 11 42mm GPS',
                priceCurrent: 10_490_000,
                observedIso,
              }),
            ],
    };

    const res = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'aw11-esim-recall',
        method: 'tools/call',
        params: {
          name: 'search_verified_catalog',
          arguments: {
            query: 'Apple Watch Series 11 42mm eSIM',
            category: 'smartwatches',
            limit: 1,
          },
        },
      }),
      {
        readers,
        rateLimiter: new BoundedSlidingWindowRateLimiter({
          windowMs: 60_000,
          maxRequests: 100,
        }),
      }
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      result?: { structuredContent?: Record<string, unknown> };
    };
    const sc = json.result?.structuredContent ?? {};
    assert.equal(sc.ok, true);
    const items = sc.items as Array<{ slug: string }>;
    assert.deepEqual(
      items.map((x) => x.slug),
      ['apple-watch-series-11-42mm-lte']
    );
    assert.ok(
      issuedQueries.includes('apple watch series 11 42mm lte'),
      `Expected handler to issue "apple watch series 11 42mm lte" recall query, saw ${JSON.stringify(issuedQueries)}`
    );
  });
});
