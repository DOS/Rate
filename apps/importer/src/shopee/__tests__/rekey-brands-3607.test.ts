import assert from 'node:assert/strict';
import test from 'node:test';

import { ProductNormalizer, storageFromProductUrl } from '../product-normalizer.js';

// DOS/Rate#3607: the rekey audit (#3519 review) proposed `khac:` for masters whose brand
// sits mid-title, and read the TV OS "Google" as a brand.
const normalizer = new ProductNormalizer();
const keyOf = (title: string): string | null => {
  const r = normalizer.normalize({
    itemId: 'x',
    shopId: 'x',
    title,
    priceMin: 1,
    priceMax: 1,
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]);
  return r.keyable === false ? null : r.model_key;
};
const brandOf = (title: string): string | undefined => keyOf(title)?.split(':')[0];

test('a brand in the middle of a title is read from the known-brand list', () => {
  assert.equal(brandOf('Viên uống Costar Omega 3 hỗ trợ giảm mỡ máu (Hộp 365 viên)'), 'costar');
  assert.equal(
    brandOf('Viên Uống OstroVit ADEK Bổ Sung Vitamin A D3 E K2 MK7 Hộp 200 Viên'),
    'ostrovit'
  );
});

test("a common word in another brand's title is not read as a brand", () => {
  assert.notEqual(brandOf('Viên uống bổ sung Vitamin giảm acnes Nutrimed 60 viên'), 'acnes');
  assert.notEqual(brandOf('Serum Rejoice Skin Glow Dr.Jart+ 30ml'), 'rejoice');
});

test('"Google" in a TV title is the OS, not the brand', () => {
  assert.equal(
    brandOf('Google Ti vi QD-MiniLED 4K Coocaa 55 Inch 55V75 - HÀNG CHÍNH HÃNG'),
    'coocaa'
  );
});

test('a Pixel phone is still a Google phone', () => {
  assert.equal(brandOf('Google Pixel 9 Pro XL 256GB'), 'google');
  assert.equal(brandOf('Pixel 9 Pro 128GB chính hãng'), 'google');
});

test('"1.0 HP" on an air conditioner is horsepower, not the HP brand', () => {
  assert.equal(brandOf('Máy lạnh Mijia 1.0 HP inverter'), 'xiaomi');
  assert.equal(brandOf('Nagakawa Inverter 1 HP NIS-C09R2T62'), 'nagakawa');
});

test('the storage a url slug names is read when the title names none', () => {
  assert.equal(storageFromProductUrl('https://example.com/oppo-find-x10-pro-12gb-512gb'), 512);
  assert.equal(storageFromProductUrl('https://example.com/oppo-find-x10-256gb'), 256);
  assert.equal(storageFromProductUrl('https://example.com/oppo-find-x10'), null);
});
