/**
 * DOS/Rate#2543 (from the #3476 review): a 2-can Similac combo sat on the single-can 800 g master
 * because the matcher compared pack weights only and "Combo 2 ... 800g" shares 800 g with the
 * one-can title. A tin count the names state differently is another offer. The titles are the
 * live avakids titles.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EntityMatcher } from '../entity-matcher.js';
import { ProductNormalizer, type NormalizedProductCandidate } from '../product-normalizer.js';
import { conflictingVariantAttributes, readVariantAttributes } from '../variant-attributes.js';
import type { AiSpecEnricher } from '../ai-spec-enricher.js';
import type { RateSupabaseClient } from '../types.js';

const normalizer = new ProductNormalizer();
const candidateFor = (title: string): NormalizedProductCandidate =>
  normalizer.normalize({
    categorySlug: 'mother-baby',
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 1_334_000,
    priceMax: 1_334_000,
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

const conflicts = (a: string, b: string) => conflictingVariantAttributes(a, b, 'mother-baby');

test('readVariantAttributes: the tin count a name states', () => {
  const count = (name: string) => readVariantAttributes(name).packCount;
  assert.equal(count('Combo 2 sữa bột Similac Total Protection 0+ 800g (0 -12 tháng)'), 2);
  assert.equal(count('Combo 6 hộp sữa bột Similac Total Protection 2+'), 6);
  assert.equal(count('Sữa bột Similac 5G 2+ 800g x 2 lon'), 2);
  assert.equal(count('Thùng 6 lon sữa bột Similac Total Protection 0+ 800g'), 6);
  assert.equal(count('Combo 2 lon Sữa bột NAN Optipro Plus 1 800g'), 2);
  assert.equal(count('Lốc 3 hộp sữa Vinamilk 180ml'), 3);
  // No count, a count of one, a stage, an age range, a pack weight or a promo state one tin.
  assert.equal(count('Sữa bột Similac Total Protection 0+ 800g'), 1);
  assert.equal(count('Sữa bột Similac Total Protection 0+ (0 - 12 tháng)'), 1);
  assert.equal(count('Sữa Nan Optipro Plus số 2 6HMO 800g'), 1);
  assert.equal(count('Sữa A2 Platinum số 3 hộp 900g'), 1);
  assert.equal(count('Sữa bột Anlene (Hộp Giấy 1,2kg)'), 1);
  assert.equal(count('Sữa bột Similac 5G 2+ 1 lon 800g'), 1);
  assert.equal(count('Combo 2 tháng sữa bột'), 1);
  // An age range before a container word, and a gift beside the tin, are not the tin count.
  assert.equal(count('Sữa Meiji 1-3 hộp 800g'), 1);
  assert.equal(count('Sữa bột Similac 800g tặng 2 hộp bột ăn dặm'), 1);
  assert.equal(count('Sữa bột Similac 800g 2 pack'), 2);
});

test('known limit: a bare stage number before a container word reads as a tin count', () => {
  // Pins today's behaviour so a later fix is deliberate: the split is the safe failure.
  assert.equal(readVariantAttributes('Sữa bột Friso Gold 3 lon 800g').packCount, 3);
  assert.deepEqual(conflicts('Sữa bột Friso Gold 3 lon 800g', 'Sữa bột Friso Gold 3 800g'), [
    'pack_count',
  ]);
  // The same title on both sides still links.
  assert.deepEqual(conflicts('Sữa bột Friso Gold 3 lon 800g', 'Sữa bột Friso Gold 3 lon 800g'), []);
});

test('a 2-can combo and a one-can title of the same weight conflict on pack_count', () => {
  const single = 'Similac Sữa bột Total Protection 0+ 800g';
  assert.deepEqual(
    conflicts('Combo 2 sữa bột Similac Total Protection 0+ 800g (0 -12 tháng)', single),
    ['pack_count']
  );
  assert.deepEqual(conflicts(single, 'Similac Combo 2 sữa bột Total Protection 0+ 800g'), [
    'pack_count',
  ]);
  assert.deepEqual(
    conflicts(
      'Combo 2 hộp Sữa bột Similac Total Protection 0+ 800g',
      'Similac Combo 3 hộp sữa bột 800g'
    ),
    ['pack_count']
  );
  // Same count and weight, or no count on either side, do not conflict.
  assert.deepEqual(
    conflicts('Combo 2 sữa bột Similac Total Protection 0+ 800g', 'Similac Combo 2 sữa bột 800g'),
    []
  );
  assert.deepEqual(conflicts(single, 'Sữa bột Similac Total Protection 0+ 800g'), []);
});

test('other categories are untouched by the tin count', () => {
  assert.deepEqual(
    conflictingVariantAttributes('Sữa rửa mặt Combo 2 chai', 'Sữa rửa mặt 1 chai', 'cosmetics'),
    []
  );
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

test('Tier 2 does not link a 2-can combo to the one-can 800 g master it scores 95% against', async () => {
  const single = {
    master_id: 'master-one-can',
    name: 'Similac Sữa bột Total Protection 0+ 800g',
    model_key: 'similac:sua-bot-total-protection-0-plus-800g:unknown',
  };
  const combo = await new EntityMatcher(
    fakeDb(single).client,
    passthroughEnricher
  ).resolveOrCreateMasterProduct(
    candidateFor('Combo 2 sữa bột Similac Total Protection 0+ 800g (0 -12 tháng)')
  );
  assert.equal(combo.isNew, true);
  assert.notEqual(combo.masterId, 'master-one-can');

  // The one-can title still links, so a re-crawl of the master's own listing is unchanged.
  const same = await new EntityMatcher(
    fakeDb(single).client,
    passthroughEnricher
  ).resolveOrCreateMasterProduct(candidateFor('Sữa bột Similac Total Protection 0+ 800g'));
  assert.deepEqual(same, { masterId: 'master-one-can', isNew: false });
});
