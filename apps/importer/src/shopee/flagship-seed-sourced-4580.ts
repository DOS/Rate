import type { FlagshipDeviceSeed } from './flagship-seed-data.js';
import { iphoneDuo } from './flagship-seed-sourced-wave1-apple.js';
import { ipadAir } from './flagship-seed-sourced-wave1-tablets-laptops.js';
import { SOURCED_SEEDS_WAVE1_XIAOMI } from './flagship-seed-sourced-wave1-xiaomi.js';

/**
 * Sourced seeds for 9 unseeded Core-5 products identified by the DOS/Rate-Services#1939
 * draft catalog audit (DOS/Rate#4580). Spec-only, like every seed: no listing, price,
 * merchant or review. Every spec group is cited in `sources` (a whole group, or a field
 * path where a page is narrower, -> https URL). The 4 new standalone seeds cite manufacturer
 * pages only; the 5 reused storage variants inherit their Wave 1 sources (which include
 * Wikipedia for iPhone Duo RAM/battery and Notebookcheck/FPT Shop for Xiaomi availability).
 *
 * 1. Storage variants of already-sourced 2025/2026 flagship models (5 seeds):
 *    - `apple:iphone-duo:1024gb`, `apple:iphone-duo:2048gb`: `iphoneDuo(1024)` and
 *      `iphoneDuo(2048)` from `flagship-seed-sourced-wave1-apple.ts`. apple.com/vn/iphone-duo/specs/
 *      lists 256GB, 512GB, 1TB and 2TB with identical specs (12GB RAM, A20 Pro, 4883 mAh).
 *    - `xiaomi:18-pro:256gb`: cloned from `xiaomi:18-pro:512gb` (`mi.com/vn/product/xiaomi-18-pro/specs/`
 *      lists 12GB+256GB and 12GB+512GB with identical hardware).
 *    - `apple:ipad-air-m4-11:512gb`: `ipadAir(11, 512)` from `flagship-seed-sourced-wave1-tablets-laptops.ts`.
 *    - `xiaomi:redmi-note-17-pro-max:256gb`: cloned from `xiaomi:redmi-note-17-pro-max:512gb`
 *      (`mi.com/vn/product/redmi-note-17-pro-max-5g/specs/` lists both 8GB+256GB and 12GB+256GB,
 *      so RAM is intentionally omitted on this shared storage key, matching `redmi-note-17-pro:256gb`).
 *
 * 2. Standalone Core-5 models (4 seeds):
 *    - `apple:airpods-max:unknown`: AirPods Max (shared across Lightning 2020 and USB-C 2024
 *      editions, so generation-specific connector/date/color fields are omitted), verified from
 *      support.apple.com/en-vn/121205, support.apple.com/vi-vn/121205, and Apple Newsroom. Uses
 *      official Apple Newsroom product lineup image (clean product photography only, no protection plan imagery).
 *    - `samsung:galaxy-tab-s12-ultra:256gb`: verified from samsung.com/vn SM-X946BZAAXXV (5G)
 *      and SM-X940NZAAXXV (Wi-Fi) plus Samsung Global Newsroom (2026-09-30).
 *    - `sony:mdr-zx310ap:unknown`: wired on-ear headphones with inline mic/remote, verified from
 *      sony-asia.com and sony.co.uk official specification pages.
 *    - `samsung:galaxy-tab-s10-plus:256gb`: verified from samsung.com/vn SM-X826BZAAXXV (5G)
 *      and SM-X820NZAAXXV (Wi-Fi).
 */

function clone<T>(value: T): T {
  return structuredClone(value);
}

function findSeed(seeds: readonly FlagshipDeviceSeed[], modelKey: string): FlagshipDeviceSeed {
  const seed = seeds.find(s => s.model_key === modelKey);
  if (!seed) throw new Error(`flagship-seed-sourced-4580: no seed for ${modelKey}`);
  return seed;
}

