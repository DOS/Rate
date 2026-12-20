import assert from 'node:assert/strict';
import { assertLinearTime, REDOS_LINEAR_OPTIONS, shrink } from './timing.js';
import test from 'node:test';
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import { EntityMatcher } from '../entity-matcher.js';
import {
  detectFuzzyIdentityConflict,
  extractAirConditionerCapacityHp,
  extractExplicitScreenSizeInches,
  extractModelCodeTokens,
  stripGiftSuffix,
} from '../model-code-conflict.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { RateSupabaseClient, ShopeeProduct } from '../types.js';

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string; code?: string } | null };

interface DbCall {
  table: string;
  op: 'select' | 'upsert' | 'insert' | 'update' | 'rpc';
  payload?: Row;
}

const normalizer = new ProductNormalizer();

const passthroughEnricher = {
  enrichCandidate: async <T>(candidate: T) => candidate,
} as unknown as AiSpecEnricher;

function createListing(title: string, categorySlug?: string): ShopeeProduct {
  return {
    itemId: 'item-900001',
    shopId: 'shop-888',
    title,
    priceMin: 12_990_000,
    priceMax: 12_990_000,
    priceBeforeDiscount: 12_990_000,
    currency: 'VND',
    historicalSold: 10,
    stock: 3,
    ratingStar: 4.8,
    ratingCount: 10,
    images: ['https://rate.vn/img/test.jpg'],
    models: [{ modelId: 'm-1', name: 'Standard', price: 12_990_000, stock: 3 }],
    attributes: [],
    shop: {
      shopId: 'shop-888',
      name: 'Official Store',
      isMall: true,
      ratingStar: 4.8,
      followerCount: 1000,
      location: 'Ha Noi',
    },
    reviews: [],
    url: 'https://shopee.vn/product/shop-888/item-900001',
    ...(categorySlug ? { categorySlug } : {}),
  };
}

