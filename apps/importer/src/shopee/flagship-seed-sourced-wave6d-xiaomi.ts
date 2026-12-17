import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

const MI_17_PRO_MAX_SPECS = 'https://www.mi.com/prod/xiaomi-17-pro-max/specs';
const MI_17_PRO_MAX_OVERVIEW = 'https://www.mi.com/prod/xiaomi-17-pro-max';
const MI_17_PRO_MAX_BUY = 'https://www.mi.com/shop/buy/detail?product_id=21936';

/**
 * Official 800x800 Xiaomi 17 Pro Max product render served on the mi.com buy gallery
 * (verified HTTP 200, image/png, 112,873 bytes). Replaces the hand seed's local placeholder
 * path (`/img/devices/xiaomi-17-pro-max-512gb.jpg`), which shared the Xiaomi 14 Ultra photo
 * hash and failed the `http(s)` image check on `evaluateElectronicsDraftPublish`.
 */
const MI_17_PRO_MAX_IMAGE =
  'https://cdn.cnbj0.fds.api.mi-img.com/b2c-shopapi-pms/pms_1758612893.85029794.png';

/**
 * Sourced seed for the Xiaomi 17 Pro Max 512GB (DOS/Rate#2646, wave 6d), replacing the last
 * unsourced hand-written draft seed from DOS/Rate#2608. Researched on 2026-12-17 directly from
 * Xiaomi's official brand-host pages (`mi.com/prod/xiaomi-17-pro-max/specs`,
 * `mi.com/prod/xiaomi-17-pro-max`, and `mi.com/shop/buy/detail?product_id=21936`).
 *
 * Spec-only: no listing, price, merchant or review.
 *
 * RAM and storage: Xiaomi's official spec page lists 12GB / 16GB LPDDR5X RAM and 512GB / 1TB
 * UFS 4.1 storage, and the official buy SKU selector sells BOTH 12GB+512GB and 16GB+512GB
 * (alongside 16GB+1TB). Because one 512GB storage master covers two official RAM sizes,
 * `variant_name` is `'512GB'`, `ram_gb` is `null`, `hardware.ram_gb` and `key_specs.ram` are
 * omitted and retracted from the old hand seed, and `xiaomi:17-pro-max:512gb` is registered in
 * `RAM_SOLD_IN_SEVERAL_SIZES` (`@repo/shared-data/rules`).
 *
 * Official Xiaomi pages also correct several inaccurate pre-launch values from the old hand
 * seed: 2608 x 1200 main display + 2.9" (976 x 596) rear AMOLED display, Xiaomi Dragon Crystal
 * Glass 3.0 front + Xiaomi Dragon Crystal Glass rear display cover, 162.9 x 77.6 x 8.0 mm and
 * 219 g, IP68 tested to 6 m for 30 min, Light Hunter 950L f/1.67 main camera + 50MP f/2.6 5x
 * periscope + 50MP f/2.4 102-degree ultrawide + 50MP f/2.2 AF front camera, 7500 mAh (typ) /
 * 7330 mAh (min) Xiaomi Jinshajiang battery with 100W wired / 50W wireless / 22.5W wired and
 * wireless reverse charging, USB 3.2 Gen 1, Bluetooth 5.4, Wi-Fi 7, UWB, 3D ultrasonic
 * fingerprint sensor, and four official colours (Đen, Trắng, Tím Khói Lạnh, Xanh Rừng).
 *
 * Left out and retracted because the official Xiaomi pages do not state them: announcement date,
 * VND retail MSRP, pixel density (PPI), card-slot / storage-expansion absence, single-SKU RAM
 * size, VoLTE / VoWiFi toggles, FCC ID, and head / body SAR.
 */
