/**
 * DOS/Rate#4978: a monitor accessory named with a qualifier ("Portable Monitor protective
 * case", "ZenScreen carrying sleeve") is an accessory, not the monitor. A case or bag that
 * comes with the monitor ("kèm bao da", "with protective case") keeps the monitor.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { detectCategorySlug, isAccessoryTitle, ProductNormalizer } from '../product-normalizer.js';
import type { ShopeeProduct } from '../types.js';
import { assertLinearTime, REDOS_LINEAR_OPTIONS } from './timing.js';

function makeProduct(title: string): ShopeeProduct {
  return {
    platform: 'tiktok',
    itemId: '4978-item',
    shopId: '4978-shop',
    url: 'https://example.vn/4978',
    title,
    priceMin: 250_000,
    priceMax: 250_000,
    currency: 'VND',
    historicalSold: 0,
    images: [],
    ratingStar: 0,
    ratingCount: 0,
    models: [],
    attributes: [],
    shop: { shopId: '4978-shop', name: 'Shop', isMall: false },
    reviews: [],
  } as ShopeeProduct;
}

const normalizer = new ProductNormalizer();

test('#4978 qualified monitor accessories are accessories and get no product key', () => {
  const accessories = [
    'ASUS ZenScreen MB166C Portable Monitor protective case compatible with ZenScreen MB166C',
    'ASUS ZenScreen MB166C Portable Monitor protective case',
    'ASUS ZenScreen MB166C Portable Monitor (15.6 inch) hard carrying case',
    'ARZOPA Z1C Portable Monitor 15.6 inch carrying sleeve',
    'ASUS ZenScreen MB166C travel bag',
    'ARZOPA Z1C Portable Monitor tempered glass',
    'ARZOPA Z1C Portable Monitor tempered glass screen protector',
    'ARZOPA Z1C Portable Monitor screen film',
    'ARZOPA Z1C Portable Monitor case compatible with iPad',
    'Màn hình di động ASUS ZenScreen MB166C 15,6 inch protective case',
    'Protective case for ASUS ZenScreen MB166C portable monitor',
    'ASUS protective case for ZenScreen MB166C',
    'ASUS Carrying sleeve for ZenScreen MB166C portable monitor',
    'ARZOPA portable monitor travel bag for laptop',
    'Dell UltraSharp U2723QE monitor protective cover',
    'ASUS ProArt PA278CV Monitor tempered glass',
    'Samsung Odyssey G5 gaming monitor protective film',
    'ASUS ZenScreen MB166C Portable Monitor protective case - black',
    'ASUS ZenScreen MB166C Portable Monitor protective case (black)',
    'ASUS ZenScreen MB166C Portable Monitor protective case 15.6 inch',
    'ASUS ZenScreen MB166C Portable Monitor protective case | Chính hãng',
    'ASUS ZenScreen MB166C Portable Monitor EVA hard shell case',
    'ASUS ZenScreen MB166C Portable Monitor neoprene sleeve bag',
    'ASUS ZenScreen MB166C Portable Monitor tempered glass 9H',
    'ARZOPA Portable Monitor screen protector film',
    'ASUS ZenScreen carrying sleeve for 15.6 inch laptop',
    '[Hàng mới] Carrying sleeve for 15.6 inch portable monitor',
  ];
  for (const title of accessories) {
    assert.equal(isAccessoryTitle(title, 'monitors'), true, title);
    assert.equal(normalizer.normalize(makeProduct(title)).keyable, false, title);
  }
});

test('#4978 a monitor sold with a case, bag or film stays the monitor', () => {
  const monitors = [
    'Màn hình di động ARZOPA Z1C kèm bao da',
    'Màn hình di động ARZOPA Z1C tặng túi chống sốc',
    'Màn hình di động ARZOPA Z1C kèm protective case',
    'Màn hình di động ARZOPA Z1C tặng travel bag',
    'ARZOPA Z1C Portable Monitor with protective case',
    'ARZOPA Z1C Portable Monitor 15.6 inch, protective case included',
    'ARZOPA Z1C Portable Monitor protective case included',
    'ARZOPA Z1C Portable Monitor + carrying sleeve',
    'ARZOPA Z1C Portable Monitor (protective case included)',
    'ARZOPA Z1C Portable Monitor 15.6 inch tempered glass panel',
    'ARZOPA Z1C Portable Monitor 15.6 inch tempered glass touchscreen',
    'ARZOPA Z1C Portable Monitor 15.6 inch tempered glass, FHD',
    'ARZOPA Z1C Portable Monitor 15.6 inch FHD matte anti-glare film',
    'ARZOPA Z1C Portable Monitor 15.6 inch IPS leather cover stand',
    'ARZOPA Z1C Portable Monitor 15.6 inch magnetic leather cover',
    'ARZOPA Z1C Portable Monitor smart protective cover',
    'ARZOPA Z1C Portable Monitor incl. protective case',
    'ARZOPA Z1C Portable Monitor w/ protective case',
    'Màn hình di động ARZOPA Z1C sẵn protective cover',
    'ARZOPA Z1C Portable Monitor built-in protective cover',
    'Màn hình di động ARZOPA Z1C miễn phí travel bag',
  ];
  for (const title of monitors) {
    assert.equal(detectCategorySlug(title), 'monitors', title);
    assert.equal(isAccessoryTitle(title, 'monitors'), false, title);
    const normalized = normalizer.normalize(makeProduct(title));
    assert.notEqual(normalized.keyable, false, title);
    assert.ok(normalized.model_key.startsWith('arzopa:z1c'), `${title}: ${normalized.model_key}`);
  }
});

test('#4978 a desktop monitor that lists a film or glass feature stays the monitor', () => {
  const monitors = [
    'Dell UltraSharp U2424H 24 inch IPS monitor anti-glare film',
    'Màn hình máy tính LG 27MR400 IPS 100Hz protective film',
    'Samsung Odyssey G5 27 inch gaming monitor tempered glass stand',
    'ViewSonic VA2432 monitor 24 inch IPS tempered glass base',
  ];
  for (const title of monitors) {
    assert.equal(detectCategorySlug(title), 'monitors', title);
    assert.equal(isAccessoryTitle(title, 'monitors'), false, title);
    assert.notEqual(normalizer.normalize(makeProduct(title)).keyable, false, title);
  }
});

test('#4978 a phone or tablet with a glass or case word is not a monitor accessory', () => {
  assert.equal(
    isAccessoryTitle('Samsung Galaxy S24 256GB màn hình AMOLED tempered glass', 'smartphones'),
    false
  );
  assert.equal(
    isAccessoryTitle('Apple iPad Air M2 màn hình 11 inch protective case', 'tablets'),
    false
  );
});

test('#4978 the accessory patterns stay linear on hostile titles', () => {
  assertLinearTime(
    'qualified monitor accessory patterns',
    count => {
      const payloads = [
        `portable monitor ${'hard '.repeat(Math.floor(count / 5))}`,
        `portable monitor ${'('.repeat(count)}protective case`,
        `portable monitor ${'monitor '.repeat(Math.floor(count / 8))}`,
        `portable monitor${' '.repeat(count)}protective case`,
      ];
      return () => {
        for (const payload of payloads) {
          detectCategorySlug(payload);
          isAccessoryTitle(payload, 'monitors');
        }
      };
    },
    40_000,
    REDOS_LINEAR_OPTIONS
  );
});
