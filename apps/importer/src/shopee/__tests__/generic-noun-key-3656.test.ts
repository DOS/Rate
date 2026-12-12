/**
 * DOS/Rate#3656: a title that opens with a generic product noun ("Máy Tăm Nước Không Dây ...")
 * was keyed by its first four words, so every brand's water flosser became
 * `<brand>:may-tam-nuoc-khong`. It keeps its words up to its model code, and a "không" is never
 * cut from the word that completes it. Phone, tablet and watch keys do not move.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer } from '../product-normalizer.js';

const normalizer = new ProductNormalizer();
const keyOf = (title: string, categorySlug = 'smartphones'): string | null => {
  const r = normalizer.normalize({
    itemId: 'x',
    shopId: 'x',
    title,
    categorySlug,
    priceMin: 1,
    priceMax: 1,
  } as unknown as Parameters<ProductNormalizer['normalize']>[0]);
  return r.keyable === false ? null : r.model_key;
};

test('two models of one brand under a "không dây" noun title key apart', () => {
  assert.equal(
    keyOf('Máy Tăm Nước Không Dây Philips HX3806'),
    'philips:may-tam-nuoc-khong-day-hx3806:unknown'
  );
  assert.equal(
    keyOf('Máy Tăm Nước Không Dây Philips HX3826'),
    'philips:may-tam-nuoc-khong-day-hx3826:unknown'
  );
  assert.notEqual(
    keyOf('Máy Tăm Nước Không Dây Philips HX3806'),
    keyOf('Máy Tăm Nước Không Dây Philips HX3826')
  );
});

test('the live titles of the audit proposal no longer end at "khong"', () => {
  const live = [
    'Máy Tăm Nước Không Dây LocknLock Cordless Oral Irrigator',
    'Máy Tăm Nước Không Dây Xiaomi Mijia F300',
    'Máy Hút Bụi Không Dây Dyson V15 Detect',
    'Máy Cạo Râu Không Dây Philips S5000',
    'Quạt Không Dây Xiaomi',
  ];
  for (const title of live) {
    const key = keyOf(title)!;
    assert.ok(!/-khong:[^:]*$/.test(key), `${key} <- ${title}`);
    assert.ok(key.split(':')[1]!.includes('khong-day'), `${key} <- ${title}`);
  }
  assert.equal(
    keyOf('Máy Tăm Nước Không Dây LocknLock Cordless Oral Irrigator'),
    'locknlock:may-tam-nuoc-khong-day-cordless-oral-irrigator:unknown'
  );
});

test('a model code ends the key: what follows it (colour, shop words) is not a model', () => {
  assert.equal(
    keyOf('Máy Tăm Nước LocknLock ENR156 Màu Trắng'),
    'locknlock:may-tam-nuoc-enr156:unknown'
  );
  assert.equal(
    keyOf('Máy Tăm Nước LocknLock ENR156 Màu Trắng'),
    keyOf('Máy Tăm Nước LocknLock ENR156')
  );
});

test('"không chổi than" and "không dây" are kept whole', () => {
  assert.equal(
    keyOf('Máy Khoan Không Chổi Than Bosch GSB 18V-50 Professional'),
    'bosch:may-khoan-khong-choi-than-gsb-18v-50:unknown'
  );
  assert.equal(
    keyOf('Loa Bluetooth Không Dây JBL Charge 5'),
    'jbl:loa-bluetooth-khong-day-charge-5:unknown'
  );
});

test('a title without a model code keeps at most eight words', () => {
  const key = keyOf('Máy Tăm Nước Không Dây LocknLock Cordless Oral Irrigator Portable Travel')!;
  assert.equal(key.split(':')[1]!.split('-').length, 8);
});

test('phone, tablet, watch and laptop keys do not move', () => {
  assert.equal(keyOf('Apple iPhone 15 Pro Max 256GB'), 'apple:iphone-15-pro-max:256gb');
  assert.equal(keyOf('Samsung Galaxy S24 Ultra 12GB/256GB'), 'samsung:galaxy-s24-ultra:256gb');
  assert.equal(
    keyOf('Samsung Galaxy Tab A11 Wifi 4GB 64GB', 'tablets'),
    'samsung:galaxy-tab-a11-wi-fi:64gb'
  );
  assert.equal(
    keyOf('Samsung Galaxy Watch8 44mm', 'smartwatches'),
    'samsung:galaxy-watch8-44mm:32gb'
  );
  assert.equal(keyOf('Tai nghe không dây Sony WH-1000XM5'), 'sony:wh-1000xm5:unknown');
});

test('the brand is not repeated inside the model of a generic noun title', () => {
  for (const title of [
    'Máy Tăm Nước Không Dây Philips HX3806',
    'Máy Hút Bụi Không Dây Dyson V15 Detect',
    'Máy Cạo Râu Không Dây Philips S5000',
  ]) {
    const [brand, model] = keyOf(title)!.split(':') as [string, string];
    assert.ok(!model.split('-').includes(brand), `${brand}:${model}`);
  }
  // a stored key written by the old whole-name path is the key the live title now computes
  assert.equal(
    keyOf('Máy Tăm Nước Không Dây LocknLock Cordless Oral Irrigator'),
    'locknlock:may-tam-nuoc-khong-day-cordless-oral-irrigator:unknown'
  );
});

test('a noun title that already names its model within four words keys as before', () => {
  // Keys written before DOS/Rate#3656; none may move (the reviewer's drift cases).
  const before: Array<[string, string, string]> = [
    ['Bếp từ Sunhouse SHB9100', 'unknown', 'sunhouse:bep-tu-sunhouse-shb9100:unknown'],
    ['Loa JBL Charge 5 Bluetooth', 'unknown', 'jbl:loa-jbl-charge-5:unknown'],
    [
      'Loa Samsung HW-Q990D hỗ trợ: Apple AirPlay 2',
      'unknown',
      'samsung:loa-samsung-hw-q990d:unknown',
    ],
    ['Máy ảnh Sony ZV-1 Mark II', 'smartphones', 'sony:may-anh-sony-zv-1:unknown'],
    [
      'Máy Samsung Galaxy S24 Ultra 5G 256GB',
      'smartphones',
      'samsung:may-samsung-galaxy-s24:256gb',
    ],
    // the brand right after the noun is a phone or earbud line, not an appliance title
    ['Máy Xiaomi Redmi Note 13 Pro Plus', 'smartphones', 'xiaomi:may-xiaomi-redmi-note:unknown'],
    ['Bộ Samsung Galaxy Buds2 Pro', 'earbuds', 'samsung:bo-samsung-galaxy-buds2-pro:unknown'],
  ];
  for (const [title, category, expected] of before) {
    const key = keyOf(title, category)!;
    assert.equal(
      key.split(':').slice(0, 2).join(':'),
      expected.split(':').slice(0, 2).join(':'),
      title
    );
  }
});

test('a title that does not open with a generic noun keeps a cut "không" as before', () => {
  assert.equal(keyOf('Cây Hút Bụi Không Dây Xiaomi G11')!.split(':')[1], 'cay-hut-bui-khong');
});

test('words after the model code are not part of a noun title key', () => {
  assert.equal(
    keyOf('Máy Tăm Nước Philips HX3806 Travel Case Bundle Set'),
    keyOf('Máy Tăm Nước Philips HX3806')
  );
  assert.equal(keyOf('Máy Tăm Nước Philips HX3806')!.split(':')[1], 'may-tam-nuoc-hx3806');
});

test('a key that already reached its model, or ended with its title, is not rekeyed', () => {
  // Keys the normalizer gave before DOS/Rate#3656 (reviewer's P1/P2 drift cases): none moves.
  const before: Array<[string, string, string]> = [
    ['Bộ Tai Nghe JBL Tune 230NC', 'earbuds', 'jbl:bo-tai-nghe-jbl-tune-230nc'],
    ['Bộ Tai Nghe Anker Soundcore P40i', 'earbuds', 'anker:bo-tai-nghe-anker-soundcore-p40i'],
    ['Quạt Hút Bụi Xiaomi WH-1000XM5', 'unknown', 'xiaomi:quat-hut-bui-xiaomi-wh-1000xm5'],
    ['Máy Hút Bụi Cuckoo CR-0675F', 'earbuds', 'cuckoo:may-hut-bui-cuckoo-cr-0675f'],
    ['Quạt Không Dây Xiaomi', 'smartphones', 'xiaomi:quat-khong-day-xiaomi'],
    ['Bộ Lọc Nước Karofi', 'unknown', 'karofi:bo-loc-nuoc-karofi'],
    ['Máy Tăm Nước Philips', 'smartphones', 'philips:may-tam-nuoc-philips'],
    ['Máy Tăm Nước Philips | HX3806', 'smartphones', 'philips:may-tam-nuoc-philips'],
    ['Loa Marshall Stanmore III Bluetooth', 'unknown', 'khac:loa-marshall-stanmore-iii'],
  ];
  for (const [title, category, expected] of before) {
    assert.equal(keyOf(title, category)!.split(':').slice(0, 2).join(':'), expected, title);
  }
});

test('a cut inside "không dây" is completed even when the cap would end it', () => {
  assert.equal(
    keyOf('Máy Tăm Nước Không Dây LocknLock Cordless Oral Irrigator')!.split(':')[1],
    'may-tam-nuoc-khong-day-cordless-oral-irrigator'
  );
  assert.equal(
    keyOf('Loa Bluetooth Không Dây JBL Charge 5', 'unknown')!.split(':')[1],
    'loa-bluetooth-khong-day-charge-5'
  );
});

test('every spelling of the brand is dropped, also the spaced one', () => {
  const want = 'may-tam-nuoc-khong-day-enr156';
  for (const brand of ['LocknLock', 'Lock&Lock', 'Lock & Lock', 'Lock and Lock']) {
    assert.equal(keyOf(`Máy Tăm Nước Không Dây ${brand} ENR156`)!.split(':')[1], want, brand);
  }
});

test('an earbud title never takes the generic noun path', () => {
  assert.equal(
    keyOf('Bộ Tai Nghe Không Dây JBL Live Pro 2', 'earbuds'),
    'jbl:bo-tai-nghe-khong-day-jbl:unknown'
  );
});

test('a "không" at the eight-word cap still takes its "dây"', () => {
  assert.equal(
    keyOf('Máy Tăm Nước Cầm Tay Mini 5 Xiaomi Không Dây')!.split(':')[1],
    'may-tam-nuoc-cam-tay-mini-5-khong-day'
  );
});
