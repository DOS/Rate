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
    assert.equal(meta.key, 'store');
    assert.equal(meta.label, 'Store');
  }
  const cleaned = formatStoreDisplayLabel('shopee\u0000', 'Apple\u0007 Store');
  assert.equal(cleaned.brand.key, 'shopee');
  assert.equal(cleaned.sellerName, 'Apple Store');
});

test('resolveStoreBrand emits pure ASCII monograms and WCAG AA badge contrast', () => {
  const platforms = [
    'shopee',
    'lazada',
    'tiki',
    'cellphones',
    'fptshop',
    'tgdd',
    'dienmayxanh',
    'topzone',
    'viettelstore',
    'hoangha',
    'didongviet',
    'mediamart',
    'phongvu',
    'anphatpc',
    'clickbuy',
    'minhtuanmobile',
    'nguyenkim',
    'gearvn',
    'hacom',
    'concung',
    'hasaki',
    'longchau',
    'acfc',
    'dienmaycholon',
    'Đức Huy Mobile',
  ];
  for (const p of platforms) {
    const meta = resolveStoreBrand(p);
    assert.match(
      meta.monogram,
      /^[A-Z0-9]{1,2}$/,
      `${p} monogram (${meta.monogram}) must be pure ASCII`
    );
    assert.doesNotMatch(
      meta.badgeClass,
      /\bbg-(?:orange|sky|red|blue|rose|pink)-(?:500|600)\b/,
      `${p} badgeClass (${meta.badgeClass}) must use >= 4.5:1 contrast shade`
    );
  }
  assert.equal(resolveStoreBrand('dienmayxanh').monogram, 'DM');
  assert.equal(resolveStoreBrand('didongviet').monogram, 'DD');
  assert.equal(resolveStoreBrand('Đức Huy Mobile').monogram, 'DH');
});
