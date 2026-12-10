/**
 * DOS/Rate#2543: avakids lists `Sữa bột Similac Total Protection 0+` as a 380 g and an 800 g tin
 * under one title and states the pack only in `metadata.custom_fields.weight_or_size`. The
 * listings below are the live ones.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EntityMatcher } from '../entity-matcher.js';
import {
  ProductNormalizer,
  formulaPackQualifier,
  formulaTitleNeedsPack,
  type NormalizedProductCandidate,
} from '../product-normalizer.js';
import { ShopeeIngestionPipeline } from '../shopee-to-supabase.js';
import { conflictingVariantAttributes } from '../variant-attributes.js';
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import type { RateSupabaseClient } from '../types.js';

const normalizer = new ProductNormalizer();
const normalize = (title: string, weight: string | undefined, price = 337_000) =>
  normalizer.normalize({
    categorySlug: 'mother-baby',
    platform: 'avakids',
    itemId: '1',
    shopId: '2',
    title,
    priceMin: price,
    priceMax: price,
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
    metadata: weight
      ? { badges: ['0 - 12 tháng', weight], custom_fields: { weight_or_size: weight } }
      : {},
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]);

test('the same title with 380 g and 800 g lands on two masters', () => {
  const small = normalize('Sữa bột Similac Total Protection 0+', '380g');
  const large = normalize('Sữa bột Similac Total Protection 0+', '800g', 706_000);
  assert.equal(small.item_key, 'similac:sua-bot-total-protection-0-plus-380g');
  assert.equal(large.item_key, 'similac:sua-bot-total-protection-0-plus-800g');
  assert.notEqual(small.item_key, large.item_key);
  // The name carries the pack, so the page title and the offers describe one tin.
  assert.match(small.name, /380g/);
  assert.match(large.name, /800g/);
});

test('a combo keeps its own key and a title with a pack is left alone', () => {
  const combo = normalize('Combo 2 sữa bột Similac Total Protection 0+', '800g-combo2', 1_570_000);
  assert.equal(combo.item_key, 'similac:combo-2-sua-bot-total-protection-0-plus');
  const titled = normalize('Sữa bột Similac Total Protection 0+ 800g', '800g', 706_000);
  assert.equal(
    titled.item_key,
    normalize('Sữa bột Similac Total Protection 0+ 800g', undefined).item_key
  );
  assert.doesNotMatch(titled.model_key, /800g-800g/);
});

test('a pack written as 1,2kg in the title is left alone', () => {
  const meta = { custom_fields: { weight_or_size: '1200g' } };
  assert.equal(
    formulaPackQualifier('mother-baby', 'Sữa Bột Anlene Hương Vanilla (Hộp Giấy 1,2kg)', meta),
    ''
  );
});

test('the 5G line name is not a pack', () => {
  assert.equal(
    formulaPackQualifier('mother-baby', 'Sữa bột Similac 5G 2+', {
      custom_fields: { weight_or_size: '800g' },
    }),
    '800g'
  );
});

test('no stored pack, a non-formula title or another category adds nothing', () => {
  assert.equal(formulaPackQualifier('mother-baby', 'Sữa bột Similac Total Protection 0+', {}), '');
  assert.equal(
    formulaPackQualifier('mother-baby', 'Tã quần Bobby Size L', {
      custom_fields: { weight_or_size: '800g' },
    }),
    ''
  );
  assert.equal(
    formulaPackQualifier('cosmetics', 'Sữa bột Similac', {
      custom_fields: { weight_or_size: '800g' },
    }),
    ''
  );
  assert.equal(formulaPackQualifier('mother-baby', 'Sữa bột Similac', undefined), '');
  assert.equal(
    formulaPackQualifier('mother-baby', 'Sữa bột Similac', {
      custom_fields: { weight_or_size: '10g' },
    }),
    ''
  );
  assert.equal(
    formulaPackQualifier('mother-baby', 'Sữa bột Similac', {
      custom_fields: { weight_or_size: '1200g' },
    }),
    '1200g'
  );
});

/**
 * Every published Production listing whose title says formula milk and whose
 * `weight_or_size` is a plain pack (19 listings on 16 masters, read-only audit of 2026-12-04).
 * Only the three packless Similac titles take a pack; the rest, the three Anlene "Bao bì mới"
 * titles included, name the pack themselves and keep their key.
 */
