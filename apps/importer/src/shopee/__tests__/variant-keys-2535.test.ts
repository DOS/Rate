/**
 * DOS/Rate#2535: 13 published masters mixed variants (formula stages and pack sizes, GPS and
 * cellular watches, aluminium and titanium cases), so a page quoted the cheapest variant's price
 * under another variant's title. The titles below are the live listing titles.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EntityMatcher } from '../entity-matcher.js';
import {
  ProductNormalizer,
  watchVariantQualifier,
  type NormalizedProductCandidate,
} from '../product-normalizer.js';
import { conflictingVariantAttributes, readVariantAttributes } from '../variant-attributes.js';
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import type { RateSupabaseClient } from '../types.js';

const normalizer = new ProductNormalizer();
const candidateFor = (title: string, categorySlug: string): NormalizedProductCandidate =>
  normalizer.normalize({
    categorySlug,
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 1_000_000,
    priceMax: 1_000_000,
    priceBeforeDiscount: 0,
    currency: 'VND',
    stock: 1,
    historicalSold: 1,
    ratingStar: 5,
    ratingCount: 1,
    images: [],
    models: [],
    attributes: [],
    shop: { shopId: '2' },
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]);

test('readVariantAttributes: pack, stage, connectivity and material', () => {
  const nan = readVariantAttributes('Nestlé NAN Sữa Optipro Plus số 4 6HMO 800g');
  assert.deepEqual([...nan.packs], [800]);
  assert.equal(nan.stage, '4');
  assert.deepEqual([...readVariantAttributes('Similac Total Protection 0+ 1.5kg').packs], [1500]);
  assert.equal(readVariantAttributes('Similac Total Protection 0+').stage, '0');
  assert.equal(readVariantAttributes('Aptamil step 2').stage, '2');
  // A network is not a pack: "5G" is not 5 g, and "256GB" is storage.
  assert.equal(readVariantAttributes('Apple Watch 5G 42mm').packs.size, 0);
  assert.equal(readVariantAttributes('Galaxy S24 256GB').packs.size, 0);
  assert.equal(readVariantAttributes('Apple Watch 5G 42mm').connectivity, 'cellular');
  assert.equal(readVariantAttributes('Apple Watch Bluetooth 42mm').connectivity, null);
  assert.equal(readVariantAttributes('Apple Watch GPS + Cellular 42mm').connectivity, null);
  assert.equal(readVariantAttributes('Apple Watch Viền Titan Cellular 42mm').material, 'titanium');
  assert.equal(readVariantAttributes('Apple Watch Viền Titan 42mm').material, null);
});

test('formula names of another stage or pack conflict; the same name does not', () => {
  const stage4 = 'Nestlé NAN Sữa Optipro Plus số 4 6HMO 800g';
  assert.deepEqual(
    conflictingVariantAttributes(
      'Nestlé NAN Sữa Optipro Plus số 2 6HMO 400g',
      stage4,
      'mother-baby'
    ),
    ['pack', 'stage']
  );
  assert.deepEqual(
    conflictingVariantAttributes(
      'Nestlé NAN Sữa Optipro Plus số 1 6HMO 800g',
      stage4,
      'mother-baby'
    ),
    ['stage']
  );
  assert.deepEqual(
    conflictingVariantAttributes(
      'Nestlé NAN Sữa Optipro Plus số 4 6HMO 400g',
      stage4,
      'mother-baby'
    ),
    ['pack']
  );
  assert.deepEqual(conflictingVariantAttributes(stage4, stage4, 'mother-baby'), []);
  // A name that states no pack does not conflict with one that does.
  assert.deepEqual(
    conflictingVariantAttributes(
      'Similac Total Protection 0+',
      'Similac Total Protection 0+ 800g',
      'mother-baby'
    ),
    []
  );
  // Other categories carry such facts in their keys; the check stays out of their way.
  assert.deepEqual(conflictingVariantAttributes('Galaxy S24 5G', 'Galaxy S24', 'smartphones'), []);
});

test('watch names depart from the base on connectivity or case material', () => {
  assert.deepEqual(
    conflictingVariantAttributes(
      'Apple Watch Series 12 42mm Cellular',
      'Apple Watch Series 12 42mm',
      'smartwatches'
    ),
    ['connectivity']
  );
  assert.deepEqual(
    conflictingVariantAttributes(
      'Apple Watch Series 12 42mm Cellular Titanium',
      'Apple Watch Series 12 42mm Cellular',
      'smartwatches'
    ),
    ['material']
  );
  assert.deepEqual(
    conflictingVariantAttributes(
      'Apple Watch Series 12 42mm',
      'Apple Watch Series 12 42mm',
      'smartwatches'
    ),
    []
  );
});

test('smartwatches: a cellular or titanium watch keys apart from the GPS aluminium one', () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    [
      'Apple Watch Series 12 42mm (GPS) Viền nhôm - Dây cao su S/M',
      'apple:watch-series-12-42mm:unknown',
      'Apple Watch Series 12 42mm',
    ],
    [
      'Apple Watch Series 12 GPS 42mm Milanese Loop',
      'apple:watch-series-12-42mm:unknown',
      'Apple Watch Series 12 42mm',
    ],
    [
      'Apple Watch Series 12 5G 42mm Viền nhôm Vàng Nhạt dây cao su Be Cát - S/M',
      'apple:watch-series-12-42mm-cellular:unknown',
      'Apple Watch Series 12 42mm Cellular',
    ],
    [
      'Apple Watch Series 12 Viền Titan Cellular 42mm Dây quấn Milan Titan',
      'apple:watch-series-12-42mm-cellular-titanium:unknown',
      'Apple Watch Series 12 42mm Cellular Titanium',
    ],
    [
      'Apple Watch Series 12 42mm (5G) Viền Titan vàng Dây Thép MJGL4SA/A',
      'apple:watch-series-12-42mm-cellular-titanium:unknown',
      'Apple Watch Series 12 42mm Cellular Titanium',
    ],
    // Samsung Galaxy Watch keys by case size and LTE (DOS/Rate#3026, variant-keys-watch-samsung).
    [
      'Samsung Galaxy Watch8 Bluetooth 44mm',
      'samsung:galaxy-watch8-44mm:32gb',
      'Samsung Galaxy Watch8 44mm 32GB',
    ],
    [
      'Samsung Galaxy Watch8 GPS Chính Hãng',
      'samsung:galaxy-watch8:32gb',
      'Samsung Galaxy Watch8 32GB',
    ],
    [
      'Samsung Galaxy Watch8 LTE 44mm dây silicone',
      'samsung:galaxy-watch8-44mm-lte:32gb',
      'Samsung Galaxy Watch8 44mm LTE 32GB',
    ],
    // "GPS + Cellular" offers both options in one listing: the base key (DOS/Rate#1422).
    [
      'Apple Watch Series 11 GPS + Cellular 42mm',
      'apple:watch-series-11-42mm:64gb',
      'Apple Watch Series 11 42mm 64GB',
    ],
    // Garmin has no such pair: unchanged.
    [
      'Garmin Forerunner 265 Music 46.1mm dây silicone',
      'garmin:forerunner-265:8gb',
      'Garmin Forerunner 265 8GB',
    ],
  ];
  for (const [title, key, name] of cases) {
    const result = candidateFor(title, 'smartwatches');
    assert.equal(result.model_key, key, title);
    assert.equal(result.name, name, title);
  }
  assert.equal(
    watchVariantQualifier('Apple', 'Watch Ultra 3 49mm', 'Apple Watch Ultra 3 GPS + Cellular'),
    ''
  );
  assert.equal(watchVariantQualifier('Garmin', 'Forerunner 265', 'Garmin Forerunner 265 LTE'), '');
});

test('mother-baby: stage and pack already key a formula apart', () => {
  const keys = [
    'Sữa Nan Optipro Plus số 2 6HMO (cho bé 6-12 tháng) 400g',
    'Sữa Nan Optipro Plus số 2 6HMO (cho bé 6-12 tháng) 800g',
    'Sữa Nan Optipro Plus số 3 6HMO (cho bé 1-2 tuổi) 800g',
    'Sữa Nan Optipro Plus số 4 6HMO (cho bé 2-6 tuổi) 800g',
    'Sữa Nan Optipro Plus số 1 6HMO (cho bé 0-6 tháng) 800g',
  ].map(title => candidateFor(title, 'mother-baby').model_key);
  assert.equal(new Set(keys).size, keys.length, keys.join(', '));
});

interface Call {
  table: string;
  op: string;
  payload?: Record<string, unknown>;
}

/** A trigram hit of 0.95 for `match`, nothing else in the database. */
function fakeDb(match: { master_id: string; name: string; model_key: string }) {
  const calls: Call[] = [];
  const builder = (call: Call) => {
    const b: Record<string, unknown> = {};
    for (const name of [
      'neq',
      'gt',
      'gte',
      'lte',
      'lt',
      'in',
      'order',
      'limit',
      'is',
      'eq',
      'select',
    ]) {
      b[name] = () => b;
    }
    const answer = () =>
      call.op === 'upsert'
        ? { data: [{ id: 'seeded-master' }], error: null }
        : { data: null, error: null };
    b.maybeSingle = () => Promise.resolve(answer());
    b.single = () => Promise.resolve(answer());
    b.then = (resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(answer()).then(resolve, reject);
    return b;
  };
  const client = {
    from(table: string) {
      const start = (op: string, payload?: Record<string, unknown>) => {
        const call: Call = { table, op, payload };
        calls.push(call);
        return builder(call);
      };
      return {
        select: () => start('select'),
        upsert: (payload: Record<string, unknown>) => start('upsert', payload),
        insert: (payload: Record<string, unknown>) => start('insert', payload),
        update: (payload: Record<string, unknown>) => start('update', payload),
      };
    },
    rpc(fn: string) {
      calls.push({ table: fn, op: 'rpc' });
      return Promise.resolve({
        data: fn === 'match_master_product' ? [{ ...match, similarity: 0.95 }] : [],
        error: null,
      });
    },
  } as unknown as RateSupabaseClient;
  return { client, calls };
}

const passthroughEnricher = {
  enrichCandidate: async <T>(candidate: T) => candidate,
} as unknown as AiSpecEnricher;

test('Tier 2 does not link a stage-1 formula to the stage-4 master it scores 95% against', async () => {
  const stage4 = {
    master_id: 'master-stage-4',
    name: 'Nestlé NAN Sữa Optipro Plus số 4 6HMO 800g',
    model_key: 'nestle-nan:sua-optipro-plus-so-4-6hmo-800g:unknown',
  };
  const db = fakeDb(stage4);
  const result = await new EntityMatcher(
    db.client,
    passthroughEnricher
  ).resolveOrCreateMasterProduct(
    candidateFor('Sữa Nan Optipro Plus số 1 6HMO (cho bé 0-6 tháng) 800g', 'mother-baby')
  );
  assert.equal(result.isNew, true);
  assert.notEqual(result.masterId, 'master-stage-4');

  // The same stage and pack still link, so a re-crawl of the master's own listing is unchanged.
  const same = await new EntityMatcher(
    fakeDb(stage4).client,
    passthroughEnricher
  ).resolveOrCreateMasterProduct(
    candidateFor('Sữa Nan Optipro Plus số 4 6HMO (cho bé 2-6 tuổi) 800g', 'mother-baby')
  );
  assert.deepEqual(same, { masterId: 'master-stage-4', isNew: false });
});

test('Tier 2 does not link a cellular watch to the GPS master', async () => {
  const gps = {
    master_id: 'master-gps',
    name: 'Apple Watch Series 12 42mm',
    model_key: 'apple:watch-series-12-42mm:64gb',
  };
  const cellular = await new EntityMatcher(
    fakeDb(gps).client,
    passthroughEnricher
  ).resolveOrCreateMasterProduct(
    candidateFor(
      'Apple Watch Series 12 5G 42mm Viền nhôm Vàng Nhạt dây cao su Be Cát - S/M',
      'smartwatches'
    )
  );
  assert.equal(cellular.isNew, true);
  const base = await new EntityMatcher(
    fakeDb(gps).client,
    passthroughEnricher
  ).resolveOrCreateMasterProduct(
    candidateFor('Apple Watch Series 12 GPS 42mm Milanese Loop', 'smartwatches')
  );
  assert.deepEqual(base, { masterId: 'master-gps', isNew: false });
});

test('the guard stays out of the way: promo text, label drift, other brands, GPS + Cellular', () => {
  const formula = (a: string, b: string) => conflictingVariantAttributes(a, b, 'mother-baby');
  // A promo is not a stage: "2 + 1", "2+1" and "Mua 2 + tặng" state none.
  assert.equal(readVariantAttributes('Sữa Aptamil Mua 2 + 1 tặng quà').stage, null);
  assert.equal(readVariantAttributes('Sữa Aptamil 2+1 hộp 800g').stage, null);
  assert.deepEqual(formula('Sữa Aptamil Mua 2 + 1 tặng quà 800g', 'Sữa Aptamil số 3 800g'), []);
  assert.equal(readVariantAttributes('Sữa Similac Total Protection 2+ 800g').stage, '2');
  // Label drift is one pack: 800 g and 850 g, 380 g and 400 g; 800 g and 900 g are two.
  assert.deepEqual(formula('Sữa NAN số 2 800g', 'Sữa NAN số 2 850g'), []);
  assert.deepEqual(formula('Sữa Similac 0+ 380g', 'Sữa Similac 0+ 400g'), []);
  assert.deepEqual(formula('Sữa Similac 0+ 800g', 'Sữa Similac 0+ 900g'), ['pack']);
  // Not a formula (nappies, wipes): no stage or pack rule.
  assert.deepEqual(formula('Khăn ướt Bobby 80g số 1', 'Khăn ướt Bobby 400g số 2'), []);
  // Other brands' watches, whatever the words: their keys and seeds decide.
  const watch = (a: string, b: string) => conflictingVariantAttributes(a, b, 'smartwatches');
  assert.deepEqual(watch('Garmin Forerunner 265 LTE', 'Garmin Forerunner 265'), []);
  assert.deepEqual(watch('Huawei Watch GT 5 Titanium', 'Huawei Watch GT 5'), []);
  // Samsung Galaxy Watch8 LTE is its own master now (DOS/Rate#3026); Ultra still is not split.
  assert.deepEqual(watch('Samsung Galaxy Watch8 LTE 44mm', 'Samsung Galaxy Watch8 44mm'), [
    'connectivity',
  ]);
  assert.deepEqual(watch('Samsung Galaxy Watch Ultra Titanium', 'Samsung Galaxy Watch Ultra'), []);
  // A seed master named "GPS + Cellular" does not block a plain Apple Watch title.
  assert.deepEqual(
    watch('Apple Watch Series 11 42mm', 'Apple Watch Series 11 GPS + Cellular 42mm'),
    []
  );
  assert.deepEqual(
    watch('Apple Watch Series 11 GPS 42mm', 'Apple Watch Series 11 GPS + Cellular 42mm'),
    []
  );
  // A titanium case without cellular is not a qualifier (the normalizer reads it as a size phrase).
  assert.deepEqual(
    watch('Apple Watch Series 10 46mm Titanium Case', 'Apple Watch Series 10 46mm'),
    []
  );
});
