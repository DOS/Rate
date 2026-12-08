import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatStoreDisplayLabel, resolveStoreBrand } from '../store-brands';

test('resolveStoreBrand resolves Vietnamese platforms and domains with crisp monograms', () => {
  assert.equal(resolveStoreBrand('shopee').label, 'Shopee');
  assert.equal(resolveStoreBrand('https://www.shopee.vn/foo').key, 'shopee');
  assert.equal(resolveStoreBrand('mediamart').monogram, 'MM');
  assert.equal(resolveStoreBrand('fptshop.com.vn').label, 'FPT Shop');
  assert.equal(resolveStoreBrand('cellphones.com.vn').label, 'CellphoneS');
  assert.equal(resolveStoreBrand('tgdd').label, 'Thế Giới Di Động');
  assert.equal(resolveStoreBrand('topzone').monogram, 'TZ');
  assert.equal(resolveStoreBrand('viettelstore').label, 'Viettel Store');
  assert.equal(resolveStoreBrand('phongvu').monogram, 'PV');
});

test('formatStoreDisplayLabel deduplicates single-retailer names and preserves marketplace sellers', () => {
  const mm = formatStoreDisplayLabel('mediamart', 'MediaMart');
  assert.equal(mm.storeLabel, 'MediaMart');
  assert.equal(mm.sellerName, null);

  const fpt = formatStoreDisplayLabel(
    'fptshop',
    'FPT Shop Hệ Thống Bán Lẻ Kỹ Thuật Số'
  );
  assert.equal(fpt.storeLabel, 'FPT Shop');
  assert.equal(fpt.sellerName, null);
  assert.equal(fpt.tooltip, 'FPT Shop Hệ Thống Bán Lẻ Kỹ Thuật Số');

  const shopeeMall = formatStoreDisplayLabel('shopee', 'Apple Flagship Store');
  assert.equal(shopeeMall.storeLabel, 'Shopee');
  assert.equal(shopeeMall.sellerName, 'Apple Flagship Store');

  const shopeeSame = formatStoreDisplayLabel('shopee', 'Shopee');
  assert.equal(shopeeSame.storeLabel, 'Shopee');
  assert.equal(shopeeSame.sellerName, null);
});

test('resolveStoreBrand guards prototype keys, control chars, and non-string inputs', () => {
  for (const hostile of [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    null,
    undefined,
    123,
  ]) {
    const meta = resolveStoreBrand(hostile);
    assert.equal(typeof meta.key, 'string');
    assert.ok(meta.key.length > 0);
    assert.notEqual(meta.key, '__proto__');
    assert.notEqual(meta.key, 'constructor');
  }
  const cleaned = formatStoreDisplayLabel('shopee\u0000', 'Apple\u0007 Store');
  assert.equal(cleaned.brand.key, 'shopee');
  assert.equal(cleaned.sellerName, 'Apple Store');
});
