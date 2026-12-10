/**
 * DOS/Rate#3557: a DJI title that joins the combo with a separator ("Osmo Action 4 | Standard
 * Combo") keyed on the body alone, and a battery, mount, selfie stick, bag or accessory set for a
 * DJI, GoPro, phone or watch keyed on the device's master. The titles are live listing titles or
 * the accessory titles the retailers use; the live DJI and watch listings keep their keys.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ProductNormalizer } from '../product-normalizer.js';

const normalizer = new ProductNormalizer();
const keyOf = (title: string, categorySlug: string): string =>
  normalizer.normalize({
    categorySlug,
    itemId: '1',
    shopId: '2',
    title,
    priceMin: 10_000_000,
    priceMax: 10_000_000,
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
const camera = (title: string) => keyOf(title, 'cameras');
const phone = (title: string) => keyOf(title, 'smartphones');
const watch = (title: string) => keyOf(title, 'smartwatches');

test('#3557 DJI: a combo after a separator is part of the key', () => {
  for (const title of [
    'DJI Osmo Action 4 | Standard Combo',
    'DJI Osmo Action 4 - Standard Combo',
    'DJI Osmo Action 4 / Standard Combo',
    'Camera DJI Osmo Action 4 | Standard Combo',
  ]) {
    assert.equal(camera(title), 'dji:osmo-action-4-standard-combo:unknown', title);
  }
  assert.equal(
    camera('DJI Osmo Action 4 | Adventure Combo'),
    'dji:osmo-action-4-adventure-combo:unknown'
  );
  assert.equal(
    camera('DJI Osmo Pocket 3 | Creator Combo'),
    'dji:osmo-pocket-3-creator-combo:unknown'
  );
  assert.equal(
    camera('DJI Osmo Pocket 3 - Creator Combo'),
    'dji:osmo-pocket-3-creator-combo:unknown'
  );
  assert.equal(
    camera('DJI Osmo Pocket 4P | Standard Combo'),
    'dji:osmo-pocket-4p-standard-combo:unknown'
  );
});

test('#3557 DJI: a separator before descriptive text still ends the model', () => {
  // The Lazada title that lists the camera first and its features after the pipe.
  assert.equal(
    camera(
      'DJI Osmo Action 4 | Camera Hành Động Quay Video 4K 120fps góc siêu rộng, máy quay hành trình hoạt động tốt nhiệt độ thấp (DJI OA 4)'
    ),
    'dji:osmo-action-4-standard-combo:unknown'
  );
  assert.equal(
    camera(
      'Camera Hành Động DJI Osmo Action 4 Standard Combo 4K Góc Rộng | Chính Hãng | Bảo Hành 12 Tháng'
    ),
    'dji:osmo-action-4-standard-combo:unknown'
  );
});

test('#3557 DJI: the live camera titles keep their keys', () => {
  const expected: Record<string, string> = {
    'Camera kỹ thuật số DJI Osmo Pocket 4 Creator Combo_OP-041&DMT03':
      'dji:osmo-pocket-4-creator-combo:unknown',
    'Camera hành động DJI Osmo Action 6 Standard Combo': 'dji:osmo-action-6-standard-combo:unknown',
    'DJI Osmo Action 6 Adventure Combo': 'dji:osmo-action-6-adventure-combo:unknown',
    'Camera DJI Osmo Pocket 2 Combo': 'dji:osmo-pocket-2-combo:unknown',
    'Camera hành động DJI Osmo Nano 4K 128GB (Hàng chính hãng)': 'dji:osmo-nano:unknown',
    'Camera hành động DJI Osmo Action 3 Adventure Combo':
      'dji:osmo-action-3-adventure-combo:unknown',
    'Camera DJI Osmo Action 5 Pro Standard': 'dji:osmo-action-5-pro-standard:unknown',
  };
  for (const [title, key] of Object.entries(expected)) {
    assert.equal(camera(title), key, title);
  }
});

test('#3557 cameras: a DJI or GoPro accessory never gets a camera key', () => {
  for (const title of [
    'Pin DJI Osmo Action 4 chính hãng',
    'Pin cho DJI Osmo Action 4',
    'Pin dành cho DJI Osmo Action 4 / Pocket 4P',
    'Pin Osmo Action 4 | Standard Combo',
    'Ốp bảo vệ cho DJI Osmo Pocket 4P',
    'Túi đựng DJI Osmo Action 4',
    'Túi đựng DJI Osmo Pocket 4P | Standard Combo',
    'Gậy selfie cho DJI Osmo Action 4',
    'Gậy selfie cho Osmo Pocket 3',
    'Gậy selfie cho GoPro Hero 13',
    'Mount gắn xe máy cho DJI Osmo Action 4',
    'Kính cường lực cho DJI Osmo Action 4',
    'Case bảo vệ DJI Osmo Action 4',
    'Dán PPF DJI Osmo Action 4',
    'Miếng dán màn hình DJI Osmo Pocket 3',
    'Combo phụ kiện cho DJI Osmo Action 4 (pin, sạc, gậy)',
    'Combo phụ kiện DJI Osmo Pocket 4P',
    'Phụ kiện DJI Osmo Action 4 Combo bộ pin + sạc',
    'Bộ phụ kiện cho DJI Osmo Action 4 Standard Combo',
  ]) {
    assert.ok(camera(title).endsWith(':unkeyed:unknown'), `${title} -> ${camera(title)}`);
  }
});

test('#3557 cameras: a camera that comes with an accessory is still the camera', () => {
  assert.equal(
    camera('DJI Osmo Action 4 tặng gậy selfie'),
    'dji:osmo-action-4-standard-combo:unknown'
  );
  assert.equal(
    camera('Camera hành động DJI Osmo Action 6 Standard Combo'),
    'dji:osmo-action-6-standard-combo:unknown'
  );
});

test('#3557 phones and watches: an accessory for a device never gets a device key', () => {
  for (const title of [
    'Gậy selfie cho iPhone 16',
    'Mount giữ điện thoại cho iPhone 16 Pro',
    'Combo phụ kiện cho iPhone 16 Pro Max',
    'Ốp lưng cho iPhone 16 Pro Max',
    'Kính cường lực cho Galaxy S25 Ultra',
    'Bao da dành cho Galaxy S25 Ultra',
    'Sạc nhanh 25W dành cho Galaxy S25',
  ]) {
    assert.ok(phone(title).endsWith(':unkeyed:unknown'), `${title} -> ${phone(title)}`);
  }
  for (const title of [
    'Pin cho Apple Watch Series 10',
    'Pin Garmin Forerunner 265 thay thế',
    'Túi đựng cho Garmin Forerunner 265',
    'Dây đeo cho Galaxy Watch 7 44mm',
    'Case chống sốc cho Galaxy Watch 7',
    'Dán màn hình cho Apple Watch Ultra 2',
  ]) {
    assert.ok(watch(title).includes(':unkeyed:'), `${title} -> ${watch(title)}`);
  }
});

test('#3557 phones and watches: the device itself keeps its key', () => {
  assert.equal(phone('iPhone 16 Pro Max 256GB'), 'apple:iphone-16-pro-max:256gb');
  assert.equal(
    phone('Điện thoại Samsung Galaxy A16 pin 5000mAh dành cho game thủ'),
    'samsung:galaxy-a16-pin-5000mah:unknown'
  );
  assert.equal(
    watch('Apple Watch Series 12 GPS 46mm Aluminium Case - Sport Band'),
    'apple:watch-series-12-46mm:unknown'
  );
  assert.equal(
    watch(
      'Đồng hồ Apple Watch SE 3 GPS 40mm Starlight Aluminium Case with Sand Sport Band - M/L (MJKW4SA/A)'
    ),
    'apple:watch-se-3-40mm:64gb'
  );
});

test('#3557 phones and watches: a "+" bundle that puts the device after the accessory sells the device', () => {
  assert.equal(phone('Pin + iPhone 16 Pro Max 256GB'), 'apple:iphone-16-pro-max:256gb');
  assert.equal(phone('Túi đựng + iPhone 16 Pro Max 256GB'), 'apple:iphone-16-pro-max:256gb');
  assert.equal(phone('Sạc nhanh + iPhone 16 Pro Max 256GB'), 'apple:iphone-16-pro-max:256gb');
  assert.ok(watch('Gậy selfie + Apple Watch Series 10').startsWith('apple:watch-series-10'));
});

test('#3557 cameras: a camera body that says it is for action cameras is still a camera', () => {
  assert.ok(
    !camera(
      'Insta360 Ace Pro 2 pin 1800mAh chống rung thiết kế dành cho camera hành động chính hãng'
    ).endsWith(':unkeyed:unknown')
  );
});

test('#3557 cameras: a separator before a combo changes only DJI keys', () => {
  assert.equal(camera('Sony ZV-1 II | Vlog Combo'), 'sony:zv-1-ii:unknown');
});
