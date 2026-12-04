import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * Wave 6 sourced seeds (DOS/Rate#2608) for three hand-written seeds: samsung:galaxy-watch-ultra:32gb,
 * samsung:galaxy-tab-s10-ultra:256gb and oppo:find-x9-pro:512gb. Spec-only, like every seed: no
 * listing, price, merchant or review. Every spec group is cited in `sources` (a whole group, or a
 * field path where the page is narrower, -> URL). The `images` are the hand seeds' single image,
 * unchanged. Researched on 2026-12-04 from the manufacturer pages named below, fetched that day.
 *
 * What the pages do not state is left out and retracted (DOS/Rate#1858): no chipset name, GPU,
 * refresh rate, PPI, charging or reverse charging on the Samsung pages, no loudspeaker layout,
 * flash, VoLTE/VoWiFi, FCC ID or SAR anywhere, no announcement date and no price. The hand seeds'
 * Exynos W1000 (watch), Dimensity 9300+ (tablet), 45W charging (tablet), 10W charging (watch)
 * and the whole OPPO camera/battery/colour block were not on any manufacturer page and several
 * contradicted it (see the per-seed notes).
 *
 * Galaxy Watch Ultra: the samsung.com/vn page for SM-L705FDAAXXV (LTE 47 mm, Xam Titan) is the only
 * Vietnam page left for the 2024 Watch Ultra (the Watch Ultra2 replaced it in the listing, and
 * the page shows "Hang khong ban"). The key also catches "Watch Ultra 2025" titles; Samsung's
 * regional pages for that refresh list 64GB, the Vietnam page lists 32GB, so the seed states 32GB
 * as the key says. Bluetooth 5.3 and the A2DP/AVRCP/HFP/HSP profile list: the seed keeps the
 * version only (DOS/Rate#1955). The page does not name a chipset (the hand seed's "Exynos W1000"
 * is gone) and prints the "10 ATM", IP68 and MIL-STD-810H ratings only as text.
 *
 * Galaxy Tab S10 Ultra: samsung.com/vn has the 5G SKU (SM-X926BZAAXXV) and the Wi-Fi SKU
 * (SM-X920NZAAXXV). The key covers Wi-Fi and 5G listings (DOS/Rate#2027, #2029), so `cellular`
 * is empty and `has_5g` is null, exactly as for the Wave 2 Samsung tablets; the SKUs differ in
 * weight (723 g vs 718 g), so `weight_g` is left out and both are named in `design.build`. The
 * hand seed's "718 g" was the Wi-Fi weight and its "Dimensity 9300+", "120Hz", "45W" and
 * "AKG quad speakers" are on neither page. The pages list 12GB RAM for the 256GB option.
 *
 * OPPO Find X9 Pro: the hand seed described another phone (6500 mAh, 100W, a 200MP periscope
 * with 85 mm, Trang Ngoc Trai / Den Vu Tru / Xanh Titan, 1264 x 2780): the OPPO Vietnam page lists
 * 7500 mAh (rated; the product page calls 7500 mAh the typical value), 80W SUPERVOOC, 2772 x 1272,
 * colours Xam and Trang, CPH2791, 16GB + 512GB only. The spec page prints f/1.8 for the 50MP wide
 * camera while the product page prints f/1.5; the seed states no aperture for it rather than
 * choosing. OPPO prints the GPU as "Arm Mali Drage MC12"; the seed copies it.
 */

// Samsung Vietnam product pages (the specification table is on each SKU page).
const SS_WATCH_ULTRA =
  'https://www.samsung.com/vn/watches/galaxy-watch/galaxy-watch-ultra-titanium-gray-lte-sm-l705fdaaxxv/';
const SS_TAB_5G =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s10-ultra-gray-256gb-sm-x926bzaaxxv/';
const SS_TAB_WIFI =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s10-ultra-gray-256gb-sm-x920nzaaxxv/';
// OPPO Vietnam pages.
const OPPO_SPEC = 'https://www.oppo.com/vn/smartphones/series-find-x/find-x9-pro/specs/';
const OPPO_PAGE = 'https://www.oppo.com/vn/smartphones/series-find-x/find-x9-pro/';

const UNSOURCED_REGULATORY = ['fcc_approval', 'sar_head', 'sar_body', 'sar_simultaneous'].map(
  field => `regulatory.${field}`
);

const WATCH_ULTRA_RETRACTIONS: readonly string[] = [
  // A watch has no camera; its health sensors are not one (DOS/Rate#1796).
  ...[
    'rear_setup',
    'main_camera',
    'second_camera',
    'third_camera',
    'fourth_camera',
    'flash',
    'video_recording',
    'front_camera',
  ].map(field => `camera.${field}`),
  'key_specs.camera',
  ...UNSOURCED_REGULATORY,
  'availability.announced',
  'availability.prices_msrp',
  'design.biometrics',
  'display.refresh_rate_hz',
  'display.ppi',
  'hardware.chipset',
  'hardware.gpu',
  'hardware.storage_expansion',
  'battery.charging',
  'battery.fast_charging_w',
  'battery.reverse_charging',
  'connectivity.usb',
  'connectivity.other',
  'cellular.has_5g',
  'cellular.data_speed',
  'cellular.volte',
  'cellular.vowifi',
  'multimedia.loudspeaker',
  'multimedia.headphone_jack_35mm',
];

const TAB_S10_ULTRA_RETRACTIONS: readonly string[] = [
  ...UNSOURCED_REGULATORY,
  'availability.announced',
  'availability.prices_msrp',
  'design.weight_g',
  'display.refresh_rate_hz',
  'display.ppi',
  'display.protection',
  'hardware.chipset',
  'hardware.gpu',
  'battery.charging',
  'battery.fast_charging_w',
  'battery.reverse_charging',
  'camera.third_camera',
  'camera.fourth_camera',
  // The key covers Wi-Fi and 5G listings, so no cellular value is true for both.
  ...[
    'has_5g',
    'bands_5g',
    'bands_4g',
    'bands_3g',
    'bands_2g',
    'technology',
    'data_speed',
    'sim_type',
    'volte',
    'vowifi',
  ].map(field => `cellular.${field}`),
  'multimedia.loudspeaker',
  'multimedia.headphone_jack_35mm',
];

const FIND_X9_PRO_RETRACTIONS: readonly string[] = [
  ...UNSOURCED_REGULATORY,
  'availability.announced',
  'availability.prices_msrp',
  'camera.flash',
  'battery.reverse_charging',
  'cellular.data_speed',
  'cellular.volte',
  'cellular.vowifi',
  'multimedia.loudspeaker',
];

const galaxyWatchUltra: FlagshipDeviceSeed = {
  categorySlug: 'smartwatches',
  brand: 'Samsung',
  model: 'Galaxy Watch Ultra',
  variant_name: '32GB',
  model_key: 'samsung:galaxy-watch-ultra:32gb',
  name: 'Samsung Galaxy Watch Ultra 47mm 32GB',
  slug: 'samsung-galaxy-watch-ultra-32gb',
  description:
    'Samsung Galaxy Watch Ultra 47mm LTE (SM-L705FDAAXXV): màn hình Super AMOLED 1.5 inch 480 x 480 sáng đến 3000 nit, khung titan và kính sapphire, CPU 5 nhân, RAM 2GB, bộ nhớ 32GB, Wear OS Powered by Samsung, Bluetooth 5.3, NFC, GPS hai tần số L1 + L5, pin 590 mAh, kháng nước 10 ATM, IP68 và MIL-STD-810H.',
  ram_gb: 2,
  storage_gb: 32,
  screen_size_inch: 1.5,
  battery_mah: 590,
  has_5g: false,
  colors: ['Xám Titan', 'Trắng Titan', 'Bạc Titan'],
  images: [
    'https://images.samsung.com/is/image/samsung/p6pim/vn/2407/gallery/vn-galaxy-watch-ultra-l705-sm-l705fdaaxxv-542169674?$650_519_PNG$',
  ],
  specifications: {
    category_slug: 'smartwatches',
    availability: {
      status:
        'Samsung Vietnam product page for SKU SM-L705FDAAXXV (Galaxy Watch Ultra LTE 47mm, Xám Titan); the page shows "Hàng không bán" (not for sale)',
    },
    design: {
      dimensions: '47.4 x 47.1 x 12.1 mm',
      weight_g: 60.5,
      materials:
        'Titanium frame (Grade 4 titanium on parts of the front and back covers, the rest of the frame is a plastic and Grade 2 titanium mix), sapphire glass',
      build: 'Body weight 60.5 g. Battery is not removable. Dynamic Lug strap system',
      resistance:
        '10 ATM (100 m for 10 minutes, ISO 22810), IP68, MIL-STD-810H; withstands up to 55°C and 9,000 m altitude',
      keys: 'Quick Button',
      colors: ['Xám Titan', 'Trắng Titan', 'Bạc Titan'],
    },
    display: {
      size_inch: 1.5,
      type: 'Super AMOLED, 16M colours',
      resolution: '480 x 480 pixels (1.5 in, 37.3 mm)',
      protection: 'Sapphire glass',
      features: 'Up to 3000 nits brightness',
    },
    hardware: {
      cpu: '5-core, 1.6 GHz and 1.5 GHz (3 nm processor)',
      ram_gb: 2,
      storage_gb: 32,
      os: 'Wear OS Powered by Samsung',
    },
    battery: {
      capacity_mah: 590,
      type: '590 mAh typical, not removable; up to 80 h with always-on display off, up to 60 h with it on, up to 100 h in power-saving mode, up to 48 h in exercise power-saving mode',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 802.11a/b/g/n, 2.4 GHz + 5 GHz',
      location: 'GPS, GLONASS, BeiDou, Galileo; dual-frequency GPS (L1 + L5)',
      nfc: true,
      sensors:
        'Accelerometer, barometer, bioelectrical impedance analysis sensor, ECG sensor, gyro sensor, geomagnetic sensor, infrared temperature sensor, ambient light sensor, optical heart rate sensor',
    },
    cellular: {
      technology: '3G WCDMA, 4G LTE FDD, 4G LTE TDD',
      bands_3g: 'B1, B2, B4, B5, B8',
      bands_4g:
        'FDD-LTE B1, B2, B3, B4, B5, B7, B8, B12, B13, B14, B18, B19, B20, B25, B26, B28, B66, B71; TDD-LTE B40',
      sim_type: 'Pre-installed SIM',
    },
    multimedia: {
      audio_features: 'Audio playback formats: MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB',
    },
    regulatory: {
      certifications: 'Samsung Vietnam SKU SM-L705FDAAXXV (Galaxy Watch Ultra LTE 47mm)',
    },
  },
  key_specs: {
    screen: 'Super AMOLED 1.5 in 480 x 480, up to 3000 nits',
    chip: '5-core CPU, 1.6 GHz and 1.5 GHz',
    battery: '590 mAh, up to 100 h in power-saving mode',
    storage: '32GB',
    ram: '2GB',
  },
  sources: {
    availability: SS_WATCH_ULTRA,
    design: SS_WATCH_ULTRA,
    display: SS_WATCH_ULTRA,
    hardware: SS_WATCH_ULTRA,
    battery: SS_WATCH_ULTRA,
    connectivity: SS_WATCH_ULTRA,
    'connectivity.bluetooth': SS_WATCH_ULTRA,
    cellular: SS_WATCH_ULTRA,
    multimedia: SS_WATCH_ULTRA,
    regulatory: SS_WATCH_ULTRA,
    'regulatory.certifications': SS_WATCH_ULTRA,
  },
  aliases: [
    'Samsung Galaxy Watch Ultra LTE 47mm',
    'Đồng hồ thông minh Samsung Galaxy Watch Ultra 47mm LTE',
    'Samsung Galaxy Watch Ultra 47mm Titan',
  ],
  retract_spec_fields: WATCH_ULTRA_RETRACTIONS,
};

const galaxyTabS10Ultra: FlagshipDeviceSeed = {
  categorySlug: 'tablets',
  brand: 'Samsung',
  model: 'Galaxy Tab S10 Ultra',
  variant_name: '256GB',
  model_key: 'samsung:galaxy-tab-s10-ultra:256gb',
  name: 'Samsung Galaxy Tab S10 Ultra 5G 256GB',
  slug: 'samsung-galaxy-tab-s10-ultra-5g-256gb',
  description:
    'Samsung Galaxy Tab S10 Ultra 12GB/256GB: màn hình Dynamic AMOLED 2X 14.6 inch 2960 x 1848 phủ chống phản chiếu, CPU 8 nhân, camera sau 13MP và 8MP góc siêu rộng, camera trước 12MP kép, pin 11200 mAh, kháng nước bụi IP68, kèm bút S Pen, Wi-Fi 7, Bluetooth 5.3.',
  ram_gb: 12,
  storage_gb: 256,
  screen_size_inch: 14.6,
  battery_mah: 11200,
  has_5g: null,
  colors: ['Xám Moonstone', 'Bạc Platinum'],
  images: [
    'https://images.samsung.com/is/image/samsung/p6pim/vn/sm-x926bzaaxxv/gallery/vn-galaxy-tab-s10-ultra-sm-x926-sm-x926bzaaxxv-543681122?$650_519_PNG$',
  ],
  specifications: {
    category_slug: 'tablets',
    availability: {
      status:
        'Samsung Vietnam product pages for SKU SM-X926BZAAXXV (5G) and SM-X920NZAAXXV (Wi-Fi) show "Hàng không bán" (not for sale). Security updates until 31 October 2031',
    },
    design: {
      dimensions: '208.6 x 326.4 x 5.4 mm (H x W x D as listed)',
      materials:
        'Armor Aluminum frame and back (except Cam Deco, Pen Deco, side keys and SIM tray)',
      build: 'Weight 723 g (5G SM-X926B), 718 g (Wi-Fi SM-X920N). Battery is not removable',
      resistance: 'IP68 (IEC 60529; fresh water up to 1.5 m for up to 30 minutes)',
      biometrics: 'Fingerprint sensor',
      colors: ['Xám Moonstone', 'Bạc Platinum'],
    },
    display: {
      size_inch: 14.6,
      type: 'Dynamic AMOLED 2X, 16M colours, anti-reflection coating',
      resolution: '2960 x 1848 pixels (WQXGA+)',
      features:
        'Up to 930 nits peak brightness (adaptive, Vision Booster above 5,000 lux); S Pen supported (gestures and remote control), S Pen included',
    },
    hardware: {
      cpu: '8-core: 3.4 GHz, 2.8 GHz, 2 GHz',
      ram_gb: 12,
      storage_gb: 256,
      storage_expansion: 'microSD up to 1.5TB',
      os: 'Android',
    },
    battery: {
      capacity_mah: 11200,
      type: '11200 mAh typical (10880 mAh rated minimum), not removable; video playback up to 16 h (wireless), internet use up to 10 h (Wi-Fi, and LTE on the 5G model)',
    },
    camera: {
      rear_setup: 'Dual camera: 13 MP + 8 MP ultra-wide',
      main_camera: '13 MP, autofocus',
      second_camera: '8 MP ultra-wide',
      flash: 'Yes',
      video_recording: 'UHD 4K (3840 x 2160) @30fps',
      front_camera: '12 MP + 12 MP ultra-wide',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 802.11a/b/g/n/ac/ax/be, 2.4 GHz + 5 GHz + 6 GHz, EHT320, MIMO, 4096-QAM, Wi-Fi Direct',
      usb: 'USB Type-C, USB 3.2 Gen 1',
      sensors: 'Accelerometer, fingerprint, gyro, geomagnetic, Hall, light',
      location: 'GPS, GLONASS, BeiDou, Galileo, QZSS',
      nfc: false,
    },
    // Empty on purpose: the key covers Wi-Fi and 5G listings, so no cellular value is true for both.
    cellular: {},
    multimedia: {
      audio_features:
        'Audio playback formats: MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI, XMF, MXMF, IMY, RTTTL, RTX, OTA; video playback up to UHD 8K (7680 x 4320) @60fps',
    },
    regulatory: {
      certifications: 'Samsung Vietnam SKUs SM-X926BZAAXXV (5G) and SM-X920NZAAXXV (Wi-Fi)',
    },
  },
  key_specs: {
    screen: '14.6" Dynamic AMOLED 2X 2960 x 1848, chống phản chiếu',
    chip: '8-core CPU, 3.4 GHz, 2.8 GHz, 2 GHz',
    camera: '13MP + 8MP góc siêu rộng sau; 12MP + 12MP góc siêu rộng trước',
    battery: '11200 mAh',
    storage: '256GB (+ microSD 1.5TB)',
    ram: '12GB',
  },
  sources: {
    availability: SS_TAB_5G,
    design: SS_TAB_5G,
    'design.build': SS_TAB_WIFI,
    display: SS_TAB_5G,
    hardware: SS_TAB_5G,
    battery: SS_TAB_5G,
    camera: SS_TAB_5G,
    connectivity: SS_TAB_5G,
    cellular: SS_TAB_5G,
    multimedia: SS_TAB_5G,
    regulatory: SS_TAB_5G,
    'regulatory.certifications': SS_TAB_WIFI,
  },
  aliases: [
    'Samsung Galaxy Tab S10 Ultra 12GB/256GB',
    'Samsung Galaxy Tab S10 Ultra 5G 12GB/256GB',
    'Máy tính bảng Samsung Galaxy Tab S10 Ultra 256GB',
  ],
  retract_spec_fields: TAB_S10_ULTRA_RETRACTIONS,
};

const oppoFindX9Pro: FlagshipDeviceSeed = {
  categorySlug: 'smartphones',
  brand: 'OPPO',
  model: 'Find X9 Pro',
  variant_name: '16GB/512GB',
  model_key: 'oppo:find-x9-pro:512gb',
  name: 'OPPO Find X9 Pro 512GB',
  slug: 'oppo-find-x9-pro-512gb',
  description:
    'OPPO Find X9 Pro (CPH2791) 16GB + 512GB: màn hình AMOLED 6.78 inch 2772 x 1272 đến 3600 nit, chip MediaTek Dimensity 9500, camera Hasselblad với tele 200MP, camera chính 50MP và góc siêu rộng 50MP, pin 7500 mAh, sạc 80W SUPERVOOC và 50W AIRVOOC, kháng nước bụi IP66, IP68 và IP69.',
  ram_gb: 16,
  storage_gb: 512,
  screen_size_inch: 6.78,
  battery_mah: 7500,
  has_5g: true,
  colors: ['Xám', 'Trắng'],
  images: ['/img/devices/oppo-find-x9-pro-512gb.jpg'],
  key_specs: {
    screen: '6.78" AMOLED 2772 x 1272, 120Hz, 800 nit (1800 nit HBM)',
    chip: 'MediaTek Dimensity 9500',
    ram: '16GB LPDDR5X',
    storage: '512GB UFS 4.1',
    camera:
      'Sau: tele Hasselblad 200MP + chính 50MP + góc siêu rộng 50MP + 2MP đơn sắc; trước 50MP',
    battery: '7500 mAh, sạc 80W SUPERVOOC, không dây 50W AIRVOOC',
  },
  specifications: {
    category_slug: 'smartphones',
    availability: {
      status:
        'Listed on the OPPO Vietnam site as model CPH2791, 16GB + 512GB, with a "Mua ngay" (buy now) button',
    },
    design: {
      dimensions: '161.26 x 76.46 x 8.25 mm',
      weight_g: 224,
      materials: 'Corning Gorilla Glass Victus 2 front, aerospace-grade aluminium frame',
      build: 'Ultra-thin 1.15 mm bezels on all four sides',
      resistance: 'IP66, IP68 and IP69 (IEC 60529)',
      biometrics: 'In-display ultrasonic fingerprint sensor, face recognition',
      colors: ['Xám', 'Trắng'],
    },
    display: {
      size_inch: 6.78,
      type: 'AMOLED (flexible), up to 120Hz, 10-bit (1.07 billion colours), 800 nits typical, 1800 nits HBM, up to 3600 nits peak',
      resolution: '2772 x 1272 pixels (FHD+), 450 PPI',
      refresh_rate_hz: 120,
      ppi: 450,
      protection: 'Corning Gorilla Glass Victus 2',
      features:
        '95.5% screen-to-body ratio, 100% DCI-P3 in all three colour modes, touch sampling up to 240Hz (120Hz default), 2160Hz PWM dimming, 1 nit ultra-low brightness, TÜV Rheinland and SGS certified',
    },
    hardware: {
      chipset: 'MediaTek Dimensity 9500 (3 nm)',
      cpu: '8-core',
      gpu: 'Arm Mali Drage MC12',
      ram_gb: 16,
      storage_gb: 512,
      storage_expansion: 'Not supported (LPDDR5X RAM, UFS 4.1 storage)',
      os: 'ColorOS 16.0',
    },
    battery: {
      capacity_mah: 7500,
      type: 'Silicon-carbon anode; page lists 7500 mAh / 28.13 Wh (rated) and 7290 mAh / 27.34 Wh (standard), OPPO product page: 7500 mAh typical',
      charging:
        'Wired up to 80W SUPERVOOC and 80W UFCS (compatible with SUPERVOOC 67W and below, third-party UFCS 44W, PPS 55W, PD 11.7W); wireless up to 50W AIRVOOC',
      fast_charging_w: 80,
    },
    camera: {
      rear_setup: 'Quad: 50MP wide, 50MP ultra-wide, 200MP Hasselblad telephoto, 2MP monochrome',
      main_camera: '50 MP wide, 1/1.28" sensor, 23 mm, 84° FOV, 7P lens, autofocus, 4-axis OIS',
      second_camera: '50 MP ultra-wide, f/2.0, 15 mm, 120° FOV, 6P lens, autofocus',
      third_camera:
        '200 MP Hasselblad telephoto, f/2.1, 1/1.56" sensor, 70 mm, 34° FOV, 6P lens, autofocus, 4-axis OIS, macro down to 10 cm',
      fourth_camera: '2 MP monochrome, f/2.4, 88° FOV, 3P lens',
      video_recording:
        'Rear: 4K at 120/60/30fps (4K 120fps Dolby Vision), 1080p at 120/60/30fps, 720p at 30fps; slow-motion 4K 120fps, 1080p 240/120fps, 720p 480/240fps; optical zoom up to 3x, digital up to 18x',
      front_camera:
        '50 MP, f/2.0, 90° FOV, 5P lens, autofocus; 4K at 60/30fps, 1080p at 60/30fps, 720p at 30fps',
    },
    connectivity: {
      bluetooth: '6.0',
      wlan: 'Wi-Fi 7 (802.11be), Wi-Fi 6, Wi-Fi 5, 802.11a/b/g/n; 2.4GHz 2x2 + 5GHz 2x2, 5GHz 160MHz, 6GHz 320MHz, 2x2 MIMO, WLAN tethering',
      usb: 'USB Type-C, USB 3.2 Gen 1, OTG',
      nfc: true,
      location:
        'GPS (L1+L5), GLONASS (G1), BDS (B1I+B1C+B2a+B2b), Galileo (E1+E5a+E5b), QZSS (L1+L5), NavIC (L5); A-GNSS, WLAN and mobile network positioning',
      sensors:
        'Proximity, ambient light, colour temperature, electronic compass, accelerometer, gyroscope, in-display ultrasonic fingerprint, Hall, laser autofocus, spectral',
      other: 'Infrared remote control; Bluetooth BLE Audio',
    },
    cellular: {
      has_5g: true,
      bands_5g: 'n1/n2/n3/n5/n7/n8/n12/n20/n25/n26/n28/n38/n40/n41/n48/n66/n71/n75/n76/n77/n78/n79',
      bands_4g: 'FDD 1/2/3/4/5/7/8/12/13/17/18/19/20/25/26/28/32/66/71; TDD 38/39/40/41/42/48',
      bands_3g: 'WCDMA 1/2/4/5/6/8/19',
      bands_2g: 'GSM 850/900/1800/1900MHz',
      technology: 'GSM / WCDMA / LTE / 5G NR',
      sim_type: 'NanoSIM + Nano-USIM + eSIM',
    },
    multimedia: {
      headphone_jack_35mm: false,
      audio_features:
        'Bluetooth codecs SBC, AAC, LDAC, aptX, aptX HD, LHDC 5.0; USB-C supports digital headphones only',
    },
    regulatory: {
      certifications: 'Model number CPH2791 (OPPO Vietnam spec page)',
    },
  },
  sources: {
    availability: OPPO_SPEC,
    design: OPPO_SPEC,
    'design.materials': OPPO_PAGE,
    'design.build': OPPO_PAGE,
    'design.resistance': OPPO_PAGE,
    display: OPPO_SPEC,
    'display.type': OPPO_PAGE,
    'display.features': OPPO_PAGE,
    hardware: OPPO_SPEC,
    'hardware.chipset': OPPO_PAGE,
    battery: OPPO_SPEC,
    'battery.type': OPPO_PAGE,
    camera: OPPO_SPEC,
    'camera.rear_setup': OPPO_PAGE,
    'camera.main_camera': OPPO_PAGE,
    'camera.third_camera': OPPO_PAGE,
    'camera.video_recording': OPPO_PAGE,
    connectivity: OPPO_SPEC,
    cellular: OPPO_SPEC,
    multimedia: OPPO_SPEC,
    regulatory: OPPO_SPEC,
  },
  aliases: [
    'OPPO Find X9 Pro 5G 16GB/512GB',
    'Điện thoại OPPO Find X9 Pro 512GB',
    'OPPO Find X9 Pro (16GB/512GB)',
  ],
  retract_spec_fields: FIND_X9_PRO_RETRACTIONS,
};

export const SOURCED_SEEDS_WAVE6_SAMSUNG_OPPO: FlagshipDeviceSeed[] = [
  galaxyWatchUltra,
  galaxyTabS10Ultra,
  oppoFindX9Pro,
];
