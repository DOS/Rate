/**
 * DOS/Rate#2543: avakids lists `Sữa bột Similac Total Protection 0+` as a 380 g and an 800 g tin
 * under one title and states the pack only in `metadata.custom_fields.weight_or_size`. The
 * listings below are the live ones.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer, formulaPackQualifier } from '../product-normalizer.js';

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
