/**
 * DOS/Rate#3149: more bundle joiners (" - ", ",", "bonus", " & ", "with", "cùng", "với", "gift"),
 * a non-phone head such as a speaker or a robot with a watch tail, and "Samsung TabS9" with no
 * space. The title takes the category of its head product.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { detectCategorySlug } from '../product-normalizer.js';

const JOINERS = [' - ', ' – ', ', ', ' bonus ', ' & ', ' with ', ' cùng ', ' với ', ' gift '];
const TAILS = [
  'Galaxy Watch7',
  'Redmi Watch 5',
  'Xiaomi Smart Band 9',
  'Apple Watch SE',
  'Fitbit Charge 6',
];

test('a head with a watch tail after any new joiner takes the head category', () => {
  const heads: Array<[string, string]> = [
    ['Samsung Galaxy S24 Ultra', 'smartphones'],
    ['Xiaomi 14T', 'smartphones'],
    ['iPhone 15 Pro Max', 'smartphones'],
    ['Samsung Tab S9', 'tablets'],
    ['Samsung Galaxy Tab S9 FE', 'tablets'],
    ['iPad Air M2', 'tablets'],
    ['Xiaomi Pad 6', 'tablets'],
    ['Tủ lạnh Samsung Inverter 300L', 'refrigerators'],
    ['Máy giặt LG 9kg', 'washing-machines'],
    ['Tivi Samsung 55 inch', 'tvs'],
    ['Màn hình Dell 27 inch', 'monitors'],
    ['Laptop Dell Inspiron 15', 'laptops'],
    ['Tai nghe Galaxy Buds2 Pro', 'earbuds'],
    ['Máy lọc không khí Xiaomi 4 Pro', 'air-purifiers'],
  ];
  for (const [head, slug] of heads)
    for (const joiner of JOINERS)
      for (const tail of TAILS) {
        const title = `${head}${joiner}${tail}`;
        assert.equal(detectCategorySlug(title), slug, title);
      }
});

test('a non-phone head with no category of its own is not a watch', () => {
  for (const title of [
    'Xiaomi Robot Vacuum S10 | Redmi Watch',
    'Xiaomi Robot Hút Bụi X20 - Redmi Watch',
    'Xiaomi Loa Bluetooth | Redmi Watch',
    'Loa Bluetooth JBL Flip 6, Galaxy Watch7',
    'Samsung Soundbar HW-Q600 bonus Galaxy Watch7',
    'Xiaomi Router AX3000 với Mi Band 8',
    'Sạc dự phòng Xiaomi 20000mAh | Redmi Watch',
  ])
    assert.equal(detectCategorySlug(title), 'smartphones', title);
});

test('a watch head keeps its category with a new joiner', () => {
  for (const [title, slug] of [
    ['Galaxy Watch7 - Samsung Tab S9', 'smartwatches'],
    ['Redmi Watch 5, Redmi Buds 6', 'smartwatches'],
    ['Xiaomi Smart Band 9 bonus Xiaomi Pad 6', 'smartwatches'],
    ['Apple Watch Series 10 with AirPods Pro 2', 'smartwatches'],
    ['Galaxy Watch7 - 44mm', 'smartwatches'],
    ['Huawei Watch GT 5 & Huawei Band 9', 'smartwatches'],
    ['Samsung | Galaxy Watch7 - LTE', 'smartwatches'],
    ['Samsung, Galaxy Watch7 LTE', 'smartwatches'],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
});

test('a tail that names no product is a list or a label, not a bundle', () => {
  for (const [title, slug] of [
    ['Vitamin C, Hyaluronic Acid', 'cosmetics'],
    ['Tai nghe Galaxy Buds2, bảo hành 12 tháng', 'earbuds'],
    ['Samsung Galaxy Watch7 - Chính hãng VN/A', 'smartwatches'],
    ['Tủ lạnh Samsung, tiết kiệm điện', 'refrigerators'],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
});

test('digits around a comma or a dash do not cut a title', () => {
  for (const [title, slug] of [
    ['iPhone 15 - 128GB', 'smartphones'],
    ['Ốp iPhone 13 - 15 Pro Max', 'smartphones'],
    ['Máy lạnh Daikin 1,5HP', 'air-conditioners'],
    ['Tủ lạnh Samsung 2,5 ngăn', 'refrigerators'],
    ['Galaxy Tab S9 Ultra - 256GB', 'tablets'],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
});

test('Samsung TabS9 with no space is a tablet, other Tab words are not', () => {
  for (const title of ['Samsung TabS9', 'Samsung TabS9 Ultra', 'Samsung TabA9+', 'Samsung Tab S9'])
    assert.equal(detectCategorySlug(title), 'tablets', title);
  assert.equal(detectCategorySlug('Samsung TabS9 | Galaxy Watch7'), 'tablets');
  for (const title of ['Samsung Tabs', 'Samsung Tabletop Speaker', 'Samsung TabSpeaker'])
    assert.notEqual(detectCategorySlug(title), 'tablets', title);
});

test('a bare brand label before a new joiner still does not decide the category', () => {
  for (const [title, slug] of [
    ['Samsung - Galaxy Watch7 LTE', 'smartwatches'],
    ['Xiaomi, Redmi Watch 5', 'smartwatches'],
    ['Xiaomi bonus Smart Band 9', 'smartwatches'],
    ['Samsung with Galaxy Watch 7', 'smartwatches'],
    ['Samsung - Tivi QLED 55 inch', 'tvs'],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
});

test('a device descriptor after a brand and model describes the head, it is not a bundle', () => {
  for (const [title, slug] of [
    ['Samsung 55 inch - Smart Tivi', 'tvs'],
    ['Samsung 43 inch - Tivi', 'tvs'],
    ['Samsung Crystal UHD 4K 55 inch - Smart TV 2024', 'tvs'],
    ['Samsung QLED 65 inch Q60D, Smart TV 4K', 'tvs'],
    ['Samsung The Frame 55 inch - Smart TV QLED 4K', 'tvs'],
    ['Samsung 55 inch Crystal UHD with Smart TV', 'tvs'],
    ['Samsung Crystal UHD 55 inch với Smart TV', 'tvs'],
    ['Xiaomi TV A 43 inch - Google TV Full HD', 'tvs'],
    ['Xiaomi TV A 43 inch cùng Google TV', 'tvs'],
    ['Xiaomi 27i - Màn hình gaming 27 inch', 'monitors'],
    ['Samsung Level U3 - Tai nghe Bluetooth', 'earbuds'],
    ['Samsung EO-IA500 - Tai nghe có dây', 'earbuds'],
    ['Xiaomi QCY T13 - Tai nghe Bluetooth True Wireless', 'earbuds'],
    ['Xiaomi Mi Home Security C300 - Máy ảnh', 'cameras'],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
  // a brand with a storage or size number is a label, not a model
  assert.equal(detectCategorySlug('Samsung 128GB - Galaxy Watch7'), 'smartwatches');
});

test('an Apple line with no category keeps the whole title after a weak joiner', () => {
  for (const [title, slug] of [
    ['Apple Pencil 2 - Bút cảm ứng cho iPad Pro, Air, Mini', 'tablets'],
    ['Apple Pencil 2, dùng cho iPad Pro 11 inch', 'tablets'],
    ['Apple Pencil Pro with iPad Pro M4', 'tablets'],
    ['Apple Pencil 1 & iPad 9', 'tablets'],
    ['Apple Pencil cùng iPad Air', 'tablets'],
    ['Mac mini M2, MacBook Air', 'laptops'],
    ['iPhone 15, Apple Watch SE', 'smartphones'],
    ['iPhone 15 Pro - Apple Watch Series 10', 'smartphones'],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
});

test('a separator the bundle ignores does not hide a later one, and a generic tail still cuts', () => {
  for (const [title, slug] of [
    ['Phúc Long Coffee & Tea Quận 3 | Khách sạn Mường Thanh Luxury Nha Trang', 'cafes'],
    ['Máy ảnh Sony Alpha A7 IV và điện thoại', 'cameras'],
    ['Màn hình Dell U2723QE | Hỗ trợ sạc điện thoại', 'monitors'],
    ['Thẻ tín dụng Techcombank Visa Platinum | Thanh toán qua điện thoại', 'credit-cards'],
    [
      `Samsung Galaxy S24 Ultra, ${'chính hãng bảo hành '.repeat(8)} | Galaxy Watch7`,
      'smartphones',
    ],
  ] as const)
    assert.equal(detectCategorySlug(title), slug, title);
});

test('a hostile run of dashes, commas or spaces grows linearly, not with its square', () => {
  // No millisecond constant at all (CI machines differ): compare n with 4n. A linear scan takes
  // about 4 times as long, a quadratic one about 16 times. The sizes keep the small run well
  // above timer noise, so the threshold of 10 sits between the two.
  const shapes: Array<(n: number) => string> = [
    n => `iPhone 15${' - '.repeat(n / 3)}x`,
    n => `Samsung Galaxy S24${', '.repeat(n / 2)}x`,
    n => `Samsung Tab${' '.repeat(n)}x`,
    n => `Xiaomi${' & '.repeat(n / 3)}Redmi Watch`,
    n => `loa${' with '.repeat(n / 6)}Galaxy Watch`,
    n => `Samsung${' '.repeat(n)}Tab`,
    n => `huawei${'- '.repeat(n / 2)}x`,
  ];
  const best = (title: string): number => {
    let fastest = Infinity;
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      detectCategorySlug(title);
      fastest = Math.min(fastest, performance.now() - started);
    }
    return fastest;
  };
  for (const shape of shapes) {
    const small = best(shape(300_000));
    const large = best(shape(1_200_000));
    assert.ok(
      large < 10 * small,
      `${shape(6).slice(0, 14)}: ${small.toFixed(1)} ms at n, ${large.toFixed(1)} ms at 4n`
    );
  }
});
