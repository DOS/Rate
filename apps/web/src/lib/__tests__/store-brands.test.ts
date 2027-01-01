import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildOfferStoreBrandMap,
  formatStoreDisplayLabel,
  resolveOfferMerchantDisplay,
  resolveStoreBrand,
} from '../store-brands';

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

test('resolveOfferMerchantDisplay deduplicates identical merchant and store labels case-insensitively (#6921)', () => {
  const dmxSame = resolveOfferMerchantDisplay('dienmayxanh', 'Điện Máy Xanh');
  assert.equal(dmxSame.primaryLabel, 'Điện Máy Xanh');
  assert.equal(dmxSame.showStoreBadgeOnSecondLine, false);
  assert.equal(dmxSame.brand.monogram, 'DM');

  const dmxCaseWs = resolveOfferMerchantDisplay(
    'dienmayxanh',
    '  điện   máy  xanh  '
  );
  assert.equal(dmxCaseWs.primaryLabel, 'Điện Máy Xanh');
  assert.equal(dmxCaseWs.showStoreBadgeOnSecondLine, false);

  const dmxPlatformFallback = resolveOfferMerchantDisplay(
    'dienmayxanh',
    'dienmayxanh'
  );
  assert.equal(dmxPlatformFallback.primaryLabel, 'Điện Máy Xanh');
  assert.equal(dmxPlatformFallback.showStoreBadgeOnSecondLine, false);

  const dmxEmpty = resolveOfferMerchantDisplay('dienmayxanh', null);
  assert.equal(dmxEmpty.primaryLabel, 'Điện Máy Xanh');
  assert.equal(dmxEmpty.showStoreBadgeOnSecondLine, false);

  const shopeeSame = resolveOfferMerchantDisplay('shopee', 'shopee');
  assert.equal(shopeeSame.primaryLabel, 'Shopee');
  assert.equal(shopeeSame.showStoreBadgeOnSecondLine, false);

  const shopeeDistinct = resolveOfferMerchantDisplay(
    'shopee',
    'Apple Flagship Store'
  );
  assert.equal(shopeeDistinct.primaryLabel, 'Apple Flagship Store');
  assert.equal(shopeeDistinct.showStoreBadgeOnSecondLine, true);
  assert.equal(shopeeDistinct.brand.label, 'Shopee');

  const dmxBranch = resolveOfferMerchantDisplay(
    'dienmayxanh',
    'Điện Máy Xanh Quận 1'
  );
  assert.equal(dmxBranch.primaryLabel, 'Điện Máy Xanh Quận 1');
  assert.equal(dmxBranch.showStoreBadgeOnSecondLine, true);

  const tgddAlias = resolveOfferMerchantDisplay('tgdd', 'thegioididong');
  assert.equal(tgddAlias.primaryLabel, 'Thế Giới Di Động');
  assert.equal(tgddAlias.showStoreBadgeOnSecondLine, false);

  const shopeeDomain = resolveOfferMerchantDisplay('shopee', 'Shopee.vn');
  assert.equal(shopeeDomain.primaryLabel, 'Shopee');
  assert.equal(shopeeDomain.showStoreBadgeOnSecondLine, false);

  const shopeeSlashSeller = resolveOfferMerchantDisplay(
    'shopee',
    'Shopee / Apple Store'
  );
  assert.equal(shopeeSlashSeller.primaryLabel, 'Shopee / Apple Store');
  assert.equal(shopeeSlashSeller.showStoreBadgeOnSecondLine, true);

  const shopeeUnicodeSeller = resolveOfferMerchantDisplay(
    'shopee',
    'Shopee 旗舰店'
  );
  assert.equal(shopeeUnicodeSeller.primaryLabel, 'Shopee 旗舰店');
  assert.equal(shopeeUnicodeSeller.showStoreBadgeOnSecondLine, true);
});

test('buildOfferStoreBrandMap builds compact tiles and guards hostile/invalid inputs (#7092)', () => {
  const sparse: { platform?: unknown }[] = [];
  sparse[0] = { platform: 'shopee' };
  sparse[2] = { platform: 'cellphones.com.vn' };
  assert.deepEqual(Object.keys(buildOfferStoreBrandMap(sparse)).sort(), [
    'cellphones.com.vn',
    'shopee',
  ]);

  const map = buildOfferStoreBrandMap([
    { platform: 'shopee' },
    { platform: 'cellphones.com.vn' },
    { platform: 'shopee' },
    { platform: '' },
    { platform: 123 },
    { platform: '__proto__' },
    { platform: 'constructor' },
    { platform: 'prototype' },
    { platform: 'toString' },
    { platform: 'valueOf' },
    { platform: 'hasOwnProperty' },
    {},
    null as unknown as { platform?: unknown },
    Object.create({ platform: 'lazada' }) as { platform?: unknown },
  ]);

  assert.deepEqual(Object.keys(map).sort(), ['cellphones.com.vn', 'shopee']);
  assert.deepEqual(map['shopee'], {
    key: 'shopee',
    monogram: 'S',
    badgeClass: 'bg-orange-700 text-zinc-50',
  });
  assert.deepEqual(map['cellphones.com.vn'], {
    key: 'cellphones',
    monogram: 'S',
    badgeClass: 'bg-red-700 text-zinc-50',
  });
  assert.equal(Object.hasOwn(map, '__proto__'), false);
  assert.equal(Object.hasOwn(map, 'constructor'), false);
  assert.equal(Object.hasOwn(map, 'prototype'), false);
  assert.equal(Object.hasOwn(map, 'toString'), false);
  assert.equal(Object.hasOwn(map, 'lazada'), false);
  assert.deepEqual(
    buildOfferStoreBrandMap(
      'not-an-array' as unknown as { platform?: unknown }[]
    ),
    {}
  );
});
