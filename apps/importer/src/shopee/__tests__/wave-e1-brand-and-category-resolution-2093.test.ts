import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AiSpecEnricher } from '../ai-spec-enricher.js';
import { EntityMatcher } from '../entity-matcher.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';

function baseProduct(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    platform: 'shopee',
    itemId: '2093-item-1',
    shopId: '2093-shop-1',
    url: 'https://shopee.vn/product/2093-shop-1/2093-item-1',
    title: 'Sample Product',
    priceMin: 1_000_000,
    priceMax: 1_000_000,
    currency: 'VND',
    historicalSold: 10,
    images: ['https://cf.shopee.vn/file/sample.jpg'],
    ratingStar: 4.9,
    ratingCount: 10,
    models: [],
    attributes: [],
    shop: {
      shopId: '2093-shop-1',
      name: 'Sample Shop',
      isMall: false,
    },
    reviews: [],
    ...overrides,
  };
}

test('Wave E1 categories never leak unlisted brands into core-tech fallback brands', () => {
  const normalizer = new ProductNormalizer();

  const nonLeakyCases: Array<{ title: string; categorySlug: string; description: string }> = [
    {
      title: 'Google Tivi Vizio 4K 55 inch V555-J01',
      categorySlug: 'tvs',
      description: 'unlisted Google TV brand must stay Khac instead of Google',
    },
    {
      title: 'May loc khong khi Zenniq ho tro Apple HomeKit',
      categorySlug: 'air-purifiers',
      description: 'unlisted air purifier mentioning Apple HomeKit must not become Apple',
    },
    {
      title: 'Smart Tivi Kleva 4K 55 inch HomeKit AirPlay Siri',
      categorySlug: 'tvs',
      description: 'unlisted TV mentioning HomeKit/AirPlay/Siri must not become Apple',
    },
    {
      title: 'May lanh Inverter Kova 1.5 HP Pavilion Edition',
      categorySlug: 'air-conditioners',
      description: 'unlisted AC mentioning Pavilion must not become HP',
    },
    {
      title: 'Tu lanh Inverter Venza 300L Bose QuietComfort',
      categorySlug: 'refrigerators',
      description: 'unlisted refrigerator mentioning Bose/QuietComfort must not become Bose',
    },
    {
      title: 'May giat cua ngang Kenta Acer Nitro 9kg',
      categorySlug: 'washing-machines',
      description: 'unlisted washing machine mentioning Acer must not become Acer',
    },
  ];

  for (const tc of nonLeakyCases) {
    const normalized = normalizer.normalize(
      baseProduct({
        categorySlug: tc.categorySlug,
        title: tc.title,
      })
    );
    assert.equal(normalized.category_slug, tc.categorySlug, tc.description);
    assert.equal(normalized.brand, 'Khác', tc.description);
  }

  // Allowlisted Wave E1 brands and genuine core-tech brands still resolve normally.
  const sonyGoogleTv = normalizer.normalize(
    baseProduct({
      categorySlug: 'tvs',
      title: 'Google Tivi Sony 4K 55 inch K-55S30',
    })
  );
  assert.equal(sonyGoogleTv.brand, 'Sony');

  const googlePixel = normalizer.normalize(
    baseProduct({
      categorySlug: 'smartphones',
      title: 'Google Pixel 9 Pro 256GB',
    })
  );
  assert.equal(googlePixel.brand, 'Google');
});

type MockCategoryQueryBehavior = {
  slugById?: Record<string, string | null>;
  errorById?: Record<string, string>;
};

