/**
 * DOS/Rate#3490: three different Anlene tins (Vanilla 800g, Gold Vanilla 800g, Gold Vanilla
 * 1200g, 407k to 625k) shared one `anlene:bao-bi-moi` master because the leading packaging label
 * "Bao bì mới" was read as the model. The titles are the live Tiki titles.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer, stripLeadingPackagingLabel } from '../product-normalizer.js';

const normalizer = new ProductNormalizer();
const keyOf = (title: string, categorySlug = 'mother-baby'): string =>
  normalizer.normalize({
    categorySlug,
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
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]).model_key;

test('the three live Anlene tins key to three masters, not one "Bao bì mới"', () => {
  const keys = [
    'Bao bì mới - Sữa Bột Anlene Hương Vanilla (Hộp Thiếc 800g)',
    'Bao bì mới - Sữa Bột Anlene Gold Hương Vanilla (Hộp Thiếc 800g)',
    'Bao bì mới - Sữa Bột Anlene Gold Hương Vanilla (Hộp giấy 1200g)',
  ].map(title => keyOf(title));
  assert.equal(new Set(keys).size, 3, keys.join(', '));
  for (const key of keys) assert.doesNotMatch(key, /bao-bi-moi/);
  assert.equal(keys[1], 'anlene:sua-bot-gold-huong-vanilla-hop-thiec-800g:unknown');
});

test('the label alone changes nothing: the same title without it keys the same', () => {
  assert.equal(
    keyOf('Bao bì mới - Sữa Bột Anlene Gold Hương Vanilla (Hộp Thiếc 800g)'),
    keyOf('Sữa Bột Anlene Gold Hương Vanilla (Hộp Thiếc 800g)')
  );
  assert.equal(keyOf('Bao bì mới Sữa bột Similac 5G 2+ 800g'), keyOf('Sữa bột Similac 5G 2+ 800g'));
});

test('only a leading label in mother-baby is stripped', () => {
  assert.equal(
    stripLeadingPackagingLabel('Bao bì mới - Sữa Bột Anlene', 'mother-baby'),
    'Sữa Bột Anlene'
  );
  assert.equal(
    stripLeadingPackagingLabel('Sữa Bột Anlene Gold - Bao bì mới', 'mother-baby'),
    'Sữa Bột Anlene Gold - Bao bì mới'
  );
  assert.equal(
    stripLeadingPackagingLabel('Bao bì mới - Sữa Bột Anlene', 'smartphones'),
    'Bao bì mới - Sữa Bột Anlene'
  );
  // A title that is only the label keeps it.
  assert.equal(stripLeadingPackagingLabel('Bao bì mới', 'mother-baby'), 'Bao bì mới');
});
