import assert from 'node:assert/strict';
import test from 'node:test';
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import { EntityMatcher } from '../entity-matcher.js';
import {
  detectFuzzyIdentityConflict,
  extractExplicitScreenSizeInches,
  extractModelCodeTokens,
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

function createListing(title: string): ShopeeProduct {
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
});

test('detectFuzzyIdentityConflict preserves legitimate fuzzy matches and noise tokens', () => {
  const compatiblePairs: Array<
    [{ title: string; model?: string }, { name?: string; key?: string }]
  > = [
    [{ title: 'Samsung UA55M8XHA' }, { name: 'Smart TV Samsung 55 inch 4K UA55M8XHA' }],
    [{ title: 'Samsung UA55M8XHA' }, { name: 'Samsung UA55M8XHAXXV' }],
    [{ title: 'LG 55QNED80' }, { name: 'LG 55QNED80TSA' }],
    [{ title: 'Sharp FP-J30E-A' }, { name: 'Sharp FP-J30E-W' }],
    [{ title: 'Samsung Galaxy S25 Ultra 5G' }, { name: 'Galaxy S25 Ultra' }],
    [{ title: 'Samsung Galaxy S25 Ultra' }, { name: 'Samsung Galaxy S25 Ultra SM-S938B' }],
    [{ title: 'Apple iPhone 17 Pro 256GB VN/A' }, { name: 'iPhone 17 Pro 256GB' }],
    [{ title: 'Apple Watch Series 10 42mm' }, { name: 'Apple Watch Series 10 42mm MWWF3' }],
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
  assert.equal(extractExplicitScreenSizeInches('Dell 27" QHD'), 27);
  assert.equal(extractExplicitScreenSizeInches('Built in Vietnam 24gb'), null);

  assert.deepEqual(
    extractModelCodeTokens('Wi-Fi 6 4K-UHD 12GB/256GB 120Hz VN/A 2026 Dell U2724D'),
    ['u2724d']
  );

  const startedAt = Date.now();
  extractModelCodeTokens(`Samsung ${'a'.repeat(50_000)}-${'1'.repeat(50_000)}`);
  extractExplicitScreenSizeInches(`Dell ${' '.repeat(50_000)} inch`);
  assert.ok(
    Date.now() - startedAt < 500,
    'Token extraction must stay linear on adversarial inputs'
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
});