function createCategoryAwareMasterClient(
  rowsById: Record<string, Record<string, unknown>>,
  catBehavior: MockCategoryQueryBehavior = {}
) {
  const stats = {
    selectedCols: [] as string[],
    categoryLookups: [] as string[],
    updates: [] as Array<{ id: string; payload: Record<string, unknown> }>,
  };

  const client = {
    from(table: string) {
      if (table === 'master_products') {
        return {
          select(cols: string) {
            stats.selectedCols.push(cols);
            return {
              eq(_col: string, id: string) {
                return {
                  async maybeSingle() {
                    return { data: rowsById[id] ?? null, error: null };
                  },
                };
              },
            };
          },
          update(payload: Record<string, unknown>) {
            return {
              async eq(_col: string, id: string) {
                stats.updates.push({ id, payload });
                return { data: null, error: null };
              },
            };
          },
        };
      }
      if (table === 'categories') {
        return {
          select() {
            return {
              eq(_col: string, id: string) {
                stats.categoryLookups.push(id);
                return {
                  async maybeSingle() {
                    const errMsg = catBehavior.errorById?.[id];
                    if (errMsg) {
                      return { data: null, error: { message: errMsg } };
                    }
                    const slug = catBehavior.slugById?.[id];
                    return {
                      data: typeof slug === 'string' ? { slug } : null,
                      error: null,
                    };
                  },
                };
              },
            };
          },
        };
      }
      throw new Error(`Unexpected table query: ${table}`);
    },
  } as unknown as RateSupabaseClient;

  return { client, stats };
}

test('enrichMasterProductById selects category_id and applies categoryNeedsAiSpecs / completeness guards when specifications.category_slug is absent', async () => {
  const { client, stats } = createCategoryAwareMasterClient(
    {
      'master-supp': {
        id: 'master-supp',
        category_id: 'cat-supplements',
        brand: 'Blackmores',
        model: 'Fish Oil',
        storage_gb: null,
        ram_gb: null,
        screen_size_inch: null,
        battery_mah: null,
        has_5g: null,
        name: 'Blackmores Fish Oil 1000mg',
        description: null,
        colors: [],
        specifications: {},
        key_specs: {},
      },
      'master-buds-complete': {
        id: 'master-buds-complete',
        category_id: 'cat-earbuds',
        brand: 'Sony',
        model: 'WF-1000XM5',
        storage_gb: null,
        ram_gb: null,
        screen_size_inch: null,
        battery_mah: null,
        has_5g: null,
        name: 'Sony WF-1000XM5',
        description: null,
        colors: [],
        specifications: {
          category_slug: '   ',
          multimedia: { audio_features: 'ANC' },
          battery: { capacity_mah: 500 },
          connectivity: { bluetooth: '5.3' },
          hardware: { chipset: 'V2' },
          design: { colors: ['Black'] },
        },
        key_specs: {},
      },
    },
    {
      slugById: {
        'cat-supplements': 'supplements',
        'cat-earbuds': 'earbuds',
      },
    }
  );

  let aiCalls = 0;
  const enricher = new AiSpecEnricher({ apiKey: '' });
  enricher.fetchSpecsFromAi = async () => {
    aiCalls += 1;
    return null;
  };

  const matcher = new EntityMatcher(client, enricher);

  assert.equal(await matcher.enrichMasterProductById('master-supp'), false);
  assert.equal(await matcher.enrichMasterProductById('master-buds-complete'), false);
  assert.equal(aiCalls, 0);
  assert.equal(stats.updates.length, 0);
  assert.ok(stats.selectedCols[0]?.includes('category_id'));
  assert.deepEqual(stats.categoryLookups, ['cat-supplements', 'cat-earbuds']);
});