function xiaomi18Pro256(): FlagshipDeviceSeed {
  const base = clone(findSeed(SOURCED_SEEDS_WAVE1_XIAOMI, 'xiaomi:18-pro:512gb'));
  const specs = base.specifications as Record<string, Record<string, unknown>>;
  return {
    ...base,
    variant_name: '256GB',
    model_key: 'xiaomi:18-pro:256gb',
    name: 'Xiaomi 18 Pro 256GB',
    slug: 'xiaomi-18-pro-256gb',
    description: base.description.replace('12GB/512GB', '12GB/256GB'),
    storage_gb: 256,
    key_specs: { ...base.key_specs, storage: '256GB' },
    specifications: {
      ...base.specifications,
      hardware: { ...specs.hardware, storage_gb: 256 },
    },
    aliases: [
      'Xiaomi 18 Pro 12GB/256GB',
      'Điện thoại Xiaomi 18 Pro 5G 256GB',
      'Xiaomi 18 Pro 5G 12GB 256GB Chính hãng',
    ],
  };
}

function redmiNote17ProMax256(): FlagshipDeviceSeed {
  const base = clone(findSeed(SOURCED_SEEDS_WAVE1_XIAOMI, 'xiaomi:redmi-note-17-pro-max:512gb'));
  const specs = base.specifications as Record<string, Record<string, unknown>>;
  const hardware = { ...specs.hardware, storage_gb: 256 };
  delete hardware.ram_gb;
  const keySpecs = { ...base.key_specs, storage: '256GB' };
  delete keySpecs.ram;
  return {
    ...base,
    variant_name: '256GB',
    model_key: 'xiaomi:redmi-note-17-pro-max:256gb',
    name: 'Xiaomi Redmi Note 17 Pro Max 256GB',
    slug: 'xiaomi-redmi-note-17-pro-max-256gb',
    description: base.description.replace('8GB/512GB', '256GB'),
    ram_gb: null,
    storage_gb: 256,
    key_specs: keySpecs,
    specifications: {
      ...base.specifications,
      hardware,
    },
    aliases: [
      'Xiaomi Redmi Note 17 Pro Max 5G 8GB/256GB',
      'Điện thoại Xiaomi Redmi Note 17 Pro Max 5G 256GB',
      'REDMI Note 17 Pro Max 5G 12GB 256GB Chính hãng',
    ],
  };
}

// AirPods Max (USB-C) official Apple sources.
const APM_EN = 'https://support.apple.com/en-vn/121205';
const APM_VI = 'https://support.apple.com/vi-vn/121205';
const APM_NEWS =
  'https://www.apple.com/newsroom/2024/09/apple-introduces-airpods-4-and-a-hearing-health-experience-with-airpods-pro-2/';
const APM_IMAGE =
  'https://www.apple.com/newsroom/images/2024/09/apple-introduces-airpods-4/article/Apple-AirPods-Max-color-lineup-240909_big.jpg.large.jpg';

// Sony MDR-ZX310AP official Sony specification sources.
const SONY_ZX310AP_ASIA =
  'https://www.sony-asia.com/electronics/headband-headphones/mdr-zx310-zx310ap/specifications';
const SONY_ZX310AP_UK =
  'https://www.sony.co.uk/electronics/headband-headphones/mdr-zx310-zx310ap/specifications';

// Samsung Galaxy Tab S12 Ultra official Samsung Vietnam & Global Newsroom sources.
const SS_S12U_5G =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s12-ultra-5g-gray-256gb-sm-x946bzaaxxv/';
const SS_S12U_WIFI =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s12-ultra-gray-256gb-sm-x940nzaaxxv/';
const NEWS_S12 =
  'https://news.samsung.com/global/samsung-introduces-galaxy-tab-s12-series-the-ultimate-productivity-powerhouse-built-for-growth';
const SS_S12U_IMAGE =
  'https://images.samsung.com/is/image/samsung/p6pim/vn/sm-x946bzaaxxv/gallery/vn-galaxy-tab-s12-ultra-sm-x946-sm-x946bzaaxxv-thumb-554859231';

