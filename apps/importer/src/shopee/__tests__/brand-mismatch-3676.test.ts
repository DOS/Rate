/**
 * DOS/Rate#3676: Matcher and ingestion brand-mismatch guard tests.
 *
 * Verifies that concrete offer-brand vs master-brand disagreements are rejected across
 * EntityMatcher (itemIdHint, Tier 1 exact, Tier 2 fuzzy) and ShopeeIngestionPipeline
 * (masterIdHint, kept stored variant, pre-upsert guard), while unknown/generic brand
 * fallbacks ("Khác", "Other", "Unknown", "No Brand", "OEM", empty/null) and canonical
 * brand aliases/families (Apple Inc., Xiaomi/Redmi/POCO, NOW/NOW Foods, diacritics)
 * pass through without false rejections.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import {
  BrandMismatchError,
  brandFromModelKey,
  brandsConflict,
  isUnknownBrand,
  normalizeBrandIdentity,
  resolveOfferBrandForMatch,
  resolveRowBrand,
} from '../brand-mismatch.js';
import { EntityMatcher } from '../entity-matcher.js';
import { ShopeeIngestionPipeline } from '../shopee-to-supabase.js';
import type { NormalizedProductCandidate } from '../product-normalizer.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';
import { assertLinearTime, REDOS_LINEAR_OPTIONS } from './timing.js';

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string; code?: string } | null };

interface DbCall {
  table: string;
  op: 'select' | 'upsert' | 'insert' | 'update' | 'rpc';
  cols?: string;
  filters?: Record<string, unknown>;
  payload?: Row;
}

const passthroughEnricher = {
  enrichCandidate: async <T>(candidate: T) => candidate,
} as unknown as AiSpecEnricher;

function makeCandidate(
  overrides: Partial<NormalizedProductCandidate> = {}
): NormalizedProductCandidate {
  return {
    brand: 'Apple',
    model: 'AirPods Pro 2',
    name: 'Apple AirPods Pro 2',
    item_name: 'Apple AirPods Pro 2',
    model_key: 'apple:airpods-pro-2:unknown',
    variant_key: 'unknown',
    variant_known: true,
    variant_source: 'single_variant',
    category_slug: 'earbuds',
    slug: 'apple-airpods-pro-2',
    description: '',
    images: ['https://rate.vn/img/airpods.png'],
    colors: [],
    keyable: true,
    condition: 'new',
    title_condition: 'new',
    needs_review: false,
    is_benchmark_enriched: true,
    spec_source: 'benchmark_registry',
    specifications: {},
    key_specs: {},
    ...overrides,
  } as NormalizedProductCandidate;
}

function makeScrapedProduct(overrides: Partial<ShopeeProduct> = {}): ShopeeProduct {
  return {
    platform: 'lazada',
    itemId: '3676-test-item',
    shopId: '3676-test-shop',
    url: 'https://www.lazada.vn/products/pdp-i3676-test.html',
    title: 'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    priceMin: 28_990_000,
    priceMax: 28_990_000,
    currency: 'VND',
    historicalSold: 10,
    images: ['https://rate.vn/img/iphone.png'],
    ratingStar: 4.9,
    ratingCount: 10,
    models: [],
    attributes: [],
    shop: {
      shopId: '3676-test-shop',
      name: 'Official Store',
      isMall: true,
      ratingStar: 4.9,
      followerCount: 1000,
    },
    reviews: [],
    ...overrides,
  };
}

function createMatcherDb(opts: {
  exactMaster?: Row | null;
  matchMaster?: Row[];
  itemsById?: Record<string, Row>;
  itemsByKey?: Record<string, Row>;
  matchItem?: Row[];
  variantsByItem?: Record<string, Row[]>;
}) {
  const calls: DbCall[] = [];
  const seededMasterId = 'seeded-master-3676';
  const seededItemId = 'seeded-item-3676';

  const run = (call: DbCall): Result => {
    if (call.table === 'match_item' && call.op === 'rpc') {
      return { data: opts.matchItem ?? [], error: null };
    }
    if (call.table === 'match_master_product' && call.op === 'rpc') {
      return { data: opts.matchMaster ?? [], error: null };
    }
    if (call.table === 'items' && call.op === 'select') {
      const id = call.filters?.id;
      const itemKey = call.filters?.item_key;
      if (typeof id === 'string') {
        return { data: opts.itemsById?.[id] ?? null, error: null };
      }
      if (typeof itemKey === 'string') {
        return { data: opts.itemsByKey?.[itemKey] ?? null, error: null };
      }
      return { data: null, error: null };
    }
    if (call.table === 'master_products' && call.op === 'select') {
      if (call.cols?.includes('variant_key')) {
        const itemId = String(call.filters?.item_id ?? '');
        return { data: opts.variantsByItem?.[itemId] ?? [], error: null };
      }
      if (call.cols === 'item_id') {
        return { data: { item_id: seededItemId }, error: null };
      }
      return { data: opts.exactMaster ?? null, error: null };
    }
    if (call.table === 'master_products' && call.op === 'upsert') {
      return { data: [{ id: seededMasterId }], error: null };
    }
    return { data: [], error: null };
  };

  const makeBuilder = (call: DbCall) => {
    const b: Record<string, unknown> = {};
    b.eq = (col: string, val: unknown) => {
      call.filters = { ...(call.filters ?? {}), [col]: val };
      return b;
    };
    for (const m of ['neq', 'gt', 'gte', 'lte', 'lt', 'in', 'order', 'limit', 'is']) {
      b[m] = () => b;
    }
    b.select = (c: string) => {
      call.cols = c;
      return b;
    };
    b.maybeSingle = () => Promise.resolve(run(call));
    b.single = () => Promise.resolve(run(call));
    b.then = (resolve: (r: Result) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(run(call)).then(resolve, reject);
    return b;
  };

  const client = {
    from(table: string) {
      const start = (op: DbCall['op'], payload?: Row, cols?: string) => {
        const call: DbCall = {
          table,
          op,
          ...(payload ? { payload } : {}),
          ...(cols ? { cols } : {}),
        };
        calls.push(call);
        return makeBuilder(call);
      };
      return {
        select: (cols: string) => start('select', undefined, cols),
        upsert: (payload: Row) => start('upsert', payload),
        insert: (payload: Row) => start('insert', payload),
        update: (payload: Row) => start('update', payload),
      };
    },
    rpc(fn: string, args: Row) {
      const call: DbCall = { table: fn, op: 'rpc', payload: args };
      calls.push(call);
      return Promise.resolve(run(call));
    },
  } as unknown as RateSupabaseClient;

  return { client, calls, seededMasterId, seededItemId };
}

test('#3676 unknown and generic brands are treated as unknown and never conflict', () => {
  const unknowns: unknown[] = [
    '',
    '   ',
    null,
    undefined,
    123,
    {},
    'Khác',
    'khac',
    'KHÁC',
    '  Khác  ',
    'Other',
    'Others',
    'Unknown',
    'No Brand',
    'No-Brand',
    'NoBrand',
    'no_brand',
    'OEM',
    'ODM',
    'OEM Official Store',
    'Generic',
    'Unbranded',
    'N/A',
    'None',
    'Không thương hiệu',
    'Không có thương hiệu',
    'Không rõ',
    'Chưa rõ',
    'Đang cập nhật',
  ];

  for (const raw of unknowns) {
    assert.equal(isUnknownBrand(raw), true, `Expected unknown: ${JSON.stringify(raw)}`);
    assert.equal(
      normalizeBrandIdentity(raw),
      null,
      `Expected null identity: ${JSON.stringify(raw)}`
    );
    for (const master of ['DJI', 'GoPro', 'Acnes', 'Nivea', 'Selsun', 'Samsung', 'Apple']) {
      assert.equal(
        brandsConflict(raw, master),
        false,
        `Unknown offer ${JSON.stringify(raw)} must not conflict with ${master}`
      );
      assert.equal(
        brandsConflict(master, raw),
        false,
        `Concrete offer ${master} must not conflict with unknown master ${JSON.stringify(raw)}`
      );
    }
  }
});

test('#3676 concrete different brands conflict while normalized/alias brands match', () => {
  const conflictPairs: Array<[string, string]> = [
    ['Apple', 'Samsung'],
    ['Samsung', 'Apple'],
    ['DJI', 'GoPro'],
    ['Honor', 'Huawei'],
    ['OPPO', 'Vivo'],
    ['OPPO', 'OnePlus'],
    ['OPPO', 'Realme'],
    ['Apple', 'Beats'],
    ['Sony', 'Bose'],
    ['Dell', 'HP'],
    ['Apple', 'Selsun'],
    ['Nivea', 'Acnes'],
    ['Independent', 'Starbucks'],
    ['LG', 'Sony'],
  ];
  for (const [a, b] of conflictPairs) {
    assert.equal(brandsConflict(a, b), true, `Expected conflict: ${a} vs ${b}`);
    assert.equal(brandsConflict(b, a), true, `Expected symmetric conflict: ${b} vs ${a}`);
  }

  const compatiblePairs: Array<[string, string]> = [
    // Case & whitespace
    ['  apple  ', 'APPLE'],
    ['Samsung', 'samsung'],
    ['GoPro ', '  gopro'],
    // Corporate & regional suffixes
    ['Apple', 'Apple Inc'],
    ['Apple', 'Apple Inc.'],
    ['Apple', 'Apple Vietnam'],
    ['Samsung', 'Samsung Electronics'],
    ['Samsung', 'Samsung Electronics Co., Ltd.'],
    ['Samsung', 'Samsung Vina'],
    ['LG', 'LG Electronics'],
    ['Sony', 'Sony Corporation'],
    ['HSBC', 'HSBC Việt Nam'],
    ['Xiaomi', 'Xiaomi Official Store'],
    // Brand families & catalog aliases
    ['Xiaomi', 'Redmi'],
    ['Xiaomi', 'POCO'],
    ['Xiaomi', 'Mi'],
    ['Xiaomi', 'Mijia'],
    ['Xiaomi', 'Xiaomi Mijia'],
    ['Redmi', 'POCO'],
    ['Nothing', 'CMF'],
    ['Nothing', 'CMF by Nothing'],
    ['Anker', 'Soundcore'],
    ['Anker', 'Anker Flagship Shop'],
    ['Apple', 'Apple Official Mall'],
    ['NOW', 'NOW Foods'],
    ['Kirkland', 'Kirkland Signature'],
    ['Philips', 'Philips Avent'],
    ['Avent', 'Philips Avent'],
    ['Nestlé', 'Nestlé NAN'],
    ['NAN', 'Nestlé NAN'],
    ['Bang & Olufsen', 'B&O'],
    ['Bang & Olufsen', 'Beoplay'],
    ['Bang and Olufsen', 'bang-olufsen'],
    ['Beats', 'Beats by Dr. Dre'],
    ['HP', 'Hewlett-Packard'],
    ['ASUS', 'ASUSTeK'],
    ['ASUS', 'ROG'],
    ['ASUS', 'ASUS ROG'],
    ['ASUS', 'TUF Gaming'],
    ['ASUS', 'ProArt'],
    ['Dell', 'Alienware'],
    ['Acer', 'Predator'],
    ['Gigabyte', 'AORUS'],
    ['BenQ', 'Zowie'],
    ['Fujifilm', 'Fuji'],
    ['Fujifilm', 'Instax'],
    ['LocknLock', 'Lock & Lock'],
    ['LocknLock', 'Lock&Lock'],
    ['P.A Việt Nam', 'pavietnam'],
    ['The Ordinary', 'Ordinary'],
    ['Romand', 'Rom&nd'],
    ['Enfamil', 'Enfagrow'],
    ['Rascal + Friends', 'Rascal and Friends'],
    // Cosmetics / personal care marketplace variants & diacritics
    ["L'Oréal", 'Loreal'],
    ["L'Oréal", "L'Oréal Paris"],
    ['Maybelline', 'Maybelline New York'],
    ['Vichy', 'Vichy Laboratoires'],
    ['Nivea', 'Nivea Men'],
    ['Rohto', 'Rohto-Mentholatum'],
    ['La Roche-Posay', 'La Roche Posay'],
    ['La Roche-Posay', 'la-roche-posay'],
    ['Hòa Phát', 'Hoa Phat'],
    ['Blue Stone', 'Bluestone'],
    ['Audio-Technica', 'Audio Technica'],
    ['Bioré', 'Biore'],
    ['Avène', 'Avene'],
    ['Goo.N', 'Goon'],
    ["Dr. Brown's", 'Dr Browns'],
  ];
  for (const [a, b] of compatiblePairs) {
    assert.equal(brandsConflict(a, b), false, `Expected compatible: ${a} vs ${b}`);
    assert.equal(brandsConflict(b, a), false, `Expected symmetric compatible: ${b} vs ${a}`);
  }
});

test('#3676 brandFromModelKey, resolveRowBrand, resolveOfferBrandForMatch and adversarial safety', () => {
  assert.equal(brandFromModelKey('samsung:galaxy-buds3-pro:unknown'), 'samsung');
  assert.equal(brandFromModelKey('la-roche-posay:effaclar'), 'la-roche-posay');
  assert.equal(brandFromModelKey('no-colon-key'), null);
  assert.equal(brandFromModelKey(':leading-colon'), null);
  assert.equal(brandFromModelKey(null), null);
  // Non-brand entity namespace prefixes never impersonate a brand
  for (const nsKey of [
    'place:acb-q1',
    'places:starbucks-q3',
    'bank:vietcombank',
    'banks:techcombank',
    'provider:vinahost',
    'chain:thegioididong',
    'service:aws',
    'org:fpt',
    'khac:generic-item',
    'unknown:item',
  ]) {
    assert.equal(brandFromModelKey(nsKey), null, `Expected null for namespace key ${nsKey}`);
  }

  // Concrete brand column wins; unknown/empty brand falls back to concrete key prefix
  assert.equal(resolveRowBrand('Samsung', 'apple:something'), 'Samsung');
  assert.equal(resolveRowBrand('Khác', 'samsung:something'), 'samsung');
  assert.equal(resolveRowBrand('Unknown', 'samsung:galaxy-buds3-pro'), 'samsung');
  assert.equal(resolveRowBrand('Unknown', 'place:acb-q1'), null);
  assert.equal(resolveRowBrand(null, 'samsung:galaxy-buds3-pro'), 'samsung');
  assert.equal(resolveRowBrand('', 'dji:osmo-action-4:unknown'), 'dji');

  // resolveOfferBrandForMatch prefers concrete candidate brand (which rate.products.brand stores)
  // and ignores retailer chains, pure storefront phrases, and origin strings on raw product.brand
  assert.equal(resolveOfferBrandForMatch('Samsung', 'Apple'), 'Samsung');
  assert.equal(resolveOfferBrandForMatch('Khác', 'Apple'), 'Apple');
  for (const ignored of [
    'Khác',
    'Other',
    'Unknown',
    'No Brand',
    'OEM',
    'Tiki Trading',
    'Chính hãng',
    'CellphoneS',
    'Viettel Store',
    'Gear VN',
    'FPT Shop',
    'Shopee Mall',
    'Lazada Mall',
    'Official Store',
    'Flagship Store',
    'Global Store',
    'Pharmacity',
    'Hasaki',
    'AvaKids',
    'Con Cưng',
    'KidsPlaza',
  ]) {
    assert.equal(
      resolveOfferBrandForMatch('Khác', ignored),
      undefined,
      `Expected undefined for non-brand raw product.brand "${ignored}"`
    );
  }

  // Pure generic storefront phrases normalize to null (never falsely conflict with real brands)
  for (const storefront of ['Official Store', 'Flagship Shop', 'Global Mall', 'Vietnam Official']) {
    assert.equal(isUnknownBrand(storefront), true, `Expected unknown for "${storefront}"`);
    assert.equal(brandsConflict(storefront, 'Apple'), false);
  }

  // Prototype keys and lone surrogates do not throw or leak Object.prototype properties
  for (const weird of [
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'Apple\uD800',
    '\u0000Samsung',
  ]) {
    assert.doesNotThrow(() => normalizeBrandIdentity(weird));
    assert.doesNotThrow(() => brandsConflict(weird, 'Samsung'));
  }
  assert.equal(brandsConflict('\u0000Samsung\u0007', 'Samsung'), false);

  assertLinearTime(
    'normalizeBrandIdentity on long inputs',
    count => {
      const longBrand = `${'a'.repeat(count)} ${'inc '.repeat(Math.min(count, 200))}`;
      return () => {
        normalizeBrandIdentity(longBrand);
      };
    },
    50_000,
    REDOS_LINEAR_OPTIONS
  );
});

test('#3676 EntityMatcher.resolveOrCreateMasterProduct guards Tier 1 and Tier 2 brand mismatches', async () => {
  // Tier 1 exact key match with conflicting concrete brand throws BrandMismatchError
  const tier1ConflictDb = createMatcherDb({
    exactMaster: {
      id: 'master-samsung-buds3',
      name: 'Samsung Galaxy Buds3 Pro',
      model_key: 'samsung:galaxy-buds3-pro:unknown',
      brand: 'Samsung',
    },
  });
  await assert.rejects(
    new EntityMatcher(tier1ConflictDb.client, passthroughEnricher).resolveOrCreateMasterProduct(
      makeCandidate({
        brand: 'Apple',
        model_key: 'samsung:galaxy-buds3-pro:unknown',
      })
    ),
    (err: unknown) =>
      err instanceof BrandMismatchError &&
      err.code === 'BRAND_MISMATCH' &&
      err.offerBrand === 'Apple' &&
      err.masterBrand === 'Samsung'
  );

  // Tier 1 exact key match with unknown offer brand ("Khác") or alias ("Redmi" vs "Xiaomi") succeeds
  for (const [offerBrand, masterBrand, modelKey] of [
    ['Khác', 'DJI', 'dji:osmo-action-4:unknown'],
    ['Other', 'GoPro', 'gopro:hero-13-black:unknown'],
    ['No Brand', 'Nivea', 'nivea:deodorant-50ml:unknown'],
    ['OEM', 'Selsun', 'selsun:shampoo-100ml:unknown'],
    ['Redmi', 'Xiaomi', 'xiaomi:redmi-note-14:256gb'],
    ['NOW Foods', 'NOW', 'now:l-lysine-1000mg:unknown'],
    ['Apple Inc.', 'Apple', 'apple:airpods-pro-2:unknown'],
  ] as const) {
    const okDb = createMatcherDb({
      exactMaster: { id: 'master-ok', name: 'Test', model_key: modelKey, brand: masterBrand },
    });
    const res = await new EntityMatcher(
      okDb.client,
      passthroughEnricher
    ).resolveOrCreateMasterProduct(makeCandidate({ brand: offerBrand, model_key: modelKey }));
    assert.deepEqual(
      res,
      { masterId: 'master-ok', isNew: false },
      `${offerBrand} vs ${masterBrand}`
    );
  }

  // Tier 2 fuzzy match skips Samsung master for an Apple offer and picks compatible fallback
  const tier2FallbackDb = createMatcherDb({
    matchMaster: [
      {
        master_id: 'master-samsung-buds',
        name: 'Samsung Galaxy Buds3 Pro',
        brand: 'Samsung',
        model_key: 'samsung:galaxy-buds3-pro:unknown',
        similarity: 0.92,
      },
      {
        master_id: 'master-apple-buds',
        name: 'Apple AirPods Pro 2',
        brand: 'Apple Inc.',
        model_key: 'apple:airpods-pro-2:unknown',
        similarity: 0.81,
      },
    ],
  });
  const fallbackRes = await new EntityMatcher(
    tier2FallbackDb.client,
    passthroughEnricher
  ).resolveOrCreateMasterProduct(makeCandidate({ brand: 'Apple' }));
  assert.deepEqual(fallbackRes, { masterId: 'master-apple-buds', isNew: false });

  // Tier 2 fuzzy match with ONLY a mismatched-brand master seeds a new master instead of linking
  const tier2RejectOnlyDb = createMatcherDb({
    matchMaster: [
      {
        master_id: 'master-samsung-buds',
        name: 'Samsung Galaxy Buds3 Pro',
        brand: 'Samsung',
        model_key: 'samsung:galaxy-buds3-pro:unknown',
        similarity: 0.92,
      },
    ],
  });
  const seededRes = await new EntityMatcher(
    tier2RejectOnlyDb.client,
    passthroughEnricher
  ).resolveOrCreateMasterProduct(makeCandidate({ brand: 'Apple' }));
  assert.deepEqual(seededRes, { masterId: tier2RejectOnlyDb.seededMasterId, isNew: true });

  // Tier 2 fuzzy match with unknown offer brand ("Khác") still links to DJI master
  const tier2KhacDb = createMatcherDb({
    matchMaster: [
      {
        master_id: 'master-dji-osmo',
        name: 'DJI Osmo Action 4',
        brand: 'DJI',
        model_key: 'dji:osmo-action-4:unknown',
        similarity: 0.88,
      },
    ],
  });
  const khacRes = await new EntityMatcher(
    tier2KhacDb.client,
    passthroughEnricher
  ).resolveOrCreateMasterProduct(
    makeCandidate({
      brand: 'Khác',
      model: 'Osmo Action 4',
      name: 'Osmo Action 4',
      model_key: 'khac:osmo-action-4:unknown',
      category_slug: 'cameras',
    })
  );
  assert.deepEqual(khacRes, { masterId: 'master-dji-osmo', isNew: false });
});

test('#3676 EntityMatcher.resolveItemAndVariant guards itemIdHint, Tier 1, and Tier 2 fuzzy Item brand mismatches', async () => {
  // itemIdHint pointing to a Samsung Item is ignored for an Apple offer (falls through to seed Apple)
  const hintConflictDb = createMatcherDb({
    itemsById: {
      'item-samsung-buds': {
        id: 'item-samsung-buds',
        item_key: 'samsung:galaxy-buds3-pro',
        category_id: 'cat-earbuds',
        brand: 'Samsung',
      },
    },
    variantsByItem: {
      'item-samsung-buds': [
        {
          id: 'master-samsung-buds',
          variant_key: 'unknown',
          variant_name: null,
          sort_order: null,
          status: 'published',
        },
      ],
    },
  });
  const hintConflictRes = await new EntityMatcher(hintConflictDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(makeCandidate({ brand: 'Apple' }), undefined, undefined, {
    itemIdHint: 'item-samsung-buds',
  });
  assert.equal(hintConflictRes.isNew, true);
  assert.notEqual(hintConflictRes.itemId, 'item-samsung-buds');

  // itemIdHint pointing to a DJI Item succeeds for a "Khác" offer
  const hintKhacDb = createMatcherDb({
    itemsById: {
      'item-dji-osmo': {
        id: 'item-dji-osmo',
        item_key: 'dji:osmo-action-4',
        category_id: 'cat-cameras',
        brand: 'DJI',
      },
    },
    variantsByItem: {
      'item-dji-osmo': [
        {
          id: 'master-dji-osmo',
          variant_key: 'unknown',
          variant_name: null,
          sort_order: null,
          status: 'published',
        },
      ],
    },
  });
  const hintKhacRes = await new EntityMatcher(hintKhacDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(
    makeCandidate({
      brand: 'Khác',
      model_key: 'khac:osmo-action-4:unknown',
      category_slug: 'cameras',
    }),
    undefined,
    undefined,
    { itemIdHint: 'item-dji-osmo' }
  );
  assert.equal(hintKhacRes.itemId, 'item-dji-osmo');
  assert.equal(hintKhacRes.masterId, 'master-dji-osmo');

  // itemIdHint pointing to a Xiaomi Item succeeds for a "Redmi" offer (brand family)
  const hintAliasDb = createMatcherDb({
    itemsById: {
      'item-xiaomi-redmi': {
        id: 'item-xiaomi-redmi',
        item_key: 'xiaomi:redmi-buds-6',
        category_id: 'cat-earbuds',
        brand: 'Xiaomi',
      },
    },
    variantsByItem: {
      'item-xiaomi-redmi': [
        {
          id: 'master-redmi-buds-6',
          variant_key: 'unknown',
          variant_name: null,
          sort_order: null,
          status: 'published',
        },
      ],
    },
  });
  const hintAliasRes = await new EntityMatcher(hintAliasDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(
    makeCandidate({
      brand: 'Redmi',
      model: 'Redmi Buds 6',
      name: 'Redmi Buds 6',
      item_name: 'Redmi Buds 6',
      model_key: 'redmi:redmi-buds-6:unknown',
    }),
    undefined,
    undefined,
    { itemIdHint: 'item-xiaomi-redmi' }
  );
  assert.equal(hintAliasRes.itemId, 'item-xiaomi-redmi');
  assert.equal(hintAliasRes.masterId, 'master-redmi-buds-6');

  // Tier 2 fuzzy match_item (which has no brand column, only item_key) rejects samsung:* for Apple offer
  const fuzzyItemDb = createMatcherDb({
    matchItem: [
      {
        item_id: 'item-samsung-buds',
        item_key: 'samsung:galaxy-buds3-pro',
        name: 'Samsung Galaxy Buds3 Pro',
        similarity: 0.91,
      },
    ],
  });
  const fuzzyItemRes = await new EntityMatcher(fuzzyItemDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(makeCandidate({ brand: 'Apple' }));
  assert.equal(fuzzyItemRes.isNew, true);
  assert.equal(fuzzyItemRes.itemId, fuzzyItemDb.seededItemId);

  // Tier 2 fuzzy match_item with non-brand namespace key (place:*, bank:*, provider:*)
  // is NOT falsely rejected for branded place/bank/provider candidates
  const placeFuzzyDb = createMatcherDb({
    matchItem: [
      {
        item_id: 'item-place-acb',
        item_key: 'place:acb-quan-1',
        name: 'ACB Quan 1',
        similarity: 0.94,
      },
    ],
    variantsByItem: {
      'item-place-acb': [{ id: 'master-place-acb', variant_key: 'unknown', status: 'published' }],
    },
  });
  const placeFuzzyRes = await new EntityMatcher(placeFuzzyDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(
    makeCandidate({
      brand: 'ACB',
      model: 'Quan 1',
      name: 'ACB Quan 1',
      item_name: 'ACB Quan 1',
      model_key: 'place:acb-quan-1-branch:unknown',
      category_slug: 'bank-savings',
    })
  );
  assert.equal(placeFuzzyRes.itemId, 'item-place-acb');
  assert.equal(placeFuzzyRes.masterId, 'master-place-acb');
  assert.equal(placeFuzzyRes.isNew, false);

  // offerBrand option forwarded to EntityMatcher blocks foreign itemIdHint even when candidate.brand === 'Khác'
  const rawOfferBrandHintDb = createMatcherDb({
    itemsById: {
      'item-samsung-s25': {
        id: 'item-samsung-s25',
        item_key: 'samsung:galaxy-s25',
        category_id: 'cat-smartphones',
        brand: 'Samsung',
      },
    },
  });
  const rawOfferBrandHintRes = await new EntityMatcher(
    rawOfferBrandHintDb.client,
    passthroughEnricher,
    { itemModel: 'item' }
  ).resolveItemAndVariant(
    makeCandidate({
      brand: 'Khác',
      model: 'Model Z99',
      name: 'Model Z99 512GB',
      item_name: 'Model Z99',
      model_key: 'khac:model-z99:512gb',
      category_slug: 'smartphones',
      variant_key: '512gb',
      variant_known: true,
      variant_source: 'title',
    }),
    'cat-smartphones',
    'Điện thoại 512GB model Z99 chính hãng',
    { itemIdHint: 'item-samsung-s25', offerBrand: 'Apple' }
  );
  assert.notEqual(rawOfferBrandHintRes.itemId, 'item-samsung-s25');
  assert.equal(rawOfferBrandHintRes.isNew, true);

  // Tier 1 exact item_key with conflicting stored brand throws BrandMismatchError
  const tier1ItemConflictDb = createMatcherDb({
    itemsByKey: {
      'samsung:galaxy-buds3-pro': {
        id: 'item-samsung-buds',
        item_key: 'samsung:galaxy-buds3-pro',
        category_id: 'cat-earbuds',
        brand: 'Samsung',
      },
    },
  });
  await assert.rejects(
    new EntityMatcher(tier1ItemConflictDb.client, passthroughEnricher, {
      itemModel: 'item',
    }).resolveItemAndVariant(
      makeCandidate({
        brand: 'Apple',
        model_key: 'samsung:galaxy-buds3-pro:unknown',
      })
    ),
    (err: unknown) => err instanceof BrandMismatchError && err.code === 'BRAND_MISMATCH'
  );
});

test('#3676 ShopeeIngestionPipeline ignores conflicting masterIdHint, allows Khác/alias hints, and blocks mismatched kept/pre-upsert masters', async () => {
  const buildPipelineDb = (opts: {
    hintRow?: Row | null;
    storedRow?: Row | null;
    masterCategoryRow?: Row | null;
    masterCategoryById?: Record<string, Row | null>;
    itemsById?: Record<string, Row>;
    appleItem?: Row | null;
    appleVariant?: Row | null;
  }) => {
    const productUpserts: Row[] = [];
    const masterUpserts: Row[] = [];
    const refreshedMasters: string[] = [];
    const client = {
      from(table: string) {
        const makeQ = (op: string, payload?: Row, cols = '') => {
          const filters: Record<string, unknown> = {};
          const resolve = (): Result => {
            if (table === 'categories') {
              return {
                data: [
                  { id: 'cat-smartphones', slug: 'smartphones' },
                  { id: 'cat-earbuds', slug: 'earbuds' },
                  { id: 'cat-cameras', slug: 'cameras' },
                  { id: 'cat-supplements', slug: 'supplements' },
                ],
                error: null,
              };
            }
            if (table === 'merchants' && op === 'upsert') {
              return { data: { id: 'merchant-3676' }, error: null };
            }
            if (table === 'products' && op === 'select') {
              return { data: opts.storedRow ?? null, error: null };
            }
            if (table === 'products' && op === 'upsert') {
              if (payload) productUpserts.push(payload);
              return { data: { id: 'product-3676' }, error: null };
            }
            if (table === 'items' && op === 'select') {
              if (typeof filters.id === 'string' && opts.itemsById?.[filters.id]) {
                return { data: opts.itemsById[filters.id], error: null };
              }
              if (opts.appleItem && filters.item_key === opts.appleItem.item_key) {
                return { data: opts.appleItem, error: null };
              }
              return { data: null, error: null };
            }
            if (table === 'master_products' && op === 'select') {
              if (cols === 'category_id, brand') {
                if (
                  typeof filters.id === 'string' &&
                  opts.masterCategoryById &&
                  filters.id in opts.masterCategoryById
                ) {
                  return { data: opts.masterCategoryById[filters.id] ?? null, error: null };
                }
                return { data: opts.masterCategoryRow ?? null, error: null };
              }
              if (cols === 'id, item_id') {
                return {
                  data: opts.storedRow?.cluster_id
                    ? { id: opts.storedRow.cluster_id, item_id: opts.storedRow.item_id ?? null }
                    : null,
                  error: null,
                };
              }
              if (cols.includes('variant_key') && filters.item_id) {
                return { data: opts.appleVariant ? [opts.appleVariant] : [], error: null };
              }
              if (cols === 'item_id') {
                return { data: { item_id: 'item-seeded' }, error: null };
              }
              if (filters.id && opts.hintRow && filters.id === opts.hintRow.id) {
                return { data: opts.hintRow, error: null };
              }
              return { data: null, error: null };
            }
            if (table === 'master_products' && op === 'upsert') {
              if (payload) masterUpserts.push(payload);
              return { data: [{ id: 'master-seeded' }], error: null };
            }
            return { data: [], error: null };
          };
          const b: Record<string, unknown> = {};
          b.eq = (c: string, v: unknown) => {
            filters[c] = v;
            return b;
          };
          for (const m of ['neq', 'gt', 'gte', 'lte', 'lt', 'in', 'order', 'limit', 'is']) {
            b[m] = () => b;
          }
          b.select = (c: string) => makeQ(op, payload, c);
          b.maybeSingle = () => Promise.resolve(resolve());
          b.single = () => Promise.resolve(resolve());
          b.then = (res: (r: Result) => unknown, rej?: (e: unknown) => unknown) =>
            Promise.resolve(resolve()).then(res, rej);
          return b;
        };
        return {
          select: (cols: string) => makeQ('select', undefined, cols),
          upsert: (payload: Row) => makeQ('upsert', payload),
          insert: (payload: Row) => makeQ('insert', payload),
          update: (payload: Row) => makeQ('update', payload),
        };
      },
      rpc(fn: string, args: Row) {
        if (fn === 'refresh_master_market_stats' && typeof args.p_master_id === 'string') {
          refreshedMasters.push(args.p_master_id);
        }
        if (fn === 'record_price_observation') {
          return Promise.resolve({ data: 'inserted', error: null });
        }
        return Promise.resolve({ data: [], error: null });
      },
    } as unknown as RateSupabaseClient;
    return { client, productUpserts, masterUpserts, refreshedMasters };
  };

  // 1. Apple offer hinted to a Samsung master: hint is ignored, matched to Apple master, Samsung stats refreshed
  {
    const db = buildPipelineDb({
      hintRow: {
        id: 'master-samsung-buds3',
        brand: 'Samsung',
        item_id: 'item-samsung-buds3',
        variant_key: 'unknown',
        status: 'published',
        specifications: { multimedia: { audio_features: 'ANC' } },
      },
      appleItem: {
        id: 'item-apple-16pm',
        item_key: 'apple:iphone-16-pro-max',
        category_id: 'cat-smartphones',
        brand: 'Apple',
      },
      appleVariant: {
        id: 'master-apple-16pm-256',
        variant_key: '256gb',
        variant_name: '256GB',
        sort_order: 1,
        status: 'published',
      },
      masterCategoryRow: { category_id: 'cat-smartphones', brand: 'Apple' },
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: db.client, apiKey: '' });
    const res = await pipeline.ingestProduct(makeScrapedProduct(), undefined, {
      pricesOnly: true,
      masterIdHint: 'master-samsung-buds3',
      itemIdHint: 'item-samsung-buds3',
    });
    assert.equal(res.masterId, 'master-apple-16pm-256');
    assert.equal(db.productUpserts[0]?.cluster_id, 'master-apple-16pm-256');
    assert.equal(db.productUpserts[0]?.brand, 'Apple');
    assert.deepEqual(db.refreshedMasters, ['master-apple-16pm-256', 'master-samsung-buds3']);
  }

  // 2. Titleless offer whose structured brand is "Apple" hinted to Samsung master is NOT linked to Samsung
  {
    const db = buildPipelineDb({
      hintRow: {
        id: 'master-samsung-buds3',
        brand: 'Samsung',
        item_id: 'item-samsung-buds3',
        variant_key: 'unknown',
        status: 'published',
        specifications: { multimedia: { audio_features: 'ANC' } },
      },
      masterCategoryRow: { category_id: 'cat-earbuds', brand: 'Samsung' },
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: db.client, apiKey: '' });
    const res = await pipeline.ingestProduct(
      makeScrapedProduct({
        title: 'Tai nghe Bluetooth true wireless pro model Z99',
        brand: 'Apple',
      }),
      undefined,
      { pricesOnly: true, masterIdHint: 'master-samsung-buds3' }
    );
    assert.notEqual(res.masterId, 'master-samsung-buds3');
    assert.equal(db.productUpserts[0]?.cluster_id, 'master-seeded');
  }

  // 3. Brand-less title (candidate.brand === "Khác") with unknown/generic/retailer raw brand passes DJI hint and backfills listingBrand to "DJI"
  for (const rawBrand of [
    'Khác',
    'Other',
    'Unknown',
    'No Brand',
    'OEM',
    'Tiki Trading',
    'Viettel Store',
    'Gear VN',
    'Official Store',
    'Pharmacity',
    undefined,
  ]) {
    const db = buildPipelineDb({
      hintRow: {
        id: 'master-dji-osmo',
        brand: 'DJI',
        item_id: 'item-dji-osmo',
        variant_key: 'unknown',
        status: 'published',
        specifications: { camera: { main_camera: '4K' } },
      },
      masterCategoryRow: { category_id: 'cat-cameras', brand: 'DJI' },
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: db.client, apiKey: '' });
    const res = await pipeline.ingestProduct(
      makeScrapedProduct({
        title: 'Camera hành trình 4K chống rung mẫu AC003',
        brand: rawBrand,
      }),
      undefined,
      { pricesOnly: true, masterIdHint: 'master-dji-osmo' }
    );
    assert.equal(res.masterId, 'master-dji-osmo', `Failed for rawBrand=${String(rawBrand)}`);
    assert.equal(
      db.productUpserts[0]?.brand,
      'DJI',
      `Expected DJI backfill for rawBrand=${String(rawBrand)}`
    );
  }

  // 4. Live-DB brand alias pair ("NOW Foods" offer vs "NOW" master) passes cleanly
  {
    const db = buildPipelineDb({
      hintRow: {
        id: 'master-now-lysine',
        brand: 'NOW',
        item_id: 'item-now-lysine',
        variant_key: 'unknown',
        status: 'published',
        specifications: { custom_fields: { dosage: '1000mg' } },
      },
      masterCategoryRow: { category_id: 'cat-supplements', brand: 'NOW' },
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: db.client, apiKey: '' });
    const res = await pipeline.ingestProduct(
      makeScrapedProduct({
        platform: 'tiki',
        title: 'Viên Uống NOW FOODS L-Lysine 1000mg Lọ 100 Viên',
        brand: 'NOW Foods',
        priceMin: 580_000,
        priceMax: 580_000,
      }),
      undefined,
      { pricesOnly: true, masterIdHint: 'master-now-lysine' }
    );
    assert.equal(res.masterId, 'master-now-lysine');
    assert.equal(db.productUpserts.length, 1);
  }

  // 5. Repurposed listing with manual kept stored cluster_id pointing to Samsung rejects unseen Apple offer
  // BEFORE EntityMatcher runs: 0 master_products upserts, 0 products upserts, 0 'master' progress reports
  {
    const db = buildPipelineDb({
      storedRow: {
        cluster_id: 'master-samsung-buds3',
        variant_source: 'manual',
        item_id: 'item-samsung-buds3',
      },
      masterCategoryRow: { category_id: 'cat-earbuds', brand: 'Samsung' },
    });
    const reportedStages: string[] = [];
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: db.client, apiKey: '' });
    await assert.rejects(
      pipeline.ingestProduct(
        makeScrapedProduct(),
        async stage => {
          reportedStages.push(stage);
        },
        { pricesOnly: true }
      ),
      (err: unknown) => err instanceof BrandMismatchError && err.code === 'BRAND_MISMATCH'
    );
    assert.equal(db.masterUpserts.length, 0, 'manual brand mismatch must not orphan a new master');
    assert.equal(db.productUpserts.length, 0, 'kept mismatched master must write no product row');
    assert.ok(
      !reportedStages.includes('master'),
      'master stage must not fire before brand guard passes'
    );
  }

  // 6. Repurposed listing with non-manual ('title') stored link to Samsung + conflicting masterIdHint
  // and bare Apple title: keepStored does NOT snap back to Samsung; listing moves cleanly to Apple
  {
    const db = buildPipelineDb({
      hintRow: {
        id: 'master-samsung-buds3',
        brand: 'Samsung',
        item_id: 'item-samsung-buds3',
        variant_key: 'unknown',
        status: 'published',
        specifications: { multimedia: { audio_features: 'ANC' } },
      },
      storedRow: {
        cluster_id: 'master-samsung-buds3',
        variant_source: 'title',
        item_id: 'item-samsung-buds3',
      },
      appleItem: {
        id: 'item-apple-airpods',
        item_key: 'apple:airpods-pro-2',
        category_id: 'cat-earbuds',
        brand: 'Apple',
      },
      appleVariant: {
        id: 'master-apple-airpods-2',
        variant_key: 'unknown',
        variant_name: null,
        sort_order: 1,
        status: 'published',
      },
      masterCategoryById: {
        'master-samsung-buds3': { category_id: 'cat-earbuds', brand: 'Samsung' },
        'master-apple-airpods-2': { category_id: 'cat-earbuds', brand: 'Apple' },
      },
    });
    const pipeline = new ShopeeIngestionPipeline({ supabaseClient: db.client, apiKey: '' });
    const res = await pipeline.ingestProduct(
      makeScrapedProduct({
        title: 'Tai nghe Apple AirPods Pro 2 chính hãng VN/A',
        brand: 'Apple',
      }),
      undefined,
      { pricesOnly: true, masterIdHint: 'master-samsung-buds3' }
    );
    assert.equal(res.masterId, 'master-apple-airpods-2');
    assert.equal(db.productUpserts[0]?.cluster_id, 'master-apple-airpods-2');
    assert.deepEqual(db.refreshedMasters, ['master-apple-airpods-2', 'master-samsung-buds3']);
  }

  // 7. Brand-less title (candidate.brand === "Khác") + structured product.brand === "Apple"
  // with foreign itemIdHint (item-samsung-s25) in BOTH `item` and `nullable_variant` modes:
  // EntityMatcher receives offerBrand='Apple' and ignores the conflicting Samsung itemIdHint
  for (const mode of ['item', 'nullable_variant'] as const) {
    const db = buildPipelineDb({
      itemsById: {
        'item-samsung-s25': {
          id: 'item-samsung-s25',
          item_key: 'samsung:galaxy-s25',
          category_id: 'cat-smartphones',
          brand: 'Samsung',
        },
      },
    });
    const pipeline = new ShopeeIngestionPipeline({
      supabaseClient: db.client,
      apiKey: '',
      itemModel: mode,
    });
    const res = await pipeline.ingestProduct(
      makeScrapedProduct({
        title: 'Điện thoại thông minh 512GB model Z99 chính hãng',
        brand: 'Apple',
      }),
      undefined,
      { pricesOnly: true, itemIdHint: 'item-samsung-s25' }
    );
    assert.notEqual(
      res.itemId,
      'item-samsung-s25',
      `Must not bind Apple offer to Samsung Item (${mode})`
    );
    assert.notEqual(db.productUpserts[0]?.item_id, 'item-samsung-s25', mode);
  }
});
