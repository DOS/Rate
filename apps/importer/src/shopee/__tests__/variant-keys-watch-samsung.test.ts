/**
 * DOS/Rate#3026: `samsung:galaxy-watch8:32gb` and `samsung:galaxy-watch9:32gb` mixed 40 and 44 mm
 * and Bluetooth and LTE watches (1.82x and 1.36x price spread). A Samsung Galaxy Watch keys by
 * case size (only when the title names exactly one) and LTE. The titles are the live listing titles.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EntityMatcher } from '../entity-matcher.js';
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import type { RateSupabaseClient } from '../types.js';
import {
  ProductNormalizer,
  watchVariantQualifier,
  type NormalizedProductCandidate,
} from '../product-normalizer.js';
import {
  conflictingVariantAttributes,
  isSamsungNumberedWatch,
  readSamsungWatchVariant,
} from '../variant-attributes.js';

const normalizer = new ProductNormalizer();
const candidateFor = (title: string): NormalizedProductCandidate =>
  normalizer.normalize({
    categorySlug: 'smartwatches',
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 5_000_000,
    priceMax: 5_000_000,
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

const keyOf = (title: string): string | undefined => candidateFor(title).model_key;

test('live Watch8 and Watch9 titles land on the per-variant keys', () => {
  const cases: Array<[string, string]> = [
    ['Samsung Galaxy Watch8 Bluetooth 44mm', 'samsung:galaxy-watch8-44mm:32gb'],
    ['Samsung Galaxy Watch8 44mm dây silicone', 'samsung:galaxy-watch8-44mm:32gb'],
    ['Samsung Galaxy Watch8 44mm', 'samsung:galaxy-watch8-44mm:32gb'],
    ['Samsung Galaxy Watch8 44mm Bluetooth', 'samsung:galaxy-watch8-44mm:32gb'],
    ['Samsung Galaxy Watch8 GPS Chính Hãng', 'samsung:galaxy-watch8:32gb'],
    ['Samsung Galaxy Watch8 LTE 44mm', 'samsung:galaxy-watch8-44mm-lte:32gb'],
    ['Samsung Galaxy Watch9 40mm Bluetooth', 'samsung:galaxy-watch9-40mm:32gb'],
    ['Samsung Galaxy Watch9 40mm', 'samsung:galaxy-watch9-40mm:32gb'],
    ['Samsung Galaxy Watch9 44mm BT L350', 'samsung:galaxy-watch9-44mm:32gb'],
    ['Samsung Galaxy Watch9 44mm Bluetooth', 'samsung:galaxy-watch9-44mm:32gb'],
    ['Samsung Galaxy Watch9 LTE 40mm', 'samsung:galaxy-watch9-40mm-lte:32gb'],
    ['Samsung Galaxy Watch9 LTE 44mm', 'samsung:galaxy-watch9-44mm-lte:32gb'],
  ];
  for (const [title, key] of cases) assert.equal(keyOf(title), key, title);
  assert.equal(
    candidateFor('Samsung Galaxy Watch8 LTE 44mm').item_key,
    'samsung:galaxy-watch8-44mm-lte'
  );
  assert.equal(
    candidateFor('Samsung Galaxy Watch8 Bluetooth 44mm').item_key,
    'samsung:galaxy-watch8-44mm'
  );
});

test('a title offering both sizes or both radios carries no qualifier for that fact', () => {
  const q = (title: string) => watchVariantQualifier('Samsung', 'Galaxy Watch9', title);
  // Both radios: no LTE; the one size stays.
  assert.equal(q('Samsung Galaxy Watch9 Bluetooth/LTE 44mm'), '44mm');
  assert.equal(q('Samsung Galaxy Watch9 Bluetooth + LTE 44mm'), '44mm');
  // Both sizes: no size; LTE only without a Bluetooth word.
  assert.equal(q('Samsung Galaxy Watch9 40/44mm Bluetooth'), '');
  assert.equal(q('Samsung Galaxy Watch9 40mm / 44mm'), '');
  assert.equal(q('Samsung Galaxy Watch9 40 & 44mm'), '');
  assert.equal(q('Samsung Galaxy Watch9 40 và 44mm LTE'), 'LTE');
  assert.equal(q('Samsung Galaxy Watch9 Bluetooth/LTE 40/44mm'), '');
  // A strap width or other number is not a case size.
  assert.equal(q('Samsung Galaxy Watch9 dây 20mm'), '');
  assert.equal(q('Samsung Galaxy Watch9 eSIM 44mm'), '44mm LTE');
  assert.equal(q('Samsung Galaxy Watch9 Wi-Fi 4G 44mm'), '44mm');
});

test('Ultra, Classic, FE, Pro and other brands gain no size or LTE', () => {
  assert.equal(
    watchVariantQualifier('Samsung', 'Galaxy Watch Ultra', 'Galaxy Watch Ultra LTE 47mm'),
    ''
  );
  assert.equal(
    watchVariantQualifier('Samsung', 'Galaxy Watch8 Classic', 'Galaxy Watch8 Classic LTE 46mm'),
    ''
  );
  assert.equal(watchVariantQualifier('Samsung', 'Galaxy Watch FE', 'Galaxy Watch FE LTE 40mm'), '');
  assert.equal(
    watchVariantQualifier('Samsung', 'Galaxy Watch5 Pro', 'Galaxy Watch5 Pro LTE 45mm'),
    ''
  );
  assert.equal(
    watchVariantQualifier('Garmin', 'Forerunner 265', 'Garmin Forerunner 265 LTE 46mm'),
    ''
  );
  assert.equal(
    watchVariantQualifier('Huawei', 'Watch GT 7 Pro', 'Huawei Watch GT 7 Pro 4G 46mm'),
    ''
  );
  assert.equal(
    watchVariantQualifier('Apple', 'Watch Series 11 42mm', 'Apple Watch Series 11 Cellular 42mm'),
    'Cellular'
  );
  assert.equal(keyOf('Samsung Galaxy Watch Ultra LTE 47mm'), 'samsung:galaxy-watch-ultra:32gb');
  assert.equal(isSamsungNumberedWatch('Samsung Galaxy Watch Ultra'), false);
  assert.equal(isSamsungNumberedWatch('Samsung Galaxy Watch8 Classic'), false);
  assert.equal(isSamsungNumberedWatch('Samsung Galaxy Watch FE'), false);
  assert.equal(isSamsungNumberedWatch('Samsung Galaxy Watch8 44mm'), true);
});

test('readSamsungWatchVariant reads sizes and connectivity', () => {
  const lte44 = readSamsungWatchVariant('Samsung Galaxy Watch9 LTE 44mm');
  assert.deepEqual([...lte44.sizes], [44]);
  assert.equal(lte44.lte, true);
  const both = readSamsungWatchVariant('Samsung Galaxy Watch9 40/44mm Bluetooth/LTE');
  assert.deepEqual([...both.sizes].sort(), [40, 44]);
  assert.equal(both.lte, false);
  assert.equal(readSamsungWatchVariant('Samsung Galaxy Watch9').sizes.size, 0);
});

test('matcher: LTE never links into Bluetooth and the reverse, sizes keep apart', () => {
  const watch = (a: string, b: string) => conflictingVariantAttributes(a, b, 'smartwatches');
  assert.deepEqual(watch('Samsung Galaxy Watch8 LTE 44mm', 'Samsung Galaxy Watch8 44mm'), [
    'connectivity',
  ]);
  assert.deepEqual(watch('Samsung Galaxy Watch8 44mm', 'Samsung Galaxy Watch8 LTE 44mm'), [
    'connectivity',
  ]);
  assert.deepEqual(watch('Samsung Galaxy Watch9 40mm', 'Samsung Galaxy Watch9 44mm'), ['size']);
  assert.deepEqual(watch('Samsung Galaxy Watch9 40mm LTE', 'Samsung Galaxy Watch9 44mm'), [
    'size',
    'connectivity',
  ]);
  // Same variant: no conflict.
  assert.deepEqual(watch('Samsung Galaxy Watch9 44mm Bluetooth', 'Samsung Galaxy Watch9 44mm'), []);
  assert.deepEqual(watch('Samsung Galaxy Watch9 LTE 44mm', 'Samsung Galaxy Watch9 44mm LTE'), []);
  // An unsized title may be either size: it links into a sized master (the base connectivity).
  assert.deepEqual(watch('Samsung Galaxy Watch8 GPS Chính Hãng', 'Samsung Galaxy Watch8 44mm'), []);
  assert.deepEqual(watch('Samsung Galaxy Watch9', 'Samsung Galaxy Watch9 40mm'), []);
  // A title that offers both sizes states no single one.
  assert.deepEqual(watch('Samsung Galaxy Watch9 40/44mm', 'Samsung Galaxy Watch9 44mm'), []);
  // An unsized LTE title never links into a Bluetooth master.
  assert.deepEqual(watch('Samsung Galaxy Watch9 LTE', 'Samsung Galaxy Watch9 40mm'), [
    'connectivity',
  ]);
  // Other models are not touched.
  assert.deepEqual(watch('Samsung Galaxy Watch Ultra LTE', 'Samsung Galaxy Watch Ultra'), []);
  assert.deepEqual(
    watch('Samsung Galaxy Watch8 Classic 46mm', 'Samsung Galaxy Watch8 Classic 43mm'),
    []
  );
  // Other categories are not touched.
  assert.deepEqual(
    conflictingVariantAttributes(
      'Samsung Galaxy Watch8 LTE',
      'Samsung Galaxy Watch8',
      'smartphones'
    ),
    []
  );
});

interface Hit {
  master_id: string;
  name: string;
  model_key: string;
  similarity: number;
}

/** Trigram hits for `hits`; `listings` is the `products` count per master id. */
function fakeDb(hits: Hit[], listings: Record<string, number>, failCount = false) {
  const countQueries: string[] = [];
  const builder = (table: string, op: string) => {
    const b: Record<string, unknown> = {};
    let master = '';
    for (const name of ['neq', 'gt', 'gte', 'lte', 'lt', 'in', 'order', 'limit', 'is', 'select']) {
      b[name] = () => b;
    }
    b.eq = (column: string, value: string) => {
      if (table === 'products' && column === 'cluster_id') master = value;
      return b;
    };
    const answer = () => {
      if (table === 'products' && op === 'select') {
        countQueries.push(master);
        return failCount
          ? { data: null, count: null, error: { message: 'boom' } }
          : { data: null, count: listings[master] ?? 0, error: null };
      }
      return op === 'upsert'
        ? { data: [{ id: 'seeded-master' }], error: null }
        : { data: null, error: null };
    };
    b.maybeSingle = () => Promise.resolve(answer());
    b.single = () => Promise.resolve(answer());
    b.then = (resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(answer()).then(resolve, reject);
    return b;
  };
  const client = {
    from(table: string) {
      return {
        select: () => builder(table, 'select'),
        upsert: () => builder(table, 'upsert'),
        insert: () => builder(table, 'insert'),
        update: () => builder(table, 'update'),
      };
    },
    rpc(fn: string) {
      return Promise.resolve({ data: fn === 'match_master_product' ? hits : [], error: null });
    },
  } as unknown as RateSupabaseClient;
  return { client, countQueries };
}

const passthroughEnricher = {
  enrichCandidate: async <T>(candidate: T) => candidate,
} as unknown as AiSpecEnricher;

const resolve = (db: ReturnType<typeof fakeDb>, title: string) =>
  new EntityMatcher(db.client, passthroughEnricher).resolveOrCreateMasterProduct(
    candidateFor(title)
  );

const bt44: Hit = {
  master_id: 'm-44',
  name: 'Samsung Galaxy Watch8 44mm',
  model_key: 'samsung:galaxy-watch8-44mm:32gb',
  similarity: 0.95,
};
const bt40: Hit = {
  master_id: 'm-40',
  name: 'Samsung Galaxy Watch8 40mm',
  model_key: 'samsung:galaxy-watch8-40mm:32gb',
  similarity: 0.95,
};
const lte44: Hit = {
  master_id: 'm-44-lte',
  name: 'Samsung Galaxy Watch8 44mm LTE',
  model_key: 'samsung:galaxy-watch8-44mm-lte:32gb',
  similarity: 0.95,
};

test('Tier 2: an LTE 44 mm title never links into the 44 mm Bluetooth master, and the reverse', async () => {
  const lte = await resolve(
    fakeDb([{ ...bt44, similarity: 0.97 }], {}),
    'Samsung Galaxy Watch8 LTE 44mm'
  );
  assert.equal(lte.isNew, true);
  const bt = await resolve(
    fakeDb([{ ...lte44, similarity: 0.97 }], {}),
    'Samsung Galaxy Watch8 Bluetooth 44mm'
  );
  assert.equal(bt.isNew, true);
  // The same variant still links, so a re-crawl of its own listing is unchanged.
  assert.deepEqual(await resolve(fakeDb([lte44], {}), 'Samsung Galaxy Watch8 LTE 44mm'), {
    masterId: 'm-44-lte',
    isNew: false,
  });
  assert.deepEqual(await resolve(fakeDb([bt44], {}), 'Samsung Galaxy Watch8 44mm Bluetooth'), {
    masterId: 'm-44',
    isNew: false,
  });
});

test('Tier 2: a 40 mm title never links into the 44 mm master (two sizes, one name)', async () => {
  const result = await resolve(fakeDb([bt44], {}), 'Samsung Galaxy Watch8 40mm Bluetooth');
  assert.equal(result.isNew, true);
});

test('Tier 2: an unsized title takes the sized master with the most listings', async () => {
  // The 40 mm draft ranks first; the 44 mm master holds the listings.
  const db = fakeDb([bt40, bt44], { 'm-40': 0, 'm-44': 6 });
  assert.deepEqual(await resolve(db, 'Samsung Galaxy Watch8 GPS Chính Hãng'), {
    masterId: 'm-44',
    isNew: false,
  });
  assert.deepEqual(db.countQueries.sort(), ['m-40', 'm-44']);
  // An equal count keeps the trigram rank.
  assert.deepEqual(
    await resolve(
      fakeDb([bt40, bt44], { 'm-40': 2, 'm-44': 2 }),
      'Samsung Galaxy Watch8 GPS Chính Hãng'
    ),
    { masterId: 'm-40', isNew: false }
  );
  // A title offering both sizes is unsized too.
  assert.deepEqual(
    await resolve(fakeDb([bt40, bt44], { 'm-40': 1, 'm-44': 5 }), 'Samsung Galaxy Watch8 40/44mm'),
    { masterId: 'm-44', isNew: false }
  );
});

test('Tier 2: a sized title, or a listing count that fails, never reaches the count', async () => {
  const sized = fakeDb([bt40, bt44], { 'm-44': 6 });
  assert.deepEqual(await resolve(sized, 'Samsung Galaxy Watch8 40mm'), {
    masterId: 'm-40',
    isNew: false,
  });
  assert.deepEqual(sized.countQueries, []);
  // A count that fails leaves the trigram rank, never a throw.
  const failing = fakeDb([bt40, bt44], {}, true);
  assert.deepEqual(await resolve(failing, 'Samsung Galaxy Watch8 GPS Chính Hãng'), {
    masterId: 'm-40',
    isNew: false,
  });
  // Another brand's unsized watch makes no count either.
  const garmin = fakeDb(
    [
      {
        master_id: 'g1',
        name: 'Garmin Forerunner 265',
        model_key: 'garmin:forerunner-265:8gb',
        similarity: 0.95,
      },
      {
        master_id: 'g2',
        name: 'Garmin Forerunner 265S',
        model_key: 'garmin:forerunner-265s:8gb',
        similarity: 0.95,
      },
    ],
    {}
  );
  await resolve(garmin, 'Garmin Forerunner 265');
  assert.deepEqual(garmin.countQueries, []);
});