test('enrichMasterProductById resolves category_id -> categorySlug for AI enrichment and applyCategorySpecTemplate, and caches category lookups', async () => {
  const { client, stats } = createCategoryAwareMasterClient(
    {
      'master-buds-1': {
        id: 'master-buds-1',
        category_id: 'cat-earbuds',
        brand: 'Sony',
        model: 'WF-1000XM5',
        storage_gb: 64,
        ram_gb: 1,
        screen_size_inch: 1,
        battery_mah: null,
        has_5g: false,
        name: 'Sony WF-1000XM5',
        description: null,
        colors: ['Black'],
        specifications: { category_slug: 'legacy-unknown', display: { size_inch: 1 } },
        key_specs: { ram: '1GB' },
      },
      'master-buds-2': {
        id: 'master-buds-2',
        category_id: 'cat-earbuds',
        brand: 'Bose',
        model: 'QuietComfort Ultra',
        storage_gb: null,
        ram_gb: null,
        screen_size_inch: null,
        battery_mah: null,
        has_5g: null,
        name: 'Bose QuietComfort Ultra',
        description: null,
        colors: ['White'],
        specifications: {},
        key_specs: {},
      },
    },
    {
      slugById: {
        'cat-earbuds': '  EarBuds  ',
      },
    }
  );

  const capturedAiParams: Array<{ categorySlug?: string; categoryGuessed?: boolean }> = [];
  const enricher = new AiSpecEnricher({ apiKey: '' });
  enricher.fetchSpecsFromAi = async params => {
    capturedAiParams.push({
      categorySlug: params.categorySlug,
      categoryGuessed: params.categoryGuessed,
    });
    return {
      ram_gb: 1,
      storage_gb: 64,
      screen_size_inch: 1,
      battery_mah: 515,
      has_5g: true,
      specifications: {
        display: { size_inch: 1, refresh_rate_hz: 60 },
        hardware: { ram_gb: 1, storage_gb: 64, chipset: 'BES2700' },
        camera: { main_camera: 'Mic' },
        cellular: { has_5g: true },
        battery: { capacity_mah: 515 },
        multimedia: { audio_features: 'ANC' },
        connectivity: { bluetooth: '5.3', wlan: 'Yes' },
      },
      key_specs: { screen: '1"', ram: '1GB', storage: '64GB', battery: '515 mAh' },
    };
  };

  const matcher = new EntityMatcher(client, enricher);

  assert.equal(await matcher.enrichMasterProductById('master-buds-1'), true);
  assert.equal(await matcher.enrichMasterProductById('master-buds-2'), true);

  assert.deepEqual(stats.categoryLookups, ['cat-earbuds']);
  assert.deepEqual(capturedAiParams, [
    { categorySlug: 'earbuds', categoryGuessed: false },
    { categorySlug: 'earbuds', categoryGuessed: false },
  ]);

  assert.equal(stats.updates.length, 2);
  const firstUpdate = stats.updates[0]!.payload;
  assert.equal(firstUpdate.ram_gb, null);
  assert.equal(firstUpdate.storage_gb, null);
  assert.equal(firstUpdate.screen_size_inch, null);
  assert.equal(firstUpdate.battery_mah, 515);
  const firstSpecs = firstUpdate.specifications as Record<string, unknown>;
  assert.equal(firstSpecs.category_slug, 'earbuds');
  assert.equal(firstSpecs.display, undefined);
  assert.equal(firstSpecs.camera, undefined);
  assert.equal(firstSpecs.cellular, undefined);
  assert.deepEqual(firstSpecs.hardware, { chipset: 'BES2700' });
  assert.deepEqual(firstUpdate.key_specs, { battery: '515 mAh' });
});

