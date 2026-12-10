/**
 * DOS/Rate#3574: a gifted or bundled item's size is not the product's storage ("… Tặng thẻ nhớ
 * 64G" keyed `:64gb`, "… kèm USB 32G" keyed `:32gb`), and a bare size right after the model name
 * is storage, never part of the model slug ("Xiaomi 15 512G" keyed `xiaomi:15-512g:512gb`).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer } from '../product-normalizer.js';

const normalizer = new ProductNormalizer();
const keyOf = (categorySlug: string, title: string): string =>
  normalizer.normalize({
    categorySlug,
    itemId: '1',
    shopId: '2',
    url: 'https://example.vn/p/1',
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

test('a gifted memory card or USB size is not the phone storage', () => {
  const cases: Array<[string, string]> = [
    ['Xiaomi Redmi Note 14 Tặng thẻ nhớ 64G', 'xiaomi:redmi-note-14:unknown'],
    ['Realme C75 Quà tặng USB 64G', 'realme:c75:unknown'],
    ['Realme C75 + Phụ kiện thẻ nhớ 64G', 'realme:c75:unknown'],
    ['Samsung Galaxy A56 5G 8GB 256GB Tặng thẻ nhớ 64G', 'samsung:galaxy-a56:256gb'],
    ['iPhone 15 Pro Max 256GB kèm USB 32G', 'apple:iphone-15-pro-max:256gb'],
    ['Oppo Reno 13 8GB/256GB tặng kèm thẻ nhớ 128G', 'oppo:reno-13:256gb'],
    ['Oppo Reno 13 8GB/256GB Tặng thẻ nhớ 128GB + ốp lưng', 'oppo:reno-13:256gb'],
  ];
  for (const [title, key] of cases) assert.equal(keyOf('smartphones', title), key, title);
});

test('a decomposed (NFD) title is read the same', () => {
  const title = 'Xiaomi Redmi Note 14 Tặng thẻ nhớ 64G'.normalize('NFD');
  assert.equal(keyOf('smartphones', title), 'xiaomi:redmi-note-14:unknown');
});

test('a gift marker that opens the title only drops the gifted size', () => {
  assert.equal(keyOf('smartphones', '[Tặng thẻ nhớ 64G] Xiaomi 15 512GB'), 'xiaomi:15:512gb');
  // "Free USB 32G" leaves "free usb" in the slug (a model-slug matter); its size is not the storage.
  assert.ok(keyOf('smartphones', 'Realme C75 Free USB 32G').endsWith(':unknown'));
  // An unaccented gift word ("tang the nho 64G") and a dash after an opening gift are model-slug
  // matters outside this issue; the gifted size still never becomes the storage.
  assert.ok(keyOf('smartphones', 'Tặng thẻ nhớ 64G - Xiaomi 15 512G').endsWith(':512gb'));
  assert.ok(keyOf('smartphones', 'Xiaomi Redmi Note 14 tang the nho 64G').endsWith(':unknown'));
});

test('tablets and laptops ignore a gifted size too', () => {
  assert.equal(keyOf('tablets', 'iPad Air M3 128G tặng thẻ nhớ 64G'), 'apple:ipad-air-m3:128gb');
  assert.equal(
    keyOf('laptops', 'Laptop Asus Vivobook 16GB 512GB tặng USB 64G'),
    'asus:vivobook:512gb'
  );
});

test('a gifted cloud or data allowance is not storage either', () => {
  assert.equal(
    keyOf('smartphones', 'Samsung Galaxy S25 256GB tặng 100GB Google One'),
    'samsung:galaxy-s25:256gb'
  );
  assert.equal(
    keyOf('smartphones', 'Xiaomi Redmi Note 14 kèm 64G thẻ nhớ'),
    'xiaomi:redmi-note-14:unknown'
  );
});

test('a size stated after a gift that is not a storage item still counts', () => {
  assert.equal(keyOf('smartphones', 'Xiaomi 15T tặng ốp lưng 256GB'), 'xiaomi:15t:256gb');
  assert.equal(
    keyOf('laptops', 'MacBook Air M3 tặng AirPods 4 512GB'),
    'apple:macbook-air-m3:512gb'
  );
});

test("a refurbished laptop's own SSD after a gift word keeps its size", () => {
  const cases: Array<[string, string]> = [
    ['Laptop Dell Latitude 5420 Free SSD 512GB', ':512gb'],
    ['Laptop Dell Latitude i5 Ram 8GB, tặng SSD 256GB', ':256gb'],
    ['Laptop Lenovo ThinkPad T480 8GB RAM + kèm SSD 512GB', ':512gb'],
    ['Laptop Dell 5420 i5 16GB ram combo kèm SSD 512GB', ':512gb'],
  ];
  for (const [title, tail] of cases) assert.ok(keyOf('laptops', title).endsWith(tail), title);
});

test('"Free data" and a gifted-item bridge never blank the product\'s own size', () => {
  assert.ok(keyOf('smartphones', 'Điện thoại Xiaomi 15 Free data 512G').endsWith(':512gb'));
  assert.ok(keyOf('smartphones', 'Tặng USB Xiaomi Redmi 256GB').endsWith(':256gb'));
});

test('a size the title states without a gift marker is unchanged', () => {
  assert.equal(keyOf('smartphones', 'Xiaomi Redmi Note 14 64GB'), 'xiaomi:redmi-note-14:64gb');
  assert.equal(
    keyOf('smartphones', 'Samsung Galaxy S25 Ultra 12GB/256GB'),
    'samsung:galaxy-s25-ultra:256gb'
  );
  // "quà" inside a word is no marker; a model with "kem" in a word keeps its size.
  assert.equal(
    keyOf('smartphones', 'Xiaomi Redmi Note 14 64GB Quản lý'),
    'xiaomi:redmi-note-14:64gb'
  );
});

test('a bare size right after the model name is storage, not part of the slug', () => {
  const cases: Array<[string, string]> = [
    ['Xiaomi 15 512G', 'xiaomi:15:512gb'],
    ['Xiaomi 15 512GB', 'xiaomi:15:512gb'],
    ['Điện thoại Xiaomi 15 512G Đen', 'xiaomi:15:512gb'],
    ['Xiaomi 15 1T', 'xiaomi:15:1024gb'],
  ];
  for (const [title, key] of cases) assert.equal(keyOf('smartphones', title), key, title);
});

test('a model number that looks like a size is not cut: 5G, 15T, 12T and a name with G or T', () => {
  assert.equal(keyOf('smartphones', 'Xiaomi 15T Pro 12GB 512GB'), 'xiaomi:15t-pro:512gb');
  assert.equal(keyOf('smartphones', 'Xiaomi 12T Pro 8GB 256GB'), 'xiaomi:12t-pro:256gb');
});

test('outside a storage axis a bare number and unit stays in the slug (savings term)', () => {
  // "12T" and "1T" are savings terms in months; Production keys carry them (acb:vnd-savings-12t).
  for (const term of ['12T', '1T', '2T', '24T']) {
    assert.equal(
      keyOf('bank-savings', `ACB VND Savings ${term}`),
      `acb:vnd-savings-${term.toLowerCase()}:unknown`
    );
  }
});

test('hostile titles stay bounded and keep a key', () => {
  const noise = 'tặng '.repeat(5000);
  assert.match(keyOf('smartphones', `Xiaomi 15 512GB ${noise}`), /^xiaomi:15:512gb$/);
  const spaces = `Xiaomi 15 512GB tặng ${' '.repeat(20000)}64G`;
  assert.equal(keyOf('smartphones', spaces), 'xiaomi:15:512gb');
});