// Samsung Galaxy Tab S10+ official Samsung Vietnam sources.
const SS_S10P_5G =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s10-plus-gray-256gb-sm-x826bzaaxxv/';
const SS_S10P_WIFI =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s10-plus-gray-256gb-sm-x820nzaaxxv/';
const SS_S10P_IMAGE =
  'https://images.samsung.com/is/image/samsung/p6pim/vn/sm-x820nzaaxxv/gallery/vn-galaxy-tab-s10-plus-sm-x820-525550-sm-x820nzaaxxv-thumb-543843876';

const CAMERA_FIELDS = [
  'rear_setup',
  'main_camera',
  'second_camera',
  'third_camera',
  'fourth_camera',
  'flash',
  'video_recording',
  'front_camera',
].map(field => `camera.${field}`);

const CELLULAR_FIELDS = [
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
].map(field => `cellular.${field}`);

const UNSOURCED_REGULATORY = ['fcc_approval', 'sar_head', 'sar_body', 'sar_simultaneous'].map(
  field => `regulatory.${field}`
);

const BASE_AUDIO_RETRACTIONS: readonly string[] = [
  'availability.prices_msrp',
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  ...UNSOURCED_REGULATORY,
  'design.biometrics',
  ...['size_inch', 'type', 'resolution', 'refresh_rate_hz', 'ppi', 'protection', 'features'].map(
    field => `display.${field}`
  ),
  ...['cpu', 'gpu', 'ram_gb', 'storage_gb', 'storage_expansion', 'os'].map(
    field => `hardware.${field}`
  ),
  'connectivity.wlan',
  'connectivity.location',
  'connectivity.nfc',
  'battery.capacity_mah',
  'battery.fast_charging_w',
  'battery.reverse_charging',
  'key_specs.screen',
  'key_specs.camera',
  'key_specs.storage',
  'key_specs.ram',
];

const WIRELESS_HEADPHONE_RETRACTIONS: readonly string[] = [
  ...BASE_AUDIO_RETRACTIONS,
  'availability.announced',
  'connectivity.usb',
  'multimedia.headphone_jack_35mm',
];

const WIRED_HEADPHONE_RETRACTIONS: readonly string[] = [
  ...BASE_AUDIO_RETRACTIONS,
  'availability.announced',
  'hardware.chipset',
  'battery.type',
  'battery.charging',
  'connectivity.bluetooth',
  'connectivity.usb',
  'multimedia.headphone_jack_35mm',
  'key_specs.chip',
  'key_specs.battery',
];