export const SOURCED_SEEDS_WAVE6D_XIAOMI: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: '17 Pro Max',
    variant_name: '512GB',
    model_key: 'xiaomi:17-pro-max:512gb',
    name: 'Xiaomi 17 Pro Max 512GB',
    slug: 'xiaomi-17-pro-max-512gb',
    description:
      'Xiaomi 17 Pro Max 512GB: màn hình AMOLED 6.9 inch (2608 x 1200) 120Hz độ sáng đỉnh 3500 nit kèm màn hình phụ mặt lưng AMOLED 2.9 inch, chip Snapdragon 8 Elite Gen 5 (3 nm), 3 camera sau Leica 50MP (chính Light Hunter 950L OIS, tele tiềm vọng 5x OIS, góc siêu rộng) và camera trước 50MP, pin Xiaomi Jinshajiang 7500 mAh sạc có dây 100W và không dây 50W, IP68.',
    ram_gb: null,
    storage_gb: 512,
    screen_size_inch: 6.9,
    battery_mah: 7500,
    has_5g: true,
    colors: ['Đen', 'Trắng', 'Tím Khói Lạnh', 'Xanh Rừng'],
    images: [MI_17_PRO_MAX_IMAGE],
    key_specs: {
      screen: '6.9" AMOLED (2608 x 1200), 120Hz, 3500 nit + màn phụ mặt lưng 2.9"',
      chip: 'Snapdragon 8 Elite Gen 5 (3 nm)',
      storage: '512GB UFS 4.1',
      camera: '3 camera sau Leica 50MP (chính OIS + tiềm vọng 5x OIS + siêu rộng); trước 50MP',
      battery: '7500 mAh (typ), sạc HyperCharge 100W có dây, 50W không dây',
    },
    specifications: {
      category_slug: 'smartphones',
      availability: {
        status:
          'Có trang sản phẩm chính thức trên mi.com (Xiaomi 17 Pro Max, các cấu hình 12GB+512GB, 16GB+512GB và 16GB+1TB)',
      },
      design: {
        dimensions: '162.9 x 77.6 x 8.0 mm',
        weight_g: 219,
        materials:
          'Kính mặt trước Xiaomi Dragon Crystal Glass 3.0, kính màn hình phụ mặt lưng Xiaomi Dragon Crystal Glass, khung viền bao quanh bo cong vi điểm bốn cạnh',
        resistance:
          'IP68 (IEC 60529: nước ngọt tĩnh sâu 6 m trong 30 phút, chênh lệch nhiệt độ nước không quá 5°C)',
        biometrics: 'Cảm biến vân tay siêu âm 3D dưới màn hình',
        colors: ['Đen', 'Trắng', 'Tím Khói Lạnh', 'Xanh Rừng'],
      },
      display: {
        size_inch: 6.9,
        type: 'AMOLED, màn hình Super Sunlight tiết kiệm điện, dải màu P3, độ sáng tối thiểu 1 nit, độ sáng đỉnh đa kịch bản 3500 nit',
        resolution: '2608 x 1200 pixels',
        refresh_rate_hz: 120,
        protection: 'Xiaomi Dragon Crystal Glass 3.0',
        features:
          'HDR10+, HDR Vivid, Dolby Vision, DC dimming toàn dải độ sáng, cảm ứng tối đa 300Hz, Original Color Pro, AOD toàn màn hình, cảm ứng tay ướt; màn hình phụ mặt lưng AMOLED 2.9" (976 x 596, tới 120Hz, P3, đỉnh 3500 nit, DC dimming, kính Xiaomi Dragon Crystal Glass)',
      },
      hardware: {
        chipset: 'Snapdragon 8 Elite Gen 5 Mobile Platform (tiến trình 3nm thế hệ 3 TSMC)',
        cpu: 'Qualcomm Oryon thế hệ 3, xung nhịp tối đa 4.60GHz',
        gpu: 'Adreno GPU; Qualcomm AI Engine; RAM LPDDR5X (12GB hoặc 16GB), bộ nhớ UFS 4.1',
        storage_gb: 512,
        os: 'Xiaomi HyperOS 3',
      },
      battery: {
        capacity_mah: 7500,
        type: 'Pin Xiaomi Jinshajiang 7500 mAh (typical) / 7330 mAh (minimum), pin tích hợp không tháo rời',
        charging:
          'Xiaomi HyperCharge có dây 100W, sạc không dây Xiaomi HyperCharge 50W, sạc ngược có dây và không dây 22.5W; QC3+ / QC3.0 / QC2.0 / PD3.0 / PD2.0 / 100W PPS',
        fast_charging_w: 100,
        reverse_charging: true,
      },
      camera: {
        rear_setup:
          'Triple Camera Leica Summilux (50MP chính, 50MP tele tiềm vọng 5x, 50MP góc siêu rộng)',
        main_camera:
          '50 MP Leica siêu dải động, cảm biến Light Hunter 950L, f/1.67, tiêu cự tương đương 23mm, điểm ảnh gộp 4-in-1 2.44µm, OIS, QPD, ống kính phi cầu 1G+6P',
        second_camera:
          '50 MP Leica tele tiềm vọng siêu thu sáng, cảm biến 1/2", f/2.6, zoom quang 5x, macro tele 30cm, OIS',
        third_camera:
          '50 MP Leica góc siêu rộng, f/2.4, tiêu cự tương đương 17mm, FOV 102°, siêu macro 5cm, AF',
        front_camera:
          '50 MP, f/2.2, FOV 90°, AF; quay video 4K 30/60fps, 1080p 30/60fps, 720p 30fps',
        flash: 'Đèn flash sau',
        video_recording:
          '8K 30fps; 4K 30/60/120fps; 1080p 30/60fps; 720p 30fps; quay chậm 720p 120/240/480/960/1920fps và 1080p 120/240/960fps; Dolby Vision',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Wi-Fi 7, Wi-Fi 6 Enhanced, Wi-Fi 5, Wi-Fi 4, 802.11a/b/g; 2.4GHz và 5GHz; MLO, 2x2 MIMO, 8x8 Sounding cho MU-MIMO, Wi-Fi Direct, Miracast, 2.4G + 5G song song',
        usb: 'USB Type-C, USB 3.2 Gen 1',
        nfc: true,
        location:
          'BeiDou (B1I + B1C + B2a), GPS (L1 + L5), Galileo (E1 + E5a), GLONASS (G1), QZSS (L1 + L5), NavIC (L5), AGNSS',
        sensors:
          'Cảm biến tiệm cận, cảm biến ánh sáng dưới màn hình (nhiệt độ màu), cảm biến ánh sáng mặt sau (nhiệt độ màu), gia tốc kế, con quay hồi chuyển, la bàn điện tử, motor rung tuyến tính trục X, điều khiển hồng ngoại, cảm biến nhấp nháy, lấy nét laser, áp kế, cảm biến Hall',
        other:
          'UWB (Ultra-Wideband); Dual-Bluetooth; codec SBC / AAC / AptX / AptX HD / AptX Adaptive / LDAC / LHDC 5.0 / LC3 / MIHC',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'n1/n2/n3/n5/n7/n8/n12/n13/n18/n20/n25/n26/n28/n38/n40/n41/n48/n66/n70/n71/n77/n78/n79/n80/n81/n83/n84/n89',
        bands_4g:
          'FDD-LTE B1/B2/B3/B4/B5/B7/B8/B12/B13/B17/B18/B19/B20/B25/B26/B28/B66/B71; TDD-LTE B34/B38/B39/B40/B41/B42/B48',
        bands_3g: 'WCDMA B1/B2/B4/B5/B6/B8/B19',
        bands_2g: 'GSM B2/B3/B5/B8',
        technology: '5G / 4G / 3G / 2G (GSM / WCDMA / FDD-LTE / TDD-LTE / 5G)',
        data_speed: '4x4 MIMO, HPUE, HO RxD',
        sim_type: 'Hai khe Nano-SIM (4G/5G hai SIM song song, thoại HD hai SIM)',
      },
      multimedia: {
        loudspeaker: 'Loa kép âm thanh nổi, hệ thống 4 micro dải động cao',
        headphone_jack_35mm: false,
        audio_features:
          'Chứng nhận Hi-Res & Hi-Res Audio Wireless, Dolby Atmos, Spatial Audio, chia sẻ âm thanh, tai nghe kiểm âm thời gian thực; MP3, FLAC, APE, AAC, OGG, WAV, AMR, AWB; MP4, MKV, WEBM, 3GP, TS (HDR10+, Dolby Vision, HDR Vivid)',
      },
      regulatory: {
        certifications:
          'Model 2509FPN0BC, chứng nhận CCC 2025011606807005; màn hình đạt chứng nhận TÜV Rheinland Low Blue Light (Hardware Solution), Flicker Free, Circadian Friendly',
      },
    },
    sources: {
      availability: MI_17_PRO_MAX_BUY,
      'availability.status': MI_17_PRO_MAX_BUY,
      design: MI_17_PRO_MAX_SPECS,
      'design.materials': MI_17_PRO_MAX_OVERVIEW,
      'design.resistance': MI_17_PRO_MAX_OVERVIEW,
      display: MI_17_PRO_MAX_SPECS,
      'display.protection': MI_17_PRO_MAX_OVERVIEW,
      hardware: MI_17_PRO_MAX_SPECS,
      battery: MI_17_PRO_MAX_SPECS,
      camera: MI_17_PRO_MAX_SPECS,
      'camera.flash': MI_17_PRO_MAX_SPECS,
      connectivity: MI_17_PRO_MAX_SPECS,
      'connectivity.bluetooth': MI_17_PRO_MAX_SPECS,
      cellular: MI_17_PRO_MAX_SPECS,
      'cellular.bands_5g': MI_17_PRO_MAX_SPECS,
      'cellular.sim_type': MI_17_PRO_MAX_SPECS,
      'cellular.data_speed': MI_17_PRO_MAX_SPECS,
      multimedia: MI_17_PRO_MAX_SPECS,
      'multimedia.audio_features': MI_17_PRO_MAX_SPECS,
      regulatory: MI_17_PRO_MAX_SPECS,
      'regulatory.certifications': MI_17_PRO_MAX_OVERVIEW,
    },
    aliases: [
      'Xiaomi 17 Pro Max 5G 12GB/512GB',
      'Xiaomi 17 Pro Max 16GB/512GB',
      'Điện thoại Xiaomi 17 Pro Max 512GB',
    ],
    retract_spec_fields: [
      'availability.announced',
      'availability.prices_msrp',
      'design.build',
      'design.keys',
      'display.ppi',
      'hardware.ram_gb',
      'hardware.storage_expansion',
      'key_specs.ram',
      'cellular.volte',
      'cellular.vowifi',
      'regulatory.fcc_approval',
      'regulatory.sar_head',
      'regulatory.sar_body',
    ],
  },
];
