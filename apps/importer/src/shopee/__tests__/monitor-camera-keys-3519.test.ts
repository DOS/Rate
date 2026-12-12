/**
 * DOS/Rate#3519: one Samsung G3 G31H monitor and the DJI Osmo Pocket 4P Standard and Vlog Combos sat
 * on two masters each, because a descriptive prefix ("Máy quay 4K chống rung", "Camera kỹ thuật
 * số"), a parenthesised spec list or a retailer SKU ("_PP-041STD") became part of the model key.
 * The titles are the live listing titles.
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
const monitor = (title: string) => keyOf(title, 'monitors');
const camera = (title: string) => keyOf(title, 'cameras');

test('#3519 Samsung G3 G31H: a spec list in parentheses is no part of the key', () => {
  const expected = 'samsung:g3-g31h-ls27hg310eexxv:unknown';
  for (const title of [
    'Màn Hình SAMSUNG G3 G31H LS27HG310EEXXV (27 inch - IPS - FHD - 144Hz - 1ms)',
    'Màn hình Samsung G3 G31H LS27HG310EEXXV (27 inch/FHD/IPS/144Hz/1ms)',
    'Màn hình Samsung G3 G31H LS27HG310EEXXV 27 inch',
    'Màn hình Samsung G3 G31H LS27HG310EEXXV 27 inch (Full HD/ IPS/ 144Hz/ 1 ms)',
  ]) {
    assert.equal(monitor(title), expected, title);
  }
});

test('#3519 monitors: "27 inch," with a comma still ends the model, and a pipe never joins it', () => {
  assert.equal(
    monitor(
      'Màn Hình Văn Phòng Samsung LS27HG310EEXXV | 27 inch, Full HD, IPS, 144Hz, 1ms - Hàng Chính Hãng'
    ),
    'samsung:ls27hg310eexxv:unknown'
  );
});

test('#3519 monitors: other lines key by name and code, not by their spec list', () => {
  assert.equal(
    monitor('Màn hình Asus TUF VG279QE5A (27 inch/FHD/IPS/146Hz/1ms/loa)'),
    // The Asus series words are no part of the key since DOS/Rate#3688.
    'asus:vg279qe5a:unknown'
  );
  assert.equal(
    monitor(
      'Màn Hình LCD Viewsonic VX2758-C-MH (27inch/FHD/LED/VA/144Hz/4ms/HDMI+VGA/CONG) - Hàng Chính Hãng'
    ),
    'viewsonic:vx2758-c-mh:unknown'
  );
  // A model code written in parentheses stays the model.
  assert.equal(
    monitor('Màn hình Dell UltraSharp 24 (U2424H) - (23.8"/FHD/IPS/120Hz)'),
    'dell:ultrasharp-24-u2424h:unknown'
  );
});

test('#3519 DJI Osmo Pocket 4P: prefixes and SKUs give one Standard and one Vlog key', () => {
  for (const title of [
    'Máy quay 4K chống rung DJI Osmo Pocket 4P Standard Combo',
    'Camera kỹ thuật số DJI Osmo Pocket 4P Standard Combo_PP-041STD',
    'Camera kỹ thuật số DJI Osmo Pocket 4P Standard Combo PP-041STDW',
    'Camera DJI Osmo Pocket 4P Standard Combo',
  ]) {
    assert.equal(camera(title), 'dji:osmo-pocket-4p-standard-combo:unknown', title);
  }
  for (const title of [
    'Máy quay 4K chống rung DJI Osmo Pocket 4P Vlog Combo',
    'Camera kỹ thuật số DJI Osmo Pocket 4P Vlog Combo_PP-041VLC',
    'Camera DJI Osmo Pocket 4P Vlog Combo',
  ]) {
    assert.equal(camera(title), 'dji:osmo-pocket-4p-vlog-combo:unknown', title);
  }
});

test('#3519 cameras: a bare "Camera" or "Máy quay" before the name is no part of it', () => {
  assert.equal(camera('Camera DJI Osmo Action 4'), 'dji:osmo-action-4-standard-combo:unknown');
  assert.equal(camera('Camera hành trình GoPro Hero 13 Black'), 'gopro:hero-13-black:unknown');
  assert.equal(camera('Camera GoPro Hero 9'), 'gopro:hero-9:unknown');
  assert.equal(
    camera('Camera kỹ thuật số DJI Osmo Pocket 4 Creator Combo_OP-041&DMT03'),
    'dji:osmo-pocket-4-creator-combo:unknown'
  );
});

test('#3519 cameras: models that were already keyed by name keep their keys', () => {
  assert.equal(
    camera('Camera hành động DJI Osmo Action 3 Standard'),
    'dji:osmo-action-3-standard:unknown'
  );
  assert.equal(camera('Máy ảnh Sony kỹ thuật số ZV-1'), 'sony:zv-1:unknown');
  assert.equal(
    camera('DJI Osmo Pocket 3 Creator Combo'),
    'dji:osmo-pocket-3-creator-combo:unknown'
  );
});

test('#3519 cameras: "Action" and "360" stay model words, only DJI loses its order code', () => {
  assert.equal(
    camera('Camera hành động DJI Action 2 Power Combo'),
    'dji:action-2-power-combo:unknown'
  );
  assert.equal(camera('Máy quay hành động DJI Action 2'), 'dji:action-2:unknown');
  assert.equal(camera('Camera DJI Osmo Pocket 3 Combo _OP-031'), 'dji:osmo-pocket-3-combo:unknown');
  assert.equal(
    camera('Camera hành trình DJI Osmo Action 4 Standard Combo _AC003'),
    'dji:osmo-action-4-standard-combo:unknown'
  );
  // Another brand's model written after an underscore is a model, not a retailer code.
  assert.equal(camera('Máy ảnh Canon EOS_R100'), 'canon:eos_r100:unknown');
  assert.equal(camera('Máy ảnh Nikon Coolpix_P950'), 'nikon:coolpix_p950:unknown');
});

test('#3519 monitors: a long run of spaces after "(27" does not stall the key', () => {
  const started = Date.now();
  monitor(`Màn hình Samsung G3 G31H LS27HG310EEXXV (27${' '.repeat(30_000)}x`);
  assert.ok(Date.now() - started < 1000);
});

test('#3519 cameras: a plain DJI Osmo Action 4 is the Standard Combo, a named larger combo is not', () => {
  for (const title of [
    'Camera DJI Osmo Action 4',
    'Camera hành động DJI Osmo Action 4',
    'DJI Osmo Action 4 | Camera Hành Động Quay Video 4K 120fps góc siêu rộng, máy quay hành trình hoạt động tốt nhiệt độ thấp (DJI OA 4)',
    'Camera DJI Osmo Action 4 Standard',
    'Camera hành trình DJI Osmo Action 4 Standard Combo_AC003',
  ]) {
    assert.equal(camera(title), 'dji:osmo-action-4-standard-combo:unknown', title);
  }
  assert.equal(
    camera('Camera hành trình DJI Osmo Action 4 Adventure Combo_AC003'),
    'dji:osmo-action-4-adventure-combo:unknown'
  );
  // A combo named after a separator or filler word is cut from the model but still names it.
  for (const title of [
    'DJI Osmo Action 4 | Adventure Combo',
    'DJI Osmo Action 4 / Adventure Combo',
    'DJI Osmo Action 4 + Adventure Combo',
    'DJI Osmo Action 4 4K Adventure Combo',
    'DJI Osmo Action 4 [Adventure Combo]',
    'DJI Osmo Action 4 Hàng mới Vlog Combo',
    'DJI Osmo Action 4 | Vlog Combo',
  ]) {
    assert.notEqual(camera(title), 'dji:osmo-action-4-standard-combo:unknown', title);
  }
  // Only the DJI Osmo Action 4 folds: another brand or another generation keeps its own key.
  assert.equal(camera('Camera DJI Osmo Action 3'), 'dji:osmo-action-3:unknown');
  assert.equal(camera('Camera DJI Osmo Action 5 Pro'), 'dji:osmo-action-5-pro:unknown');
});