test('enrichMasterProductById falls back cleanly without caching when categories lookup errors', async () => {
  let failLookup = true;
  const stats = {
    categoryLookups: 0,
  };
  const client = {
    from(table: string) {
      if (table === 'master_products') {
        return {
          select() {
            return {
              eq() {
                return {
                  async maybeSingle() {
                    return {
                      data: {
                        id: 'master-err',
                        category_id: 'cat-supplements',
                        brand: 'Blackmores',
                        model: 'Vitamin C',
                        storage_gb: null,
                        ram_gb: null,
                        screen_size_inch: null,
                        battery_mah: null,
                        has_5g: null,
                        name: 'Blackmores Vitamin C',
                        description: null,
                        colors: [],
                        specifications: {},
                        key_specs: {},
                      },
                      error: null,
                    };
                  },
                };
              },
            };
          },
          update() {
            return {
              async eq() {
                return { data: null, error: null };
              },
            };
          },
        };
      }
      if (table === 'categories') {
        return {
          select() {
            return {
              eq() {
                stats.categoryLookups += 1;
                return {
                  async maybeSingle() {
                    if (failLookup) {
                      return { data: null, error: { message: 'temporary timeout' } };
                    }
                    return { data: { slug: 'supplements' }, error: null };
                  },
                };
              },
            };
          },
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  } as unknown as RateSupabaseClient;

  const capturedAiCalls: Array<{ categoryGuessed?: boolean }> = [];
  const enricher = new AiSpecEnricher({ apiKey: '' });
  enricher.fetchSpecsFromAi = async params => {
    capturedAiCalls.push({ categoryGuessed: params.categoryGuessed });
    return null;
  };

  const matcher = new EntityMatcher(client, enricher);

  // First call: categories fails -> falls back to guessed path without throwing.
  assert.equal(await matcher.enrichMasterProductById('master-err'), false);
  assert.equal(capturedAiCalls.length, 1);
  assert.equal(capturedAiCalls[0]?.categoryGuessed, true);

  // Second call: categories recovers -> lookup was not poisoned by the earlier error.
  failLookup = false;
  assert.equal(await matcher.enrichMasterProductById('master-err'), false);
  assert.equal(stats.categoryLookups, 2);
  assert.equal(capturedAiCalls.length, 1);
});

test('enrichMasterProductById caches null/unknown category lookups and handles rejected queries', async () => {
  const { client, stats } = createCategoryAwareMasterClient(
    {
      'master-missing-cat-1': {
        id: 'master-missing-cat-1',
        category_id: 'cat-missing',
        brand: 'Samsung',
        model: 'Galaxy A55',
        storage_gb: null,
        ram_gb: null,
        screen_size_inch: null,
        battery_mah: null,
        has_5g: null,
        name: 'Samsung Galaxy A55',
        description: null,
        colors: [],
        specifications: {},
        key_specs: {},
      },
      'master-missing-cat-2': {
        id: 'master-missing-cat-2',
        category_id: 'cat-missing',
        brand: 'Samsung',
        model: 'Galaxy A35',
        storage_gb: null,
        ram_gb: null,
        screen_size_inch: null,
        battery_mah: null,
        has_5g: null,
        name: 'Samsung Galaxy A35',
        description: null,
        colors: [],
        specifications: {},
        key_specs: {},
      },
    },
    {
      slugById: {
        'cat-missing': null,
      },
    }
  );

  const capturedAiCalls: Array<{ categoryGuessed?: boolean }> = [];
  const enricher = new AiSpecEnricher({ apiKey: '' });
  enricher.fetchSpecsFromAi = async params => {
    capturedAiCalls.push({ categoryGuessed: params.categoryGuessed });
    return null;
  };

  const matcher = new EntityMatcher(client, enricher);
  assert.equal(await matcher.enrichMasterProductById('master-missing-cat-1'), false);
  assert.equal(await matcher.enrichMasterProductById('master-missing-cat-2'), false);
  assert.deepEqual(stats.categoryLookups, ['cat-missing']);
  assert.deepEqual(capturedAiCalls, [{ categoryGuessed: true }, { categoryGuessed: true }]);

  // Rejected/throwing categories query falls back cleanly without crashing enrichment.
  const throwingClient = {
    from(table: string) {
      if (table === 'master_products') {
        return client.from(table);
      }
      throw new Error('network reset');
    },
  } as unknown as RateSupabaseClient;
  const throwingMatcher = new EntityMatcher(throwingClient, enricher);
  assert.equal(await throwingMatcher.enrichMasterProductById('master-missing-cat-1'), false);
  assert.equal(capturedAiCalls.length, 3);
  assert.equal(capturedAiCalls[2]?.categoryGuessed, true);
});
