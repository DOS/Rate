/**
 * DOS/Rate#3495: retailer size forms the normalizer left as `:unknown` (28 listings of the 17
 * unsized drafts in DOS/Rate#3492): a bare `G` or `T` unit (`128G`, `16G/1T`), a RAM+ROM pair
 * joined by `+` or `|` (`6GB+256GB`, `24GB | SSD 512GB`), a RAM above 32GB over a TB storage
 * (`36GB 2TB`), an Apple Watch SE 3 title with no storage (one 64GB size), and a phone title with
 * no size whose product URL names it (`.../xiaomi-18-pro-12gb-512gb`). The titles are the live
 * listing titles.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer } from '../product-normalizer.js';

const normalizer = new ProductNormalizer();
const keyOf = (categorySlug: string, title: string, url = 'https://example.vn/p/1'): string =>
  normalizer.normalize({
    categorySlug,
    itemId: '1',
    shopId: '2',
    url,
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
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]).model_key as string;

test('a bare G or T unit names the storage', () => {
  const cases: Array<[string, string, string]> = [
    ['tablets', 'Apple iPad Air M4 11" WiFi 128G Tím', 'apple:ipad-air-m4-11:128gb'],
    ['tablets', 'Apple iPad Air M4 13" WiFi 128G Trắng Starlight', 'apple:ipad-air-m4-13:128gb'],
    [
      'laptops',
      'Laptop Apple MacBook Air MDHF4SA/A MBA 13.6 inch M5/10C/10GPU/16G/1T/35W/MDN',
      'apple:macbook-air-m5-13:1024gb',
    ],
    [
      'laptops',
      'Macbook Pro M5 14 inch 10CPU/10GPU/16G/1T/70W - [FUTUREWORLD-AAR]',
      'apple:macbook-pro-m5-14:1024gb',
    ],
    ['tablets', 'Samsung Galaxy Tab A11 4G (4GB+64G) X135G Bạc', 'samsung:galaxy-tab-a11:64gb'],
    ['tablets', 'Samsung Galaxy Tab A11 4G (4GB+64G) X135G Xám', 'samsung:galaxy-tab-a11:64gb'],
  ];
  for (const [cat, title, key] of cases) assert.equal(keyOf(cat, title), key, title);
});

test('a RAM+ROM pair joined by +, | or a space names the ROM', () => {
  const cases: Array<[string, string, string]> = [
    [
      'smartphones',
      'Điện thoại di động OPPO A7 Pro 5G 6GB+256GB CPH2931 Titan',
      'oppo:a7-pro:256gb',
    ],
    [
      'smartphones',
      'Điện thoại di động OPPO A7 Pro 5G 6GB+256GB CPH2931 Xanh DM',
      'oppo:a7-pro:256gb',
    ],
    ['smartphones', 'OPPO Reno16 F 5G 8GB+256GB', 'oppo:reno16-f:256gb'],
    ['smartphones', 'OPPO Reno16 F 5G 8GB+256GB CPH2859 Tím nhạt', 'oppo:reno16-f:256gb'],
    [
      'laptops',
      'Laptop Apple MacBook Air M5 13,6 inch Z1L9000QT (CPU 10 nhân | GPU 10 nhân | Liquid Retina | 24GB | SSD 512GB | Sky Blue)',
      'apple:macbook-air-m5-13:512gb',
    ],
    [
      'laptops',
      'MacBook Pro 14 inch M5 MDE14SA/A Space Black (Apple M5 | 10‑core GPU | 16GB | 1TB SSD)',
      'apple:macbook-pro-m5-14:1024gb',
    ],
    [
      'laptops',
      'MacBook Pro M5 Max 14 inch 2026 18CPU 32GPU 36GB 2TB | Chính hãng Apple Việt Nam',
      'apple:macbook-pro-m5-max-14:2048gb',
    ],
    [
      'laptops',
      'MacBook Pro M5 Max 14 inch 2026 18CPU 40GPU 128GB 2TB | Chính hãng Apple Việt Nam',
      // 2TB is the ROM; the 40GPU/128GB configuration is not the base one (DOS/Rate#3498).
      'apple:macbook-pro-m5-max-14-40gpu-128gb:2048gb',
    ],
    [
      'laptops',
      'MacBook Pro M5 Max 16 inch 2026 18CPU 40GPU 48GB 2TB Sạc 140W | Chính hãng Apple Việt Nam',
      'apple:macbook-pro-m5-max-16-40gpu-48gb:2048gb',
    ],
  ];
  for (const [cat, title, key] of cases) assert.equal(keyOf(cat, title), key, title);
});

test('an Apple Watch SE 3 title with no storage keys as its one 64GB size', () => {
  const cases: Array<[string, string]> = [
    [
      'Apple Watch SE 3 40mm (GPS) Viền Nhôm Dây Cao Su Size S/M | Chính hãng Apple Việt Nam',
      'apple:watch-se-3-40mm:64gb',
    ],
    ['Apple Watch SE 3 GPS 40mm Viền nhôm dây cao su', 'apple:watch-se-3-40mm:64gb'],
    [
      'Apple Watch SE 3 44mm (GPS) Viền Nhôm Dây Cao Su Size S/M | Chính hãng Apple Việt Nam',
      'apple:watch-se-3-44mm:64gb',
    ],
  ];
  for (const [title, key] of cases) assert.equal(keyOf('smartwatches', title), key, title);
});

test('a phone title with no size takes the size its product URL names', () => {
  const cases: Array<[string, string, string]> = [
    [
      'Xiaomi 18 Pro Max 5G',
      'https://www.dienmayxanh.com/dien-thoai/xiaomi-18-pro-max-12gb-512gb',
      'xiaomi:18-pro-max:512gb',
    ],
    [
      'Xiaomi 18 Pro Max 5G',
      'https://www.thegioididong.com/dtdd/xiaomi-18-pro-max-12gb-512gb',
      'xiaomi:18-pro-max:512gb',
    ],
    [
      'Xiaomi 18 Pro 5G',
      'https://www.dienmayxanh.com/dien-thoai/xiaomi-18-pro-12gb-512gb',
      'xiaomi:18-pro:512gb',
    ],
    [
      'Xiaomi 18 Pro 5G',
      'https://www.thegioididong.com/dtdd/xiaomi-18-pro-12gb-512gb',
      'xiaomi:18-pro:512gb',
    ],
  ];
  for (const [title, url, key] of cases) assert.equal(keyOf('smartphones', title, url), key, title);
});

test('no new size appears where none is stated', () => {
  // A network name is no storage: 4G, 5G and 10GPU stay out.
  assert.equal(keyOf('smartphones', 'Xiaomi 18 Pro 5G'), 'xiaomi:18-pro:unknown');
  assert.equal(
    keyOf('tablets', 'Samsung Galaxy Tab A11 4G X135G'),
    'samsung:galaxy-tab-a11:unknown'
  );
  assert.equal(
    keyOf('laptops', 'Laptop Apple MacBook Pro M5 14 inch 10CPU/10GPU'),
    'apple:macbook-pro-m5-14:unknown'
  );
  // A model name or a port speed is no storage: "15T" is the Xiaomi 15T, "10G" a port.
  assert.equal(keyOf('smartphones', 'Xiaomi 15T tặng ốp lưng 256GB'), 'xiaomi:15t:256gb');
  // VRAM after a graphics card, and a model name ending in T, are no storage.
  assert.equal(
    keyOf('laptops', 'Laptop Gaming Asus TUF F15 i7 16GB 512GB RTX 4060 8G'),
    'asus:gaming-asus-tuf-f15:512gb'
  );
  assert.equal(keyOf('smartphones', 'OnePlus 8T 5G 256GB'), 'oneplus:8t:256gb');
  assert.equal(keyOf('smartphones', 'OPPO Reno 8T 5G 256GB'), 'oppo:reno-8t:256gb');
  assert.equal(keyOf('smartphones', 'OnePlus 8T'), 'oneplus:8t:unknown');
  // A phone or tablet with two storages listed is a list, not RAM+ROM.
  assert.equal(keyOf('tablets', 'iPad Pro 11 128GB 1TB'), 'apple:ipad-pro-11:unknown');
  assert.equal(
    keyOf('smartphones', 'iPhone 15', 'https://x.vn/iphone-15-128gb-256gb'),
    'apple:iphone-15:unknown'
  );
  assert.equal(
    keyOf('smartphones', 'Samsung A16', 'https://x.vn/samsung-a16-8gb-128gb-256gb'),
    'samsung:a16:unknown'
  );
  // Two storages in a list stay a list (unsized), and a title's own size beats the URL.
  assert.equal(
    keyOf('smartphones', 'Xiaomi 18 Pro 5G 12GB/256GB', 'https://x.vn/xiaomi-18-pro-12gb-512gb'),
    'xiaomi:18-pro:256gb'
  );
  // A URL with a lone RAM size names no storage.
  assert.equal(
    keyOf('smartphones', 'Xiaomi 18 Pro 5G', 'https://x.vn/xiaomi-18-pro-12gb'),
    'xiaomi:18-pro:unknown'
  );
});