const LIVE_FORMULA_LISTINGS: ReadonlyArray<readonly [string, string, boolean]> = [
  ['Sữa A2 Platinum Premium Infant Formula số 3 900g', '900g', false],
  ['Sữa A2 Platinum Premium Infant Formula số 4 900g', '900g', false],
  ['Bao bì mới - Sữa Bột Anlene Hương Vanilla (Hộp Thiếc 800g)', '800g', false],
  ['Bao bì mới - Sữa Bột Anlene Gold Hương Vanilla (Hộp Thiếc 800g)', '800g', false],
  ['Bao bì mới - Sữa Bột Anlene Gold Hương Vanilla (Hộp giấy 1200g)', '1200g', false],
  ['Sữa Bột Anlene Hương Vanilla (Hộp Giấy 1,2kg)', '1200g', false],
  [
    'Sữa Bột Enfagrow A+ Neuropro 3 830g với DHA giúp phát triển não bộ cho trẻ từ 1-3 tuổi',
    '830g',
    false,
  ],
  ['Sữa Bột Frisolac Gold 3 800g (Dành Cho Trẻ Từ 1 - 2 Tuổi)', '800g', false],
  ['Sữa bột Friso Pro số 3 (cho bé trên 2 tuổi) 800g', '800g', false],
  ['Sữa bột Nutifood GrowPLUS+ Cao Lớn Vượt Trội trên 1 tuổi Lon 800g', '800g', false],
  [
    'Sữa bột Nutifood Sweden GrowPLUS+ Tiêu Hóa (Xanh Nhạt) 0+ - Tiêu hóa khỏe, tăng cân (Lon 800g)',
    '800g',
    false,
  ],
  [
    'Sữa bột Nestlé NAN OPTIPRO PLUS 1 800g/lon với 5HMO Sản Xuất Tại Thụy Sĩ (0 - 6 tháng)',
    '800g',
    false,
  ],
  [
    'Sữa bột Nestlé NAN SUPREMEPRO 1 800g nhập khẩu Đức với 5HMO & đạm Gentle Optipro ( Dành cho trẻ từ 0 - 12 tháng tuổi)',
    '800g',
    false,
  ],
  ['Sữa bột Similac 5G 2+', '800g', true],
  ['Sữa bột Similac Total Protection 0+', '380g', true],
  ['Sữa bột Similac Total Protection 0+', '800g', true],
  ['Sữa bột Similac Total Protection 2+', '800g', true],
  ['Sữa Bột Värna Diabetes lon 850g', '850g', false],
  [
    'Sữa bột cho người lớn tuổi Vinamilk Sure Prevent 900g (Hộp thiếc) - bổ sung dinh dưỡng và tăng cường sức khỏe',
    '900g',
    false,
  ],
];

test('live audit: only the packless Similac titles change key, the Anlene ones do not', () => {
  for (const [title, weight, changes] of LIVE_FORMULA_LISTINGS) {
    const meta = { custom_fields: { weight_or_size: weight } };
    const withPack = normalize(title, weight);
    const without = normalizer.normalize({
      ...({
        categorySlug: 'mother-baby',
        platform: 'tiki',
        itemId: '1',
        shopId: '2',
        title,
        priceMin: 500_000,
        priceMax: 500_000,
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
      } as object),
    } as unknown as Parameters<ProductNormalizer['normalize']>[0]);
    assert.equal(formulaPackQualifier('mother-baby', title, meta) !== '', changes, title);
    assert.equal(withPack.model_key !== without.model_key, changes, title);
  }
  const anlene = normalize(
    'Bao bì mới - Sữa Bột Anlene Gold Hương Vanilla (Hộp giấy 1200g)',
    '1200g'
  );
  // The "Bao bì mới" label is dropped, so the tin keys by its product and pack (DOS/Rate#3490).
  assert.equal(anlene.model_key, 'anlene:sua-bot-gold-huong-vanilla-hop-giay-1200g:unknown');
});

test('a pack written "400 gam" or "gram" in the title is a pack', () => {
  assert.equal(formulaTitleNeedsPack('Sữa bột Nan Optipro 400 gam'), false);
  assert.equal(formulaTitleNeedsPack('Sữa bột Nan Optipro 400gram'), false);
  assert.equal(formulaTitleNeedsPack('Sữa bột Nan Optipro 400 gr'), false);
  assert.equal(formulaTitleNeedsPack('Sữa bột Similac 5G 2+'), true);
  assert.equal(
    formulaPackQualifier('mother-baby', 'Sữa bột Nan Optipro 400 gam', {
      custom_fields: { weight_or_size: '400g' },
    }),
    ''
  );
  assert.ok(
    conflictingVariantAttributes('Sữa bột Nan 400 gam', 'Sữa bột Nan 800g', 'mother-baby').includes(
      'pack'
    )
  );
  assert.deepEqual(
    conflictingVariantAttributes('Sữa bột Nan 800 gam', 'Sữa bột Nan 800g', 'mother-baby'),
    []
  );
});

test('a name with a pack and a name without never link, in both directions', () => {
  const packed = 'Similac Sữa bột Total Protection 0+ 800g';
  const packless = 'Similac Sữa bột Total Protection 0+';
  assert.deepEqual(conflictingVariantAttributes(packless, packed, 'mother-baby'), ['pack']);
  assert.deepEqual(conflictingVariantAttributes(packed, packless, 'mother-baby'), ['pack']);
  // Two packless names, and other categories, are as before.
  assert.deepEqual(conflictingVariantAttributes(packless, packless, 'mother-baby'), []);
  assert.deepEqual(conflictingVariantAttributes(packless, packed, 'cosmetics'), []);
});