function createFakeDb(opts: { matchItem?: Row[]; matchMaster?: Row[]; variants?: Row[] }) {
  const calls: DbCall[] = [];
  const seededId = 'seeded-master-new';
  const seededItemId = 'seeded-item-new';

  const run = (call: DbCall): Result => {
    if (call.table === 'match_item' && call.op === 'rpc') {
      return { data: opts.matchItem ?? [], error: null };
    }
    if (call.table === 'match_master_product' && call.op === 'rpc') {
      return { data: opts.matchMaster ?? [], error: null };
    }
    if (call.table === 'items' && call.op === 'select') {
      return { data: null, error: null };
    }
    if (call.table === 'master_products' && call.op === 'select') {
      const cols = String((call.payload as Row | undefined)?.cols ?? '');
      if (cols.includes('variant_key')) {
        return { data: opts.variants ?? [], error: null };
      }
      if (cols.includes('item_id')) {
        return { data: { item_id: seededItemId }, error: null };
      }
      return { data: null, error: null };
    }
    if (call.table === 'master_products' && call.op === 'upsert') {
      return { data: [{ id: seededId }], error: null };
    }
    return { data: [], error: null };
  };

  const makeBuilder = (call: DbCall, selectCols = '') => {
    let cols = selectCols;
    const b: Record<string, unknown> = {};
    for (const m of ['eq', 'neq', 'gt', 'gte', 'lte', 'lt', 'in', 'order', 'limit', 'is']) {
      b[m] = () => b;
    }
    b.select = (c: string) => {
      cols = c;
      call.payload = { ...(call.payload ?? {}), cols };
      return b;
    };
    b.maybeSingle = () => {
      if (call.table === 'master_products' && call.op === 'select' && cols.includes('item_id')) {
        return Promise.resolve({ data: { item_id: seededItemId }, error: null });
      }
      return Promise.resolve(run(call));
    };
    b.single = () => Promise.resolve(run(call));
    b.then = (resolve: (r: Result) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(run(call)).then(resolve, reject);
    return b;
  };

  const client = {
    from(table: string) {
      const start = (op: DbCall['op'], payload?: Row, cols = '') => {
        const call: DbCall = { table, op, ...(payload ? { payload } : {}) };
        calls.push(call);
        return makeBuilder(call, cols);
      };
      return {
        select: (cols: string) => start('select', { cols }, cols),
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

  return { client, calls };
}

test('detectFuzzyIdentityConflict rejects conflicting model codes and screen sizes', () => {
  const conflictPairs: Array<[string, string, 'screen_size' | 'model_code']> = [
    ['Smart Tivi Samsung 4K UA55M8XHA', 'Smart Tivi Samsung 4K UA65M8XHA', 'screen_size'],
    ['Dell UltraSharp U2424H', 'Dell UltraSharp U2724D', 'model_code'],
    ['Smart Tivi LG 55UT7002XG', 'Smart Tivi LG 65UT7002XG', 'screen_size'],
    ['Sharp FP-J30E-A', 'Sharp FP-J40E-W', 'model_code'],
    ['Samsung Q60D QA55Q60D', 'Samsung Q60D QA65Q60D', 'screen_size'],
    ['Dieu hoa Daikin FTKB25YVMV', 'Dieu hoa Daikin FTKB35YVMV', 'model_code'],
    ['Tai nghe Sony WH-1000XM4', 'Tai nghe Sony WH-1000XM5', 'model_code'],
    ['Samsung Galaxy S24 Ultra', 'Samsung Galaxy S25 Ultra', 'model_code'],
    ['Apple MacBook Air 13 inch M3', 'Apple MacBook Air 15 inch M3', 'screen_size'],
    ['Man hinh Dell U2724D', 'Man hinh Dell U2724DE', 'model_code'],
  ];

  for (const [titleA, titleB, expectedKind] of conflictPairs) {
    const conflict = detectFuzzyIdentityConflict({ title: titleA }, { name: titleB });
    assert.ok(conflict, `Expected conflict between "${titleA}" and "${titleB}"`);
    assert.equal(
      conflict.kind,
      expectedKind,
      `Expected ${expectedKind} for "${titleA}" vs "${titleB}"`
    );
  }

  // Also test series match + distinct SKU skeleton when TV screen-size rule does not trigger
  const skeletonConflict = detectFuzzyIdentityConflict(
    { title: 'May loc khong khi Series K20 K20-E30' },
    { name: 'May loc khong khi Series K20 K20-E50' }
  );
  assert.equal(skeletonConflict?.kind, 'model_code');

  // Key fallback with hyphenated Sharp TV codes (`sharp:2t-c32bd1x` vs `sharp:2t-c42bd1x`)
  const sharpKeyConflict = detectFuzzyIdentityConflict(
    { title: 'Tivi Sharp 2T-C32BD1X', categorySlug: 'tvs' },
    { name: 'Tivi Sharp', key: 'sharp:2t-c42bd1x' }
  );
  assert.equal(sharpKeyConflict?.kind, 'screen_size');
});

test('detectFuzzyIdentityConflict preserves legitimate fuzzy matches and noise tokens', () => {
  const compatiblePairs: Array<
    [{ title: string; model?: string; categorySlug?: string }, { name?: string; key?: string }]
  > = [
    [{ title: 'Samsung UA55M8XHA' }, { name: 'Smart TV Samsung 55 inch 4K UA55M8XHA' }],
    [{ title: 'Samsung UA55M8XHA' }, { name: 'Samsung UA55M8XHAXXV' }],
    [{ title: 'Samsung QA55Q60D' }, { name: 'Samsung QA55Q60DAKXXV' }],
    [{ title: 'LG 55QNED80' }, { name: 'LG 55QNED80TSA' }],
    [{ title: 'Sharp FP-J30E-A' }, { name: 'Sharp FP-J30E-W' }],
    [{ title: 'Sharp FP-J30E-A' }, { name: 'Sharp FP-J30E-BK' }],
    [{ title: 'Sony KD-55X80L' }, { name: 'Sony KD-55X80L-VN3' }],
    [{ title: 'Aqua AQR-IG525EM' }, { name: 'Aqua AQR-IG525EM-GB' }],
    [{ title: 'Samsung Galaxy S25 Ultra 5G' }, { name: 'Galaxy S25 Ultra' }],
    [{ title: 'Samsung Galaxy S25 Ultra' }, { name: 'Samsung Galaxy S25 Ultra SM-S938B' }],
    [{ title: 'Apple iPhone 17 Pro 256GB VN/A' }, { name: 'iPhone 17 Pro 256GB' }],
    [{ title: 'Apple Watch Series 10 42mm' }, { name: 'Apple Watch Series 10 42mm MWWF3' }],
    [
      { title: 'Laptop Dell Inspiron 15.6 inch Windows 11 24H2', categorySlug: 'laptops' },
      { name: 'Laptop Dell Inspiron 15.6 inch' },
    ],
    [{ title: 'Vitamin D3 K2 MK7' }, { name: 'Vitamin D3K2' }],
    [{ title: 'Sua bot 800gr 6HMO 2FL AbbottSimilac1' }, { name: 'Sua bot 800gr AbbottSimilac1' }],
    [
      { title: 'Samsung Galaxy S24 Ultra', model: 'Galaxy S24 Ultra' },
      { name: 'x', key: 'samsung:galaxy-s24-ultra' },
    ],
    [{ title: 'Asus Zenbook S 14 UX5406AA-SU348W' }, { name: 'Asus Zenbook S 14' }],
  ];

  for (const [cand, match] of compatiblePairs) {
    const conflict = detectFuzzyIdentityConflict(cand, match);
    assert.equal(
      conflict,
      null,
      `Did not expect conflict for "${cand.title}" vs "${match.name ?? ''}" (${match.key ?? ''}), got ${JSON.stringify(conflict)}`
    );
  }
});

test('extractExplicitScreenSizeInches and extractModelCodeTokens ignore non-model units and huge inputs', () => {
  assert.equal(extractExplicitScreenSizeInches('Samsung UA55M8XHA'), 55);
  assert.equal(extractExplicitScreenSizeInches('MacBook Air 15.6 inch M3'), 15.6);
  assert.equal(
    extractExplicitScreenSizeInches('Laptop Dell Inspiron 15.6 inch Windows 11 24H2'),
    15.6
  );
  assert.equal(
    extractExplicitScreenSizeInches('Laptop Dell Inspiron Windows 11 24H2', {
      categorySlug: 'laptops',
    }),
    null
  );
  assert.equal(extractExplicitScreenSizeInches('Dell 27" QHD'), 27);
  assert.equal(extractExplicitScreenSizeInches('Built in Vietnam 24gb'), null);

  assert.deepEqual(
    extractModelCodeTokens(
      'Wi-Fi 6 4K-UHD USB3.2 PCIe4.0 NVMe1.4 10bit Gen12 800gr 6HMO 2FL D3K2 MK7 12GB/256GB 120Hz VN/A 2026 Dell U2724D'
    ),
    ['u2724d']
  );

  // Noise-only match.name still falls back to match.key
  const keyFallbackConflict = detectFuzzyIdentityConflict(
    { title: 'Man hinh Dell U2424H' },
    { name: 'Man hinh Dell USB3.2 Gen12 10bit', key: 'dell:u2724d' }
  );
  assert.equal(keyFallbackConflict?.kind, 'model_code');

  assertLinearTime(
    'Token extraction on adversarial inputs',
    count => {
      const tokens = `Samsung ${'a'.repeat(count)}-${'1'.repeat(count)}`;
      const inches = `Dell ${' '.repeat(count)} inch`;
      return () => {
        extractModelCodeTokens(tokens);
        extractExplicitScreenSizeInches(inches);
      };
    },
    50_000,
    REDOS_LINEAR_OPTIONS
  );
  // The extractors cut their input at 2000 characters: a second check at the cut keeps a
  // quadratic pass after it visible.
  assertLinearTime(
    'Token extraction at the input cut',
    count => {
      const tokens = `Samsung ${'a'.repeat(count / 2)}-${'1'.repeat(count / 2)}`;
      const inches = `Dell ${' '.repeat(count)} inch`;
      return () => {
        extractModelCodeTokens(tokens);
        extractExplicitScreenSizeInches(inches);
      };
    },
    2_000,
    REDOS_LINEAR_OPTIONS
  );
});

test('EntityMatcher.resolveItemAndVariant rejects UA65M8XHA when matching UA55M8XHA and picks compatible fallback', async () => {
  const candidate = normalizer.normalize(
    createListing('Smart Tivi Samsung Crystal UHD 4K 55 inch UA55M8XHA')
  );

  // Only UA65M8XHA returned -> rejected -> seeds new Item under candidate own key
  const conflictOnlyDb = createFakeDb({
    matchItem: [
      {
        item_id: 'item-ua65',
        item_key: 'samsung:ua65m8xha',
        name: 'Samsung UA65M8XHA',
        similarity: 0.88,
      },
    ],
  });
  const conflictRes = await new EntityMatcher(conflictOnlyDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(candidate);
  assert.equal(conflictRes.isNew, true);
  assert.equal(conflictRes.itemId, 'seeded-item-new');
  const seededUpsert = conflictOnlyDb.calls.find(
    c => c.table === 'master_products' && c.op === 'upsert'
  );
  assert.equal(seededUpsert?.payload?.status, 'draft');

  // If UA65M8XHA is #1 (0.88) and compatible UA55M8XHA is #2 (0.76), matcher skips #1 and takes #2
  const fallbackDb = createFakeDb({
    matchItem: [
      {
        item_id: 'item-ua65',
        item_key: 'samsung:ua65m8xha',
        name: 'Samsung UA65M8XHA',
        similarity: 0.88,
      },
      {
        item_id: 'item-ua55',
        item_key: 'samsung:ua55m8xha',
        name: 'Smart TV Samsung 55 inch 4K UA55M8XHA',
        similarity: 0.76,
      },
    ],
    variants: [{ id: 'master-ua55', variant_key: 'unknown', status: 'published' }],
  });

  const fallbackRes = await new EntityMatcher(fallbackDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(candidate);
  assert.equal(fallbackRes.itemId, 'item-ua55');
  assert.equal(fallbackRes.masterId, 'master-ua55');
  assert.equal(fallbackRes.isNew, false);
});

test('EntityMatcher.resolveOrCreateMasterProduct rejects conflicting Tier 2 master match', async () => {
  const candidate = normalizer.normalize(createListing('Samsung UA55M8XHA'));
  const db = createFakeDb({
    matchMaster: [
      {
        master_id: 'master-ua65',
        name: 'Samsung UA65M8XHA',
        model_key: 'samsung:ua65m8xha:unknown',
        similarity: 0.88,
      },
    ],
  });

  const res = await new EntityMatcher(db.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveOrCreateMasterProduct(candidate);
  assert.equal(res.isNew, true);
  assert.notEqual(res.masterId, 'master-ua65');

  // Normalized monitor title strips "inch"; forwarding rawTitle still blocks 24 inch vs 27 inch
  const monitorTitle = 'Man hinh Dell 24 inch FHD';
  const monitorCandidate = normalizer.normalize(createListing(monitorTitle));
  const monitorDb = createFakeDb({
    matchItem: [
      {
        item_id: 'item-dell-27',
        item_key: 'dell:27-fhd',
        name: 'Dell 27 inch FHD',
        similarity: 0.85,
      },
    ],
  });
  const monitorRes = await new EntityMatcher(monitorDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(monitorCandidate, undefined, monitorTitle);
  assert.equal(monitorRes.isNew, true);
  assert.notEqual(monitorRes.itemId, 'item-dell-27');
});

test('DOS/Rate#2618: stripGiftSuffix keeps Vietnamese parity and stays linear on 50k inputs', () => {
  const parityCases: ReadonlyArray<readonly [string, string]> = [
    ['Smart Tivi Samsung 55 inch quà tặng loa', 'Smart Tivi Samsung 55 inch'],
    ['Smart Tivi Samsung 55 inch Quà  Tặng 65 inch', 'Smart Tivi Samsung 55 inch'],
    ['Tivi LG 55 inch kèm điều khiển', 'Tivi LG 55 inch'],
    ['Tivi LG 55 inch KÈM 65 inch', 'Tivi LG 55 inch'],
    ['Tivi Sony 55 inch tặng kèm bao da', 'Tivi Sony 55 inch'],
    ['Tivi Sony 55 inch   TẶNG   kèm loa', 'Tivi Sony 55 inch'],
    ['Tivi Sony 55 inch quà tặng, cáp nguồn', 'Tivi Sony 55 inch'],
    ['Tivi Sony 55 inch quà tặng: tai nghe', 'Tivi Sony 55 inch'],
    ['Tivi Sony 55 inch tặng!', 'Tivi Sony 55 inch'],
    ['Tivi Sony 55 inch kèm.', 'Tivi Sony 55 inch'],
    ['tặng tai nghe 55 inch', 'tặng tai nghe 55 inch'],
    ['   quà tặng 55 inch', '   quà tặng 55 inch'],
    ['Smart Tivi Samsung 55 inch tặngđ', 'Smart Tivi Samsung 55 inch tặngđ'],
    ['Smart Tivi Samsung 55 inch tặnga', 'Smart Tivi Samsung 55 inch tặnga'],
    ['Smart Tivi Samsung 55 inch kèm1', 'Smart Tivi Samsung 55 inch kèm1'],
  ];
  for (const [input, expected] of parityCases) {
    assert.equal(stripGiftSuffix(input), expected);
  }

  // Gift suffix in rawTitle must not trigger false screen-size conflict on the gift item
  assert.equal(
    detectFuzzyIdentityConflict(
      {
        title: 'Smart Tivi Samsung',
        rawTitle: 'Smart Tivi Samsung UA55M8XHA tặng loa 65 inch',
      },
      { name: 'Smart Tivi Samsung UA55M8XHA' }
    ),
    null
  );

  const adversarialInputs = [
    `${' '.repeat(50_000)}x`,
    `quà${' '.repeat(50_000)}x`,
    `a quà${' '.repeat(50_000)}x`,
    `${' tặnga'.repeat(10_000)}`,
  ];
  const conflictOf = (rawTitle: string) =>
    detectFuzzyIdentityConflict(
      { title: 'Smart Tivi Samsung UA55M8XHA', rawTitle },
      { name: 'Smart Tivi Samsung UA55M8XHA' }
    );
  for (const input of adversarialInputs) {
    assert.equal(stripGiftSuffix(input), input.slice(0, 2000));
    assert.equal(conflictOf(input), null);
    // DOS/Rate#3510: judged by growth (the input shrinks with count), not a millisecond budget.
    for (const [label, run] of [
      ['stripGiftSuffix', stripGiftSuffix],
      ['detectFuzzyIdentityConflict', conflictOf],
    ] as const) {
      assertLinearTime(
        `${label} on ${input.length} chars`,
        count => {
          const shrunk = shrink(input, count, 50_000);
          return () => run(shrunk);
        },
        50_000,
        REDOS_LINEAR_OPTIONS
      );
      // The helpers cut their input at 2000 characters: a second check at the cut.
      assertLinearTime(
        `${label} at the input cut`,
        count => {
          const cut = input.slice(0, count);
          return () => run(cut);
        },
        2_000,
        REDOS_LINEAR_OPTIONS
      );
    }
  }
});

test('DOS/Rate#3493: hyphenated numeric-body SKUs (RAP-3001 vs RAP-3002D) detect conflicts cleanly', () => {
  assert.deepEqual(extractModelCodeTokens('Máy lọc không khí 2 mặt ROLER RAP-3001'), ['rap3001']);
  assert.deepEqual(extractModelCodeTokens('Máy lọc không khí 2 mặt ROLER RAP-3002D'), ['rap3002d']);
  assert.deepEqual(extractModelCodeTokens('ROLER RAP-3001-W'), ['rap3001']);
  assert.deepEqual(extractModelCodeTokens('ROLER RAP-3001-WH'), ['rap3001']);
  assert.deepEqual(extractModelCodeTokens('ROLER RAP-3001-BK'), ['rap3001']);
  assert.deepEqual(extractModelCodeTokens('ROLER RAP-3001-VN3'), ['rap3001']);
  assert.deepEqual(extractModelCodeTokens('Máy làm mát Koolman KM-4500'), ['km4500']);
  assert.deepEqual(extractModelCodeTokens('Máy tiệt trùng Moaz BéBé MB-002'), ['mb002']);

  const numericSkuConflicts: ReadonlyArray<readonly [string, string]> = [
    ['Máy lọc không khí 2 mặt ROLER RAP-3001', 'Máy lọc không khí 2 mặt ROLER RAP-3002D'],
    ['Máy lọc không khí 2 mặt ROLER RAP-3002D', 'Máy lọc không khí 2 mặt ROLER RAP-3001'],
    ['Máy lọc không khí ROLER RAP-3001-WH', 'Máy lọc không khí ROLER RAP-3002D'],
    ['Máy lọc không khí ROLER RAP-3001', 'Máy lọc không khí ROLER RAP-3001D'],
    ['Máy giặt sấy mini DOUX DX-1335', 'Máy giặt sấy mini DOUX DX-1336'],
    ['Brother TN-1010 Toner', 'Brother TN-2060 Toner'],
    ['Brother TN-2060 Toner', 'Brother TN-2385 Toner'],
    ['Máy in Brother DCP-1511', 'Máy in Brother DCP-1514'],
    ['Nồi chiên không dầu Philips HD-9200', 'Nồi chiên không dầu Philips HD-9270'],
    ['Nồi chiên không dầu Sunhouse SHD-7720', 'Nồi chiên không dầu Sunhouse SHD-7721'],
    ['Máy hút bụi Panasonic MC-3300', 'Máy hút bụi Panasonic MC-3310'],
    // 3-part tokens whose 3rd part is itself a model code keep falling through to per-part extraction
    ['Laptop Zen-500-G14', 'Laptop Zen-500-G16'],
    ['Laptop Kat-150-B13V', 'Laptop Kat-150-B12V'],
  ];

  for (const [titleA, titleB] of numericSkuConflicts) {
    const conflict = detectFuzzyIdentityConflict({ title: titleA }, { name: titleB });
    assert.equal(
      conflict?.kind,
      'model_code',
      `Expected model_code conflict for "${titleA}" vs "${titleB}"`
    );
  }

  // Key fallback when match.name carries no model code
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Máy lọc không khí 2 mặt ROLER RAP-3001' },
      { name: 'Roler Air Purifier', key: 'roler:rap-3002d:unknown' }
    )?.kind,
    'model_code'
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Máy lọc không khí 2 mặt ROLER RAP-3002D' },
      { name: 'Roler Air Purifier', key: 'roler:rap-3001:unknown' }
    )?.kind,
    'model_code'
  );

  // Compatible hyphenated / unhyphenated / color-and-region variants stay compatible
  const compatibleNumericPairs: ReadonlyArray<readonly [string, string]> = [
    ['Máy lọc không khí ROLER RAP-3001', 'Roler RAP3001'],
    ['Máy lọc không khí ROLER RAP-3001', 'Roler RAP-3001-W'],
    ['Máy lọc không khí ROLER RAP-3001', 'Roler RAP-3001-WH'],
    ['Máy lọc không khí ROLER RAP-3001', 'Roler RAP-3001-BK'],
    ['Máy lọc không khí ROLER RAP-3001', 'Roler RAP-3001-VN'],
    ['Máy lọc không khí ROLER RAP-3001', 'Roler RAP-3001-VN3'],
    ['Microsoft LifeCam HD-3000', 'Webcam Microsoft LifeCam HD3000'],
  ];
  for (const [titleA, titleB] of compatibleNumericPairs) {
    assert.equal(
      detectFuzzyIdentityConflict({ title: titleA }, { name: titleB }),
      null,
      `Did not expect conflict for "${titleA}" vs "${titleB}"`
    );
  }
});

test('DOS/Rate#3493: non-SKU hyphenated specs, units, tiers, packaging, and years never emit model codes', () => {
  const nonSkuInputs = [
    // Units, specs, sizes, resolutions, memory, storage, energy, currency
    'inch-55',
    'ram-16',
    'ram-512',
    'rom-256',
    'ssd-512',
    'hdd-1000',
    'gb-256',
    'tb-2',
    'ddr-5',
    'usb-4',
    'usb-300',
    'wi-fi',
    'wi-fi-6',
    'hdr-400',
    'hdr-1000',
    'hd-480',
    'hd-720',
    'hd-720-p',
    'hd-1080',
    'hd-1080-p',
    'hd-1080-tv',
    'hd-1080-led',
    'hd-1080-pro',
    'hd-1080-cam',
    'hd-1080-60hz',
    'hd-1440-p',
    'hd-2160-p',
    'full-hd-1080',
    'spf-50',
    'spf-100',
    'uv-400',
    'iso-3200',
    'dpi-3200',
    'mah-5000',
    'btu-9000',
    'rpm-1200',
    'hz-144',
    'ip-68',
    'cat-6',
    'bt-5',
    'ups-1000-va',
    'psu-650-w',
    'vnd-500000',
    'usd-100',
    'eur-200',
    // Generations, tiers, packaging, Vietnamese words, places
    'gen-2',
    'gen-12',
    'gen-200',
    'pro-14',
    'pro-500',
    'air-15',
    'max-100',
    'pack-2',
    'pack-100',
    'set-100',
    'box-200',
    'so-3',
    'so-300',
    'hop-100',
    'goi-200',
    'tui-500',
    'lon-800',
    'tra-500-g',
    'bia-300-gsm',
    'bia-330-can',
    'oyo-619',
    // Vietnamese words with leading diacritics must not trim into bogus ASCII prefixes
    'Ống-100',
    'Đen-300',
    'Đun-1800',
    'Đai-300',
    'Ảnh-500',
    'Đèn100',
    // Calendar years (standalone and hyphenated)
    '2025',
    '2026',
    'tv-2025',
    'air-2024',
    'pro-2026',
    'rap-2025',
    'dx-2026',
    'the-1954',
    // Measurement tuples (<prefix>-<digits>-<unit> and combined <digits><unit>)
    'abc-500-ml',
    'abc-256-gb',
    'abc-5000-mah',
    'abc-9000-btu',
    'abc-144-hz',
    'abc-800-gr',
    'abc-3200-dpi',
    'abc-500-ppm',
    'abc-500-kwh',
    'abc-500-gram',
    'abc-500-watt',
    'abc-220-volt',
    'abc-1000-iu',
    'abc-500-kcal',
    'abc-100-vien',
    'abc-500-64gb',
    'abc-500-100w',
    'abc-500-60hz',
    'abc-500-500g',
    // Numeric ranges, single-letter prefixes, too-short/too-long digits, 4+ hyphen parts
    'abc-300-400',
    'a-3001',
    'ab-12',
    'ab-1234567',
    'rap-3001-a-vn',
  ];

  for (const token of nonSkuInputs) {
    assert.deepEqual(
      extractModelCodeTokens(token),
      [],
      `Expected "${token}" not to emit a model code`
    );
  }

  // Fuzzy comparisons carrying only these non-SKU hyphenated tokens must not falsely conflict
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Laptop Pro-14 Gen-2 RAM-512 SSD-256 Wi-Fi-6 2025' },
      { name: 'Laptop Pro-16 Gen-3 RAM-256 SSD-512 Wi-Fi-7 2026' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Kem chống nắng SPF-50 UV-400' },
      { name: 'Kem chống nắng SPF-100 Pack-2' }
    ),
    null
  );
});

test('DOS/Rate#3493: EntityMatcher rejects roler:rap-3002d when matching ROLER RAP-3001 and picks compatible fallback', async () => {
  const title = 'Máy lọc không khí 2 mặt ROLER RAP-3001';
  const candidate = normalizer.normalize(createListing(title, 'air-purifiers'));
  assert.equal(candidate.brand, 'Roler');
  assert.equal(candidate.slug, 'roler-rap-3001');

  const itemDb = createFakeDb({
    matchItem: [
      {
        item_id: 'item-roler-3002d',
        item_key: 'roler:rap-3002d',
        name: 'Roler RAP-3002D',
        similarity: 0.86,
      },
    ],
  });
  const itemRes = await new EntityMatcher(itemDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(candidate, undefined, title);
  assert.equal(itemRes.isNew, true);
  assert.notEqual(itemRes.itemId, 'item-roler-3002d');

  // If #1 is roler:rap-3002d (0.86) and #2 is compatible roler:rap-3001 (0.76), matcher picks #2
  const fallbackDb = createFakeDb({
    matchItem: [
      {
        item_id: 'item-roler-3002d',
        item_key: 'roler:rap-3002d',
        name: 'Roler RAP-3002D',
        similarity: 0.86,
      },
      {
        item_id: 'item-roler-3001',
        item_key: 'roler:rap-3001',
        name: 'Roler RAP-3001',
        similarity: 0.76,
      },
    ],
    variants: [{ id: 'master-roler-3001', variant_key: 'unknown', status: 'draft' }],
  });
  const fallbackRes = await new EntityMatcher(fallbackDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(candidate, undefined, title);
  assert.equal(fallbackRes.itemId, 'item-roler-3001');
  assert.equal(fallbackRes.masterId, 'master-roler-3001');
  assert.equal(fallbackRes.isNew, false);

  const masterDb = createFakeDb({
    matchMaster: [
      {
        master_id: 'master-roler-3002d',
        name: 'Roler RAP-3002D',
        model_key: 'roler:rap-3002d:unknown',
        similarity: 0.86,
      },
    ],
  });
  const masterRes = await new EntityMatcher(masterDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveOrCreateMasterProduct(candidate, undefined, title);
  assert.equal(masterRes.isNew, true);
  assert.notEqual(masterRes.masterId, 'master-roler-3002d');
});

test('DOS/Rate#3493: air-conditioner capacity extraction normalizes HP, BTU, K shorthand, and truncated decimal names', () => {
  // Explicit HP / ngua / BTU / K shorthand
  assert.equal(
    extractAirConditionerCapacityHp('Máy lạnh Mijia Pro Eco Star 1.0 HP Inverter 2025 (9K)'),
    1
  );
  assert.equal(
    extractAirConditionerCapacityHp('Máy lạnh Mijia Pro Eco Star 1.5 HP Inverter 2025 (12K)'),
    1.5
  );
  assert.equal(extractAirConditionerCapacityHp('Điều hòa Casper 1,5 ngựa Inverter'), 1.5);
  assert.equal(extractAirConditionerCapacityHp('Điều hoà Daikin 9.000 BTU 1 chiều'), 1);
  assert.equal(
    extractAirConditionerCapacityHp('Daikin 1.5HP-12.300Btu', { categorySlug: 'air-conditioners' }),
    1.5
  );
  assert.equal(extractAirConditionerCapacityHp('Điều hòa LG 18000 BTU'), 2);
  assert.equal(extractAirConditionerCapacityHp('Điều hòa Panasonic 24,000 BTU/h'), 2.5);
  assert.equal(extractAirConditionerCapacityHp('Máy lạnh Casper Inverter (9K)'), 1);
  assert.equal(extractAirConditionerCapacityHp('Máy lạnh Casper Inverter (12K)'), 1.5);
  assert.equal(extractAirConditionerCapacityHp('Máy lạnh Casper Inverter (18K)'), 2);
  assert.equal(extractAirConditionerCapacityHp('Máy lạnh Casper Inverter (24K)'), 2.5);

  // Truncated normalized master names inside air-conditioners
  assert.equal(
    extractAirConditionerCapacityHp('Xiaomi Mijia Pro Eco Star 1.0', {
      categorySlug: 'air-conditioners',
    }),
    1
  );
  assert.equal(
    extractAirConditionerCapacityHp('Xiaomi Mijia Pro Eco Star 1.5', {
      categorySlug: 'air-conditioners',
    }),
    1.5
  );

  // Non-AC categories and non-capacity tokens must return null
  assert.equal(
    extractAirConditionerCapacityHp('Laptop HP Pavilion 15 1.5kg', { categorySlug: 'laptops' }),
    null
  );
  assert.equal(extractAirConditionerCapacityHp('Quạt điều hòa Kangaroo 1.5'), null);
  assert.equal(extractAirConditionerCapacityHp('Quat dieu hoa Sunhouse 1.5 HP'), null);
  assert.equal(extractAirConditionerCapacityHp('Xiaomi Mijia Pro Eco Star 1.0'), null);
  assert.equal(
    extractAirConditionerCapacityHp('Máy lọc không khí lọc bụi PM2.5', {
      categorySlug: 'air-purifiers',
    }),
    null
  );
  assert.equal(
    extractAirConditionerCapacityHp('Máy lạnh Xiaomi lọc bụi mịn PM2.5', {
      categorySlug: 'air-conditioners',
    }),
    null
  );
  assert.equal(
    extractAirConditionerCapacityHp('Máy lạnh Xiaomi lọc bụi mịn PM 2.5', {
      categorySlug: 'air-conditioners',
    }),
    null
  );
  assert.equal(
    extractAirConditionerCapacityHp('Máy lạnh Xiaomi v1.5', { categorySlug: 'air-conditioners' }),
    null
  );
  assert.equal(
    extractAirConditionerCapacityHp('Máy lạnh Casper giảm 12k', {
      categorySlug: 'air-conditioners',
    }),
    null
  );
  assert.equal(
    extractAirConditionerCapacityHp('Máy lạnh Casper freeship 12k', {
      categorySlug: 'air-conditioners',
    }),
    null
  );
  assert.equal(
    extractAirConditionerCapacityHp('Máy lạnh Casper ưu đãi -12k', {
      categorySlug: 'air-conditioners',
    }),
    null
  );
  assert.equal(
    extractAirConditionerCapacityHp('So sánh máy lạnh Mijia 1.0 HP và 1.5 HP', {
      categorySlug: 'air-conditioners',
    }),
    null
  );
});

test('DOS/Rate#3493: detectFuzzyIdentityConflict blocks AC capacity mismatches and keeps compatible units', () => {
  // Mijia 1.5 HP listing vs truncated 1.0 master name (the exact live mixed-master shape)
  assert.deepEqual(
    detectFuzzyIdentityConflict(
      {
        title: 'Xiaomi Mijia Pro Eco Star 1.5',
        model: 'Mijia Pro Eco Star 1.5',
        rawTitle: 'Máy lạnh Mijia Pro Eco Star 1.5 HP Inverter 2025 (12K)',
        categorySlug: 'air-conditioners',
        modelKey: 'xiaomi:mijia-pro-eco-star-15:unknown',
      },
      {
        name: 'Xiaomi Mijia Pro Eco Star 1.0',
        key: 'xiaomi:mijia-pro-eco-star-10',
      }
    ),
    {
      kind: 'capacity_hp',
      candidateValue: '1.5hp',
      matchValue: '1hp',
    }
  );

  // Reverse direction and implicit categorySlug from AC title keyword
  assert.deepEqual(
    detectFuzzyIdentityConflict(
      { title: 'Máy lạnh Mijia Pro Eco Star 1.0 HP Inverter 2025 (9K)' },
      { name: 'Xiaomi Mijia Pro Eco Star 1.5' }
    ),
    {
      kind: 'capacity_hp',
      candidateValue: '1hp',
      matchValue: '1.5hp',
    }
  );

  // Key fallback with slugified decimal HP / BTU (both glued `15hp` and hyphenated `15-hp`)
  assert.deepEqual(
    detectFuzzyIdentityConflict(
      {
        title: 'Máy lạnh Daikin Inverter 1.0 HP',
        categorySlug: 'air-conditioners',
      },
      {
        name: 'Daikin Inverter',
        key: 'daikin:15hp-12300btu:unknown',
      }
    ),
    {
      kind: 'capacity_hp',
      candidateValue: '1hp',
      matchValue: '1.5hp',
    }
  );
  assert.deepEqual(
    detectFuzzyIdentityConflict(
      {
        title: 'Máy lạnh Mijia Pro Eco Star 1.0 HP',
        categorySlug: 'air-conditioners',
      },
      {
        name: 'Xiaomi Mijia Pro Eco Star',
        key: 'xiaomi:mijia-pro-eco-star-15-hp:unknown',
      }
    ),
    {
      kind: 'capacity_hp',
      candidateValue: '1hp',
      matchValue: '1.5hp',
    }
  );

  // Compatible representations of the same capacity never conflict
  assert.equal(
    detectFuzzyIdentityConflict(
      {
        title: 'Xiaomi Mijia Pro Eco Star 1.0',
        rawTitle: 'Máy lạnh Mijia Pro Eco Star 1.0 HP Inverter 2025 (9K)',
        categorySlug: 'air-conditioners',
      },
      {
        name: 'Xiaomi Mijia Pro Eco Star 1.0',
        key: 'xiaomi:mijia-pro-eco-star-10',
      }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Điều hòa Casper 1 HP', categorySlug: 'air-conditioners' },
      { name: 'Điều hòa Casper 9000 BTU' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Điều hòa Daikin 1.5 HP', categorySlug: 'air-conditioners' },
      { name: 'Daikin 1.5HP-12.300Btu' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      {
        title: 'Xiaomi Mijia Pro Eco Star 1.0',
        rawTitle: 'Máy lạnh Mijia Pro Eco Star 1.0 HP Inverter 2025 tặng quạt 1.5 HP',
        categorySlug: 'air-conditioners',
      },
      { name: 'Xiaomi Mijia Pro Eco Star 1.0' }
    ),
    null
  );

  // Non-AC category is untouched even if names end in 1.0 / 1.5
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Laptop HP Pavilion 1.5', categorySlug: 'laptops' },
      { name: 'Laptop HP Pavilion 1.0' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Quạt điều hòa Kangaroo 1.5' },
      { name: 'Quạt điều hòa Kangaroo 1.0' }
    ),
    null
  );
  assert.equal(
    detectFuzzyIdentityConflict(
      { title: 'Loa Bluetooth 2.0' },
      { name: 'Máy lạnh Mijia Pro Eco Star 1.0 HP' }
    ),
    null
  );
});

test('DOS/Rate#3493: EntityMatcher rejects xiaomi:mijia-pro-eco-star-10 when matching 1.5 HP and matches 1.0 HP cleanly', async () => {
  const title15 = 'Máy lạnh Mijia Pro Eco Star 1.5 HP Inverter 2025 (12K)';
  const candidate15 = normalizer.normalize(createListing(title15, 'air-conditioners'));
  assert.equal(candidate15.brand, 'Xiaomi');
  assert.equal(candidate15.slug, 'xiaomi-mijia-pro-eco-star-15');

  // Item Tier 2 must reject 1.0 HP master (0.88 similarity) and create a new 1.5 HP item
  const itemDb = createFakeDb({
    matchItem: [
      {
        item_id: 'item-mijia-10',
        item_key: 'xiaomi:mijia-pro-eco-star-10',
        name: 'Xiaomi Mijia Pro Eco Star 1.0',
        brand: 'Xiaomi',
        similarity: 0.88,
      },
    ],
  });
  const itemRes = await new EntityMatcher(itemDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(candidate15, undefined, title15);
  assert.equal(itemRes.isNew, true);
  assert.notEqual(itemRes.itemId, 'item-mijia-10');

  // When both 1.0 HP (0.88) and 1.5 HP (0.80) appear, matcher skips 1.0 HP and picks 1.5 HP
  const fallbackDb = createFakeDb({
    matchItem: [
      {
        item_id: 'item-mijia-10',
        item_key: 'xiaomi:mijia-pro-eco-star-10',
        name: 'Xiaomi Mijia Pro Eco Star 1.0',
        brand: 'Xiaomi',
        similarity: 0.88,
      },
      {
        item_id: 'item-mijia-15',
        item_key: 'xiaomi:mijia-pro-eco-star-15',
        name: 'Xiaomi Mijia Pro Eco Star 1.5',
        brand: 'Xiaomi',
        similarity: 0.8,
      },
    ],
    variants: [{ id: 'master-mijia-15', variant_key: 'unknown', status: 'draft' }],
  });
  const fallbackRes = await new EntityMatcher(fallbackDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(candidate15, undefined, title15);
  assert.equal(fallbackRes.itemId, 'item-mijia-15');
  assert.equal(fallbackRes.masterId, 'master-mijia-15');
  assert.equal(fallbackRes.isNew, false);

  // Master Tier 2 must also reject 1.0 HP master when matching 1.5 HP
  const masterDb = createFakeDb({
    matchMaster: [
      {
        master_id: 'master-mijia-10',
        name: 'Xiaomi Mijia Pro Eco Star 1.0',
        brand: 'Xiaomi',
        model_key: 'xiaomi:mijia-pro-eco-star-10:unknown',
        similarity: 0.88,
      },
    ],
  });
  const masterRes = await new EntityMatcher(masterDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveOrCreateMasterProduct(candidate15, undefined, title15);
  assert.equal(masterRes.isNew, true);
  assert.notEqual(masterRes.masterId, 'master-mijia-10');

  // Legitimate 1.0 HP listing still matches xiaomi:mijia-pro-eco-star-10
  const title10 = 'Máy lạnh Mijia Pro Eco Star 1.0 HP Inverter 2025 (9K)';
  const candidate10 = normalizer.normalize(createListing(title10, 'air-conditioners'));
  const sameCapacityDb = createFakeDb({
    matchItem: [
      {
        item_id: 'item-mijia-10',
        item_key: 'xiaomi:mijia-pro-eco-star-10',
        name: 'Xiaomi Mijia Pro Eco Star 1.0',
        brand: 'Xiaomi',
        similarity: 0.95,
      },
    ],
    variants: [{ id: 'master-mijia-10', variant_key: 'unknown', status: 'draft' }],
  });
  const sameRes = await new EntityMatcher(sameCapacityDb.client, passthroughEnricher, {
    itemModel: 'item',
  }).resolveItemAndVariant(candidate10, undefined, title10);
  assert.equal(sameRes.isNew, false);
  assert.equal(sameRes.itemId, 'item-mijia-10');
  assert.equal(sameRes.masterId, 'master-mijia-10');
});