const AIRPODS_MAX: FlagshipDeviceSeed = {
  categorySlug: 'earbuds',
  brand: 'Apple',
  model: 'AirPods Max',
  variant_name: 'Tiêu chuẩn',
  model_key: 'apple:airpods-max:unknown',
  name: 'Apple AirPods Max',
  slug: 'apple-airpods-max',
  description:
    'Tai nghe chụp tai chống ồn Apple AirPods Max: chip Apple H1 trên mỗi bên củ tai, driver động do Apple thiết kế, Khử Tiếng Ồn Chủ Động (ANC), chế độ Xuyên Âm, Âm Thanh Không Gian cá nhân hóa, EQ thích ứng, Bluetooth 5.0, thời lượng nghe lên đến 20 giờ.',
  ram_gb: null,
  storage_gb: null,
  screen_size_inch: null,
  battery_mah: null,
  has_5g: false,
  colors: [],
  images: [APM_IMAGE],
  key_specs: {
    chip: 'Apple H1 (mỗi bên củ tai)',
    battery: 'Lên đến 20 giờ nghe với ANC; sạc 5 phút cho khoảng 1,5 giờ nghe',
  },
  specifications: {
    category_slug: 'earbuds',
    availability: {
      status: 'Available in Lightning (2020) and USB-C (2024) editions',
    },
    design: {
      dimensions: '187.3 x 168.6 x 83.4 mm (height x width x depth, including cushions)',
      build:
        'Headphones 384.8 g (Lightning) / 386.2 g (USB-C), including cushions; Smart Case 134.5 g',
      keys: 'Digital Crown (turn for volume; press for play/pause, call controls, skip tracks, Siri); Noise Control button (switch between Active Noise Cancellation and Transparency mode)',
    },
    hardware: {
      chipset: 'Apple H1 headphone chip (each ear cup)',
    },
    battery: {
      type: 'Up to 20 hours of listening time on a single charge with Active Noise Cancellation enabled; up to 20 hours of movie playback with Spatial Audio on; storage in Smart Case preserves battery in an ultra-low-power state',
      charging:
        'Lightning (2020) or USB-C (2024) connector depending on edition; 5 min charge provides around 1.5 hours of listening time',
    },
    connectivity: {
      bluetooth: '5.0',
      sensors:
        'Optical sensor (each ear cup), position sensor (each ear cup), case-detect sensor (each ear cup), accelerometer (each ear cup), gyroscope (left ear cup)',
    },
    multimedia: {
      audio_features:
        'Apple-designed dynamic driver, custom high-amplitude amplifier, Active Noise Cancellation, Transparency mode, Personalized Spatial Audio with dynamic head tracking, Adaptive EQ; nine microphones total (eight for ANC, three for voice pickup including two shared with ANC)',
    },
    regulatory: {},
  },
  sources: {
    availability: APM_NEWS,
    design: APM_EN,
    hardware: APM_EN,
    battery: APM_EN,
    connectivity: APM_EN,
    multimedia: APM_VI,
    regulatory: APM_EN,
  },
  aliases: [
    'Tai nghe chụp tai Apple AirPods Max',
    'Tai nghe Apple AirPods Max Chính hãng',
    'Apple AirPods Max',
  ],
  retract_spec_fields: WIRELESS_HEADPHONE_RETRACTIONS,
};

const SONY_MDR_ZX310AP: FlagshipDeviceSeed = {
  categorySlug: 'earbuds',
  brand: 'Sony',
  model: 'MDR-ZX310AP',
  variant_name: 'Tiêu chuẩn',
  model_key: 'sony:mdr-zx310ap:unknown',
  name: 'Sony MDR-ZX310AP',
  slug: 'sony-mdr-zx310ap',
  description:
    'Tai nghe chụp tai có dây Sony MDR-ZX310AP: màng loa động 30 mm (nam châm Ferrite), dải tần 10 Hz - 24.000 Hz, trở kháng 24 ohm, độ nhạy 98 dB/mW, thiết kế gập gọn nhẹ khoảng 125 g, dây chữ Y dài 1,2 m tích hợp micro và nút điều khiển trên dây, jack 3,5 mm chữ L mạ vàng.',
  ram_gb: null,
  storage_gb: null,
  screen_size_inch: null,
  battery_mah: null,
  has_5g: false,
  colors: ['Black', 'White', 'Blue', 'Red'],
  images: [],
  key_specs: {},
  specifications: {
    category_slug: 'earbuds',
    availability: {
      status: 'Listed on Sony Asia Pacific and Sony UK official specification pages',
    },
    design: {
      weight_g: 125,
      build: 'Closed, dynamic on-ear headband folding headphones; weight approx. 125 g (without cord)',
      keys: 'In-line remote and microphone on cord for smartphone hands-free calling and track control',
      colors: ['Black', 'White', 'Blue', 'Red'],
    },
    hardware: {},
    // Empty on purpose: wired passive headphones have no battery, while the earbuds spec audit requires the group.
    battery: {},
    connectivity: {
      other: 'Wired 1.2 m Y-type cord; four-conductor gold-plated L-shaped stereo mini plug (3.5 mm)',
    },
    multimedia: {
      audio_features:
        '30 mm dynamic dome-type driver (Ferrite magnet); frequency response 10 Hz - 24,000 Hz; impedance 24 ohm (1 kHz); sensitivity 98 dB/mW; power handling capacity 1000 mW; in-line microphone',
    },
    regulatory: {},
  },
  sources: {
    availability: SONY_ZX310AP_ASIA,
    design: SONY_ZX310AP_ASIA,
    'design.colors': SONY_ZX310AP_UK,
    hardware: SONY_ZX310AP_ASIA,
    battery: SONY_ZX310AP_ASIA,
    connectivity: SONY_ZX310AP_ASIA,
    multimedia: SONY_ZX310AP_ASIA,
    regulatory: SONY_ZX310AP_ASIA,
  },
  aliases: [
    'Tai nghe chụp tai Sony MDR-ZX310AP',
    'Tai nghe Sony MDR-ZX310AP',
    'Tai nghe Sony MDR-ZX310AP chính hãng',
  ],
  retract_spec_fields: WIRED_HEADPHONE_RETRACTIONS,
};