const passthroughEnricher = {
  enrichCandidate: async <T>(candidate: T) => candidate,
} as unknown as AiSpecEnricher;

/** A database whose only trigram hit (0.95) is `match`; every other read finds nothing. */
function fakeMatchDb(match: { master_id: string; name: string; model_key: string }) {
  const chain = (answer: () => unknown) => {
    const b: Record<string, unknown> = {};
    for (const n of [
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
      b[n] = () => b;
    }
    b.maybeSingle = () => Promise.resolve(answer());
    b.single = () => Promise.resolve(answer());
    b.then = (resolve: (r: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(answer()).then(resolve, reject);
    return b;
  };
  return {
    from: () => {
      const make = (upsert: boolean) =>
        chain(() =>
          upsert ? { data: [{ id: 'new-master' }], error: null } : { data: null, error: null }
        );
      return {
        select: () => make(false),
        upsert: () => make(true),
        insert: () => make(true),
        update: () => make(false),
      };
    },
    rpc: (fn: string) =>
      Promise.resolve({
        data: fn === 'match_master_product' ? [{ ...match, similarity: 0.95 }] : [],
        error: null,
      }),
  } as unknown as RateSupabaseClient;
}

test('a metadata-less re-crawl of the 380 g listing does not fuzzy-link to the 800 g master', async () => {
  const master800 = {
    master_id: 'master-800g',
    name: 'Similac Sữa bột Total Protection 0+ 800g',
    model_key: 'similac:sua-bot-total-protection-0-plus-800g:unknown',
  };
  // The crawl lost the pack: the candidate is packless (old key), the master names 800 g.
  const result = await new EntityMatcher(
    fakeMatchDb(master800),
    passthroughEnricher
  ).resolveOrCreateMasterProduct(
    normalizer.normalize({
      categorySlug: 'mother-baby',
      platform: 'avakids',
      itemId: '9',
      shopId: '2',
      title: 'Sữa bột Similac Total Protection 0+',
      priceMin: 337_000,
      priceMax: 337_000,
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
    } as unknown as Parameters<ProductNormalizer['normalize']>[0]) as NormalizedProductCandidate
  );
  assert.equal(result.isNew, true);
  assert.notEqual(result.masterId, 'master-800g');
});

test('a metadata-less re-crawl takes the pack of the stored listing, so the key is stable', async () => {
  const reads: string[] = [];
  const stored = (metadata: unknown) => ({
    from: (table: string) => {
      reads.push(table);
      const b: Record<string, unknown> = {};
      for (const n of ['select', 'eq']) b[n] = () => b;
      b.maybeSingle = () =>
        Promise.resolve({ data: metadata === undefined ? null : { metadata }, error: null });
      return b;
    },
  });
  const pipeline = (client: unknown) => {
    const p = Object.create(ShopeeIngestionPipeline.prototype) as Record<string, unknown>;
    p.supabase = client;
    return p as unknown as {
      withStoredFormulaPack: <
        T extends {
          title: string;
          platform?: string;
          itemId: string;
          metadata?: unknown;
          categorySlug?: string | null;
        },
      >(
        product: T
      ) => Promise<T>;
    };
  };
  const crawl = {
    title: 'Sữa bột Similac Total Protection 0+',
    platform: 'avakids',
    itemId: '1052846000842',
    metadata: { badges: [], externalId: 'x' },
  };
  const merged = await pipeline(
    stored({ custom_fields: { weight_or_size: '380g' } })
  ).withStoredFormulaPack(crawl);
  assert.deepEqual(merged.metadata, {
    badges: [],
    externalId: 'x',
    custom_fields: { weight_or_size: '380g' },
  });
  assert.equal(formulaPackQualifier('mother-baby', crawl.title, merged.metadata), '380g');
  // No stored pack: the crawl is untouched. A pack in the title or in the crawl's own metadata
  // reads nothing at all.
  assert.equal(await pipeline(stored(undefined)).withStoredFormulaPack(crawl), crawl);
  reads.length = 0;
  const titled = { ...crawl, title: 'Sữa bột Similac Total Protection 0+ 380 gam' };
  assert.equal(await pipeline(stored({})).withStoredFormulaPack(titled), titled);
  const own = { ...crawl, metadata: { custom_fields: { weight_or_size: '800g' } } };
  assert.equal(await pipeline(stored({})).withStoredFormulaPack(own), own);
  // Another category than mother-baby reads nothing either.
  const other = { ...crawl, categorySlug: 'cosmetics' };
  assert.equal(await pipeline(stored({})).withStoredFormulaPack(other), other);
  assert.deepEqual(reads, []);
});
