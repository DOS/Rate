/**
 * DOS/Rate#3688: monitors and cameras whose live listings key to more than one model key, because
 * a nested parenthesis in a spec list, a size or panel word before the model code, a colour in
 * parentheses, a retailer order code or the Asus series words (TUF, ProArt Display) leaked into
 * the key. The titles are live listing titles. Every key below is the key the master already has
 * (or, for the Asus series, the code alone: those five masters are re-keyed with this change).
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

function allKey(keyFn: (t: string) => string, expected: string, titles: string[]): void {
  for (const title of titles) assert.equal(keyFn(title), expected, title);
}

test('#3688 a spec list that nests a parenthesis, and a colour in parentheses, stay out of the key', () => {
  allKey(monitor, 'asus:vg27aq3a:unknown', [
    'Màn hình Asus VG27AQ3A 27 inch (2K/ Fast IPS/ 180Hz/ 1 ms)',
    'Màn hình LCD Asus 27" VG27AQ3A (2560 x 1440/ IPS/ 180Hz/ 1ms(GTG))',
  ]);
  allKey(monitor, 'samsung:g3-g32h-ls27hg320eexxv:unknown', [
    'Màn hình Samsung G3 G32H LS27HG320EEXXV 27 inch',
    'Màn hình LCD Samsung 27" G3 G32H LS27HG320EEXXV (1920 x 1080/ IPS/ 144 Hz/ 1ms (MPRT)/ AMD FreeSync) (Đen)',
  ]);
});

test('#3688 a size or a panel word before the model code is skipped, not the end of the model', () => {
  allKey(monitor, 'dell:pro-e2225hm:unknown', [
    'Màn hình Dell Pro E2225HM (21.5 inch/FHD/VA/100Hz/5ms)',
    'Màn hình LCD DELL Pro 21.5" E2225HM (1920 x 1080/VA/100 Hz/5ms (GTG) (Fast)-8ms (GTG))( Đen)',
  ]);
  allKey(monitor, 'samsung:odyssey-g5-g53f-ls27fg530eexxv:unknown', [
    'Màn hình Samsung Odyssey G5 G53F LS27FG530EEXXV (27 inch/QHD/IPS/200Hz/1ms)',
    'Màn hình LCD Samsung Odyssey G5 G53F 27" LS27FG530EEXXV (2560 x 1440/ IPS/ 200HZ/ 1ms/ FreeSync Premium) (Đen)',
  ]);
  allKey(monitor, 'samsung:odyssey-g4-g40h-ls27hg400eexxv:unknown', [
    'Màn Hình Gaming SAMSUNG Odyssey G4 G40H LS27HG400EEXXV (27 inch - IPS - FHD - 1ms - 300Hz)',
    'Màn Hình Gaming samsung Odyssey G4 G40H FHD LS27HG400EEXXV 27"|DisplayPort Max 300 Hz / HDMI Max 240 Hz |IPS / 1 (GTG)',
  ]);
  // A size after the model code still ends it.
  assert.equal(
    monitor('Màn hình ViewSonic VA2432A-H 24 inch IPS 120Hz viền mỏng'),
    'viewsonic:va2432a-h:unknown'
  );
});

test('#3688 a code glued to a size by a slash, a two-decimal size and a 2K Monitor lead', () => {
  allKey(monitor, 'samsung:ls27d300gaexxv:unknown', [
    'Màn hình Samsung LS27D300GAEXXV 27 inch',
    'Màn hình Samsung LS27D300GAEXXV/27inch FHD (1920x1080)/IPS 100Hz',
  ]);
  allKey(monitor, 'hkc:mb21v13-u:unknown', [
    'Màn hình LCD HKC 21.45 inch MB21V13-U (Full HD/ VA/ 100Hz/ 7ms/ Đen)',
    'Màn Hình LCD HKC MB21V13-U (LED | Panel VA | 21.5" | 1920 x 1080 | 16:9 | 100hz) - Hàng Chính Hãng',
  ]);
  allKey(monitor, 'xiaomi:a27qi-2026-ela6568eu:unknown', [
    'Xiaomi A27Qi 2026 (ELA6568EU)',
    'Màn hình máy tính Xiaomi 2K Monitor A27Qi 2026 ELA6568EU 27 inch - Góc nhìn rộng 178° - Tần số quét 120Hz',
  ]);
});

test('#3688 Asus: the series words TUF, TUF Gaming and ProArt Display are no part of the key', () => {
  allKey(monitor, 'asus:vg27aqm5a:unknown', [
    'Màn hình Asus VG27AQM5A 27 inch (2K/ Fast IPS/ 300Hz/ 0.3 ms)',
    'Màn hình Gaming ASUS TUF VG27AQM5A 27 inch',
    'Màn hình ASUS TUF GAMING VG27AQM5A 27" Fast IPS 2K 300Hz chuyên game',
  ]);
  allKey(monitor, 'asus:vg279qe5a:unknown', [
    'Màn hình ASUS TUF VG279QE5A (27 inch/FHD/IPS/146Hz/1ms/loa)',
    'Màn Hình Gaming ASUS TUF Gaming VG279QE5A (27 inch - FHD - IPS - 146Hz - 1ms - Speaker)',
    'Màn hình LCD Asus 27" VG279QE5A (Full HD/ IPS/ 146Hz/ 1 ms MPRT/ Đen)',
  ]);
  allKey(monitor, 'asus:proart-pa329crv:unknown', [
    'Màn hình Asus ProArt Display PA329CRV 31.5 inch (4K/ IPS/ 60Hz/ 5 ms)',
    'Màn hình ASUS ProArt PA329CRV LED 31.5" IPS, 96W, 16:9, HDR10, 60Hz, 4K UHD (3840 x 2160px) - Hàng Chính Hãng',
  ]);
  // Other Asus lines keep their words: only TUF and ProArt Display are dropped.
  assert.equal(
    monitor('Màn hình di động ASUS ZenScreen MB169CK 16 inch'),
    'asus:zenscreen-mb169ck:unknown'
  );
  assert.equal(monitor('Màn hình Gaming ASUS VY279HG3 27 inch'), 'asus:vy279hg3:unknown');
  // Another brand's TUF or Display word is untouched.
  assert.equal(
    monitor('Màn hình Dell UltraSharp U2424H 24" IPS 120Hz'),
    'dell:ultrasharp-u2424h:unknown'
  );
});

test('#3688 cameras: a colour in parentheses, a no-dash order code and trailing descriptive words', () => {
  allKey(camera, 'dji:osmo-pocket-4p-standard-combo:unknown', [
    'DJI Osmo Pocket 4P Standard Combo (Đen)',
    'Camera kỹ thuật số DJI Osmo Pocket 4P Standard Combo_PP-041STDW (Trắng)',
  ]);
  allKey(camera, 'dji:osmo-pocket-4p-vlog-combo:unknown', [
    'DJI Osmo Pocket 4P Vlog Combo (Đen)',
    'Máy quay 4K chống rung DJI Osmo Pocket 4P Vlog Combo',
  ]);
  assert.equal(
    camera('DJI Osmo Action 5 Pro camera hành động máy quay hành trình 4K 120fps, chế độ màu HLG'),
    'dji:osmo-action-5-pro:unknown'
  );
  assert.equal(camera('Camera DJI Osmo Nano 64GB ON001&OD001'), 'dji:osmo-nano-64gb:unknown');
  allKey(camera, 'gopro:hero-13-black:unknown', [
    'Camera hành trình GoPro Hero 13 Black',
    'GoPro Hero13 Black Camera - Máy quay hành động hỗ trợ quay video 5.3K60/4K120',
  ]);
});

test('#3688 a glued spec word (HDR400, 2K165Hz, 1440p) is no model code; a slash code stays whole', () => {
  assert.equal(
    monitor('Màn hình MSI Optix 27 inch HDR400 MAG274QRF-QD'),
    'msi:optix-mag274qrf-qd:unknown'
  );
  assert.equal(
    monitor('Màn hình LG UltraGear 27 inch 2K165Hz 27GS60QC-B'),
    'lg:ultragear-27gs60qc-b:unknown'
  );
  assert.equal(monitor('Màn hình Philips 27E1N1300AE/74 27 inch'), 'philips:27e1n1300ae74:unknown');
});

test('#3688 monitors: spaced slash-size, leading OLED before code, and trailing Gaming/Fast IPS stay out', () => {
  allKey(monitor, 'dell:ultrasharp-u2424h:unknown', [
    'Màn hình Dell UltraSharp U2424H 23.8 inch',
    'Màn hình Đồ họa Dell Ultrasharp U2424H/23.8 inch/FullHD (1920x1080)/IPS 120hz',
    'Màn hình Đồ họa Dell Ultrasharp U2424H/23.8inch/FullHD (1920x1080)/IPS 120hz',
  ]);
  allKey(monitor, 'gigabyte:go27q24:unknown', [
    'Màn hình Gaming Gigabyte GO27Q24 27 inch',
    'Màn hình LCD GIGABYTE 27" OLED GO27Q24 (2560 x 1440/ QD-OLED/ 240Hz/ 0.03ms/ FreeSync Premium Pro) (đen)',
    'Màn hình LCD GIGABYTE 27" QD-OLED GO27Q24',
  ]);
  allKey(monitor, 'gigabyte:gs25f2a:unknown', [
    'Màn hình Gigabyte GS25F2A 24.5 inch',
    "Màn hình LCD GIGABYTE 24.5'' GS25F2A Gaming (1920x1080/ IPS/ 240hz/ 1ms/ FreeSync Premium ) ( đen)",
  ]);
  assert.equal(
    monitor('Màn hình Samsung Odyssey G8 LS32HG806ESXXV Fast IPS 32" 6K 165Hz-3K 330Hz'),
    'samsung:odyssey-g8-ls32hg806esxxv:unknown'
  );
  assert.equal(
    monitor('Màn hình Samsung Odyssey G8 LS32HG806ESXXV Fast-IPS 32" 6K'),
    'samsung:odyssey-g8-ls32hg806esxxv:unknown'
  );
  // Series-prefixed OLED lines (Odyssey OLED G9) keep OLED, and Philips /74 codes stay whole.
  assert.equal(
    monitor('Màn hình Gaming Samsung Odyssey OLED G9 G93SD LS49DG930SEXXV 49 inch'),
    'samsung:odyssey-oled-g9-g93sd-ls49dg930sexxv:unknown'
  );
  assert.equal(monitor('Màn hình Philips 27E1N1300AE/74 27 inch'), 'philips:27e1n1300ae74:unknown');
});

test('#3688 cameras: leading Bo camera / Mini 4K prefixes and trailing warranty stay out of the key', () => {
  assert.equal(
    camera('Bộ camera Insta360 Go 3S Retro Bundle (Special Edition) (128GB)'),
    'insta360:go-3s-retro-bundle-special-edition-128gb:unknown'
  );
  assert.equal(
    camera('Camera Hành Trình Mini 4K Insta360 GO 3S Chống Nước Gắn Từ Tính, Nhỏ Gọn'),
    'insta360:go-3s:unknown'
  );
  allKey(camera, 'sony:zv-1:unknown', [
    'Máy ảnh Sony ZV-1',
    'Máy ảnh SONY ZV-1 Hàng Chính Hãng 24 THÁNG',
    'Máy ảnh Sony ZV-1 Bảo hành 12 tháng',
    'Máy ảnh Sony ZV-1 Bảo hành 12 tháng 1 đổi 1',
    'Máy ảnh Sony ZV-1 BH 12 tháng 1 đổi 1',
    'Máy ảnh SONY ZV-1 Hàng Chính Hãng 24 THÁNG 1 đổi 1',
  ]);
});