const GALAXY_TAB_S12_ULTRA_256: FlagshipDeviceSeed = {
  categorySlug: 'tablets',
  brand: 'Samsung',
  model: 'Galaxy Tab S12 Ultra',
  variant_name: '256GB',
  model_key: 'samsung:galaxy-tab-s12-ultra:256gb',
  name: 'Samsung Galaxy Tab S12 Ultra 256GB',
  slug: 'samsung-galaxy-tab-s12-ultra-256gb',
  description:
    'Samsung Galaxy Tab S12 Ultra 12GB/256GB: màn hình Dynamic AMOLED 2X 14.6 inch 2960 x 1848 tần số quét 120Hz độ sáng đỉnh 1600 nit, chip MediaTek Dimensity 9500 (3 nm), camera sau kép 13MP + 8MP, camera trước 12MP, pin 11600 mAh sạc nhanh 45W, kháng nước bụi IP68, Wi-Fi 7, Bluetooth 6.0, kèm bút S Pen.',
  ram_gb: 12,
  storage_gb: 256,
  screen_size_inch: 14.6,
  battery_mah: 11600,
  has_5g: null,
  colors: ['Xám', 'Bạc'],
  images: [SS_S12U_IMAGE],
  key_specs: {
    screen: '14.6" Dynamic AMOLED 2X WQXGA+ 2960 x 1848, 120Hz, 1600 nits',
    chip: 'MediaTek Dimensity 9500 (3 nm), 8-core CPU (4.21GHz, 3.5GHz, 2.7GHz)',
    ram: '12GB',
    storage: '256GB (+ microSD 2TB)',
    camera: '13MP + 8MP sau; 12MP trước',
    battery: '11600 mAh, sạc nhanh 45W',
  },
  specifications: {
    category_slug: 'tablets',
    availability: {
      announced: '2026, September 30',
      status: 'Available from 2026, October 7 in select markets',
    },
    design: {
      dimensions: '208.5 x 326.3 x 5.1 mm (H x W x D as listed)',
      materials: 'Armor Aluminum',
      build: 'Weight 695 g (5G SM-X946B), 692 g (Wi-Fi SM-X940N). Battery is not removable',
      resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
      biometrics: 'Fingerprint (on display)',
      colors: ['Xám', 'Bạc'],
    },
    display: {
      size_inch: 14.6,
      type: 'Dynamic AMOLED 2X, 16M colors, 120Hz, peak 1600 nits, 1000 nits (HBM)',
      resolution: '2960 x 1848 pixels (WQXGA+)',
      refresh_rate_hz: 120,
      features: 'S Pen supported, S Pen included in box',
    },
    hardware: {
      chipset: 'MediaTek Dimensity 9500 (3 nm)',
      cpu: 'Octa-core (4.21GHz, 3.5GHz, 2.7GHz)',
      ram_gb: 12,
      storage_gb: 256,
      storage_expansion: 'microSD up to 2TB',
      os: 'Android 17, One UI 9',
    },
    battery: {
      capacity_mah: 11600,
      type: '11600 mAh (typical), non-removable; wireless video playback up to 23 h',
      charging: 'Super Fast Charging 2.0, up to 45W wired',
      fast_charging_w: 45,
    },
    camera: {
      rear_setup: 'Dual camera: 13 MP + 8 MP ultra-wide',
      main_camera: '13 MP, autofocus',
      second_camera: '8 MP ultra-wide',
      flash: 'Yes',
      video_recording: 'UHD 4K (3840 x 2160) @60fps',
      front_camera: '12 MP ultra-wide',
    },
    connectivity: {
      bluetooth: '6.0',
      wlan: 'Wi-Fi 7 (802.11a/b/g/n/ac/ax/be), 2.4 GHz + 5 GHz + 6 GHz, EHT320, MIMO, Wi-Fi Direct',
      usb: 'USB Type-C, USB 3.2 Gen 1',
      sensors: 'Accelerometer, fingerprint, gyro, geomagnetic, Hall, light',
      location: 'GPS, GLONASS, BeiDou, Galileo, QZSS',
      nfc: false,
    },
    // Empty on purpose: the key covers Wi-Fi and 5G listings, so no cellular value is true for both.
    cellular: {},
    multimedia: {
      loudspeaker: 'Quad speakers (4-channel spatial audio)',
    },
    regulatory: {
      certifications: 'Samsung Vietnam SKUs SM-X946BZAAXXV (5G) and SM-X940NZAAXXV (Wi-Fi)',
    },
  },
  sources: {
    availability: NEWS_S12,
    design: SS_S12U_5G,
    'design.build': SS_S12U_WIFI,
    display: SS_S12U_5G,
    hardware: SS_S12U_5G,
    'hardware.os': NEWS_S12,
    battery: SS_S12U_5G,
    camera: SS_S12U_5G,
    connectivity: SS_S12U_5G,
    cellular: SS_S12U_5G,
    multimedia: NEWS_S12,
    regulatory: SS_S12U_5G,
    'regulatory.certifications': SS_S12U_WIFI,
  },
  aliases: [
    'Samsung Galaxy Tab S12 Ultra 5G 12GB/256GB',
    'Samsung Galaxy Tab S12 Ultra Wifi 12GB/256GB',
    'Máy tính bảng Samsung Galaxy Tab S12 Ultra 256GB',
  ],
};

const GALAXY_TAB_S10_PLUS_256: FlagshipDeviceSeed = {
  categorySlug: 'tablets',
  brand: 'Samsung',
  model: 'Galaxy Tab S10 Plus',
  variant_name: '256GB',
  model_key: 'samsung:galaxy-tab-s10-plus:256gb',
  name: 'Samsung Galaxy Tab S10 Plus 256GB',
  slug: 'samsung-galaxy-tab-s10-plus-256gb',
  description:
    'Samsung Galaxy Tab S10+ 12GB/256GB: màn hình Dynamic AMOLED 2X 12.4 inch 2800 x 1752 phủ chống phản chiếu, CPU 8 nhân (3.4 GHz, 2.8 GHz, 2 GHz), camera sau kép 13MP + 8MP, camera trước 12MP góc siêu rộng, pin 10090 mAh, kháng nước bụi IP68, Wi-Fi 6E, Bluetooth 5.3, kèm bút S Pen.',
  ram_gb: 12,
  storage_gb: 256,
  screen_size_inch: 12.4,
  battery_mah: 10090,
  has_5g: null,
  colors: ['Xám Moonstone', 'Bạc Platinum'],
  images: [SS_S10P_IMAGE],
  key_specs: {
    screen: '12.4" Dynamic AMOLED 2X WQXGA+ 2800 x 1752, chống phản chiếu',
    chip: '8-core CPU (3.4 GHz, 2.8 GHz, 2 GHz)',
    ram: '12GB',
    storage: '256GB (+ microSD 1.5TB)',
    camera: '13MP + 8MP sau; 12MP góc siêu rộng trước',
    battery: '10090 mAh',
  },
  specifications: {
    category_slug: 'tablets',
    availability: {
      status:
        'Listed on Samsung Vietnam spec pages for SKU SM-X826BZAAXXV (5G) and SM-X820NZAAXXV (Wi-Fi)',
    },
    design: {
      dimensions: '185.4 x 285.4 x 5.6 mm (H x W x D as listed)',
      materials: 'Enhanced Armor Aluminum',
      build: 'Weight 576 g (5G SM-X826B), 571 g (Wi-Fi SM-X820N). Battery is not removable',
      resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
      biometrics: 'Fingerprint sensor',
      colors: ['Xám Moonstone', 'Bạc Platinum'],
    },
    display: {
      size_inch: 12.4,
      type: 'Dynamic AMOLED 2X, 16M colors, anti-reflection coating',
      resolution: '2800 x 1752 pixels (WQXGA+)',
      features: 'S Pen supported, S Pen included in box',
    },
    hardware: {
      cpu: '8-core: 3.4 GHz, 2.8 GHz, 2 GHz',
      ram_gb: 12,
      storage_gb: 256,
      storage_expansion: 'microSD up to 1.5TB',
      os: 'Android',
    },
    battery: {
      capacity_mah: 10090,
      type: '10090 mAh typical (9800 mAh rated minimum), non-removable',
    },
    camera: {
      rear_setup: 'Dual camera: 13 MP + 8 MP ultra-wide',
      main_camera: '13 MP, autofocus',
      second_camera: '8 MP ultra-wide',
      flash: 'Yes',
      video_recording: 'UHD 4K (3840 x 2160) @30fps',
      front_camera: '12 MP ultra-wide',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 802.11a/b/g/n/ac/ax, 2.4 GHz + 5 GHz + 6 GHz, HE160, MIMO, 1024-QAM, Wi-Fi Direct',
      usb: 'USB Type-C, USB 3.2 Gen 1',
      sensors: 'Accelerometer, fingerprint, gyro, geomagnetic, Hall, RGB light',
      location: 'GPS, GLONASS, BeiDou, Galileo, QZSS',
      nfc: false,
    },
    // Empty on purpose: the key covers Wi-Fi and 5G listings, so no cellular value is true for both.
    cellular: {},
    multimedia: {
      audio_features: 'Stereo speakers; USB Type-C audio',
    },
    regulatory: {
      certifications: 'Samsung Vietnam SKUs SM-X826BZAAXXV (5G) and SM-X820NZAAXXV (Wi-Fi)',
    },
  },
  sources: {
    availability: SS_S10P_5G,
    design: SS_S10P_5G,
    'design.build': SS_S10P_WIFI,
    display: SS_S10P_5G,
    hardware: SS_S10P_5G,
    battery: SS_S10P_5G,
    camera: SS_S10P_5G,
    connectivity: SS_S10P_5G,
    cellular: SS_S10P_5G,
    multimedia: SS_S10P_5G,
    regulatory: SS_S10P_5G,
    'regulatory.certifications': SS_S10P_WIFI,
  },
  aliases: [
    'Samsung Galaxy Tab S10 Plus 5G 12GB/256GB',
    'Samsung Galaxy Tab S10+ Wifi 12GB/256GB',
    'Máy tính bảng Samsung Galaxy Tab S10 Plus 256GB',
  ],
};

export const SOURCED_SEEDS_4580: FlagshipDeviceSeed[] = [
  iphoneDuo(1024),
  iphoneDuo(2048),
  xiaomi18Pro256(),
  ipadAir(11, 512),
  redmiNote17ProMax256(),
  AIRPODS_MAX,
  GALAXY_TAB_S12_ULTRA_256,
  SONY_MDR_ZX310AP,
  GALAXY_TAB_S10_PLUS_256,
];
