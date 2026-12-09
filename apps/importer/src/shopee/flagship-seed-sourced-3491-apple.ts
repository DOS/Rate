import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * DOS/Rate#3491, Apple: four sourced seeds for products Rate Services listings carry with no
 * sourced master: AirPods Pro 2 (USB-C), Apple Watch SE 3 40mm Cellular, Apple Watch Series 10
 * 46mm Cellular Titanium and Apple Watch Ultra 3 49mm. Spec-only, like every seed: no listing,
 * price, merchant or review. Every spec group is cited in `sources` (a whole group, or a field
 * path where the page is narrower, -> URL), manufacturer pages only (apple.com/vn first, then
 * support.apple.com, then the Apple Newsroom for dates). Researched on 2026-12-09; every value
 * was read on a page fetched that day.
 *
 * Which Apple page serves which product:
 * - SE 3: apple.com/vn/apple-watch-se-3/specs is served and is the main source.
 * - Ultra 3 and Series 10: apple.com/vn and apple.com redirect their product and spec URLs to
 *   the Watch landing page (superseded by Ultra 4 and Series 12), so the Vietnamese support
 *   spec pages (support.apple.com/vi-vn) are the Vietnam-side source, with the English support
 *   page where the Vietnamese one states less (named per group in `sources`).
 * - AirPods Pro 2: apple.com serves only the AirPods Pro 3 at its AirPods Pro URLs and returns
 *   404 for AirPods Pro 2, so support.apple.com is the source. Apple has two AirPods Pro 2
 *   spec pages: en-us/111851 (Lightning case, IPX4) and en-us/111834 (MagSafe Charging Case
 *   USB-C, IP54). They disagree on water resistance, case connector and in-the-box cable, and
 *   this seed is the USB-C unit, so only 111834 (English and Vietnamese) is used.
 *
 * Disagreements and notes: the Vietnamese and English Ultra 3 and Series 10 support pages agree
 * on every value they share. The Ultra 3 pages state the S10 chip (not the S11 an older Rate
 * template carried) and 42 h / 72 h battery. The Series 10 page lists one titanium weight for
 * both titanium sizes and does not say whether titanium comes without cellular; the master is
 * the cellular titanium watch by its key. The SE 3 page does not say which of its two cellular
 * model numbers (A3326, A3328) fits 40 mm, so both are stated. The Ultra 3 pages list a Wi-Fi
 * and a cellular model only as A3281 (Ultra 3 is sold with cellular).
 *
 * Cellular values belong to the GPS + Cellular watch only, and the masters state the radio
 * plainly (as the Series 12 cellular masters of DOS/Rate#3087 do). Ultra 3 states 5G RedCap and
 * its 5G NR bands on both Apple pages, so it carries them; SE 3 and Series 10 do not.
 *
 * Left out because no fetched page states them (DOS/Rate#1858, listed in `retract_spec_fields`
 * so an older template write is removed): RAM, battery capacity in mAh, charging wattage,
 * screen diagonal, NFC, headphone jack, biometrics, CPU and GPU lines, camera group (none on
 * these devices), cellular 3G/2G bands, data speed, SIM type, VoLTE/VoWiFi, FCC and SAR values,
 * retail price, and, for Series 10, LTE band numbers and cellular model numbers (the page lists
 * neither). AirPods Pro 2: no colour (the support pages list none), no model number, no
 * battery capacity. The Series 10 and Ultra 3 colours are Apple's Vietnamese finish names.
 *
 * Watches carry the 64GB storage Apple states. Each key is the one the Production draft already
 * holds (`:64gb` for Series 10 and Ultra 3, `:unknown` for AirPods Pro 2 and the SE 3 cellular
 * watch), so a seed run updates that master and creates no second one.
 * Names follow the existing cellular watch masters (`... Cellular 64GB`).
 */

// AirPods Pro 2 with MagSafe Charging Case (USB-C).
const AP2_EN = 'https://support.apple.com/en-us/111834';
const AP2_VI = 'https://support.apple.com/vi-vn/111834';
const AP2_NEWS =
  'https://www.apple.com/newsroom/2023/09/apple-upgrades-airpods-pro-2nd-generation-with-usb-c-charging/';
// Apple Watch SE 3.
const SE3_VN = 'https://www.apple.com/vn/apple-watch-se-3/specs/';
const SE3_NEWS = 'https://www.apple.com/newsroom/2025/09/apple-introduces-apple-watch-se-3/';
// Apple Watch Series 10.
const S10_VI = 'https://support.apple.com/vi-vn/121202';
const S10_EN = 'https://support.apple.com/en-us/121202';
const S10_NEWS = 'https://www.apple.com/newsroom/2024/09/introducing-apple-watch-series-10/';
// Apple Watch Ultra 3.
const U3_VI = 'https://support.apple.com/vi-vn/125095';
const U3_EN = 'https://support.apple.com/en-us/125095';
const U3_NEWS = 'https://www.apple.com/newsroom/2025/09/introducing-apple-watch-ultra-3/';

const FDD_LTE_BANDS = 'FDD-LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 14, 17, 18, 19, 20, 25, 26, 28, 66, 71';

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
  'bands_3g',
  'bands_2g',
  'data_speed',
  'sim_type',
  'volte',
  'vowifi',
].map(field => `cellular.${field}`);
const UNSOURCED_REGULATORY = ['fcc_approval', 'sar_head', 'sar_body', 'sar_simultaneous'].map(
  field => `regulatory.${field}`
);
const OLD_TEMPLATE_FIELDS = [
  'availability.prices_msrp',
  'design.biometrics',
  'display.size_inch',
  'display.refresh_rate_hz',
  'hardware.cpu',
  'hardware.gpu',
  'hardware.ram_gb',
  'connectivity.nfc',
  'multimedia.headphone_jack_35mm',
  'battery.capacity_mah',
  'battery.fast_charging_w',
  'battery.reverse_charging',
  'key_specs.camera',
  'key_specs.ram',
];

/** Apple publishes no RAM and no battery capacity; a stored value has no source. */
const SE3_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  ...UNSOURCED_REGULATORY,
  ...OLD_TEMPLATE_FIELDS,
];
const SERIES10_RETRACTIONS: readonly string[] = [...SE3_RETRACTIONS, 'cellular.bands_4g'];
/** Ultra 3 states 5G RedCap and its 5G NR bands, so `cellular.has_5g` and `bands_5g` stay. */
const ULTRA3_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS.filter(field => field !== 'cellular.has_5g' && field !== 'cellular.bands_5g'),
  ...UNSOURCED_REGULATORY,
  ...OLD_TEMPLATE_FIELDS,
];
const EARBUD_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  'cellular.technology',
  'cellular.bands_4g',
  ...UNSOURCED_REGULATORY,
  ...['size_inch', 'type', 'resolution', 'refresh_rate_hz', 'ppi', 'protection', 'features'].map(
    field => `display.${field}`
  ),
  ...['cpu', 'gpu', 'ram_gb', 'storage_gb', 'storage_expansion', 'os'].map(
    field => `hardware.${field}`
  ),
  'availability.prices_msrp',
  'design.biometrics',
  'connectivity.wlan',
  'connectivity.location',
  'connectivity.nfc',
  'multimedia.headphone_jack_35mm',
  'battery.capacity_mah',
  'battery.fast_charging_w',
  'battery.reverse_charging',
  'key_specs.screen',
  'key_specs.camera',
  'key_specs.storage',
  'key_specs.ram',
];

const AIRPODS_PRO_2: FlagshipDeviceSeed = {
  categorySlug: 'earbuds',
  brand: 'Apple',
  model: 'AirPods Pro 2 (USB-C)',
  variant_name: 'Tiêu chuẩn',
  model_key: 'apple:airpods-pro-2:unknown',
  name: 'Apple AirPods Pro 2 (USB-C)',
  slug: 'apple-airpods-pro-2-usb-c',
  description:
    'Tai nghe Apple AirPods Pro (thế hệ 2) kèm hộp sạc MagSafe (USB-C): chip H2 trong tai nghe và chip U1 trong hộp sạc, chống ồn chủ động, Adaptive Audio, chế độ Transparency, Bluetooth 5.3, kháng bụi, mồ hôi và nước chuẩn IP54, nghe đến 6 giờ mỗi lần sạc và đến 30 giờ khi kèm hộp sạc.',
  ram_gb: null,
  storage_gb: null,
  screen_size_inch: null,
  battery_mah: null,
  has_5g: false,
  colors: [],
  images: [
    'https://www.apple.com/newsroom/images/2023/09/apple-introduces-new-airpods-pro-2nd-generation/article/Apple-AirPods-Pro-2nd-generation-USB-C-connection-230912_inline.jpg.large.jpg',
  ],
  specifications: {
    category_slug: 'earbuds',
    availability: {
      announced: '2023, September 12',
      status: 'Available from 2023, September 22 (orders from 2023, September 12)',
    },
    design: {
      dimensions:
        'Each earbud 30.9 x 21.8 x 24.0 mm (height x width x depth); MagSafe Charging Case (USB-C) 45.2 x 60.6 x 21.7 mm',
      weight_g: 5.3,
      materials:
        '100% recycled aluminium in the case hinge; 35% or more recycled plastic in multiple components',
      build:
        'Earbud weight 5.3 g each; MagSafe Charging Case (USB-C) with speaker and lanyard loop 50.8 g. Silicone ear tips in four sizes (XS, S, M, L)',
      resistance:
        'Dust, sweat and water resistant IP54, earbuds and charging case; the rating is not permanent and the case should not be charged when wet',
      keys: 'Touch control on the stem: press to play, pause or answer, press twice to skip forward, three times to skip back, press and hold to switch listening modes, swipe up or down for volume',
    },
    hardware: {
      chipset: 'Apple H2 headphone chip (earbuds); Apple U1 chip (MagSafe Charging Case, USB-C)',
    },
    battery: {
      type: 'Earbuds up to 6 h of listening on one charge (up to 5.5 h with Spatial Audio and head tracking), up to 4 h of Lossless Audio with Apple Vision Pro; with the charging case up to 30 h of listening; 5 min in the case gives about 1 h of listening',
      charging:
        'Charging case works with a MagSafe charger, an Apple Watch charger, a Qi-certified charger or a USB-C connector; USB-C charge cable in the box',
    },
    connectivity: {
      bluetooth: '5.3',
      usb: 'USB-C (MagSafe Charging Case)',
      sensors:
        'Dual beamforming microphones, inward-facing microphone, skin-detect sensor, motion-detecting accelerometer, speech-detecting accelerometer, touch control',
    },
    multimedia: {
      loudspeaker: 'Custom high-excursion Apple driver, custom high dynamic range amplifier',
      audio_features:
        'Active Noise Cancellation, Adaptive Audio, Transparency mode, Conversation Awareness, Voice Isolation, Personalized Volume, Loud Sound Reduction, Personalized Spatial Audio with dynamic head tracking, Adaptive EQ, vent system for pressure equalization; Lossless Audio with Apple Vision Pro',
    },
    regulatory: {
      certifications:
        'IP54 per IEC 60529 (AirPods Pro and charging case), tested in controlled laboratory conditions',
    },
  },
  key_specs: {
    chip: 'Apple H2 (earbuds), Apple U1 (case)',
    battery: 'Up to 6 h (30 h with case), IP54',
  },
  sources: {
    availability: AP2_NEWS,
    'availability.announced': AP2_NEWS,
    'availability.status': AP2_NEWS,
    design: AP2_VI,
    'design.materials': AP2_EN,
    'design.keys': AP2_EN,
    hardware: AP2_VI,
    'hardware.chipset': AP2_VI,
    battery: AP2_VI,
    'battery.type': AP2_EN,
    connectivity: AP2_VI,
    'connectivity.bluetooth': AP2_VI,
    'connectivity.sensors': AP2_EN,
    multimedia: AP2_EN,
    regulatory: AP2_VI,
    'regulatory.certifications': AP2_VI,
  },
  aliases: [
    'Tai nghe Apple AirPods Pro (2nd Gen) USB-C',
    'AirPods Pro 2 MagSafe Charging Case USB-C',
    'Tai nghe Bluetooth Apple AirPods Pro 2 cổng sạc USB-C',
  ],
  retract_spec_fields: EARBUD_RETRACTIONS,
};

const WATCH_SE3_40_CELLULAR: FlagshipDeviceSeed = {
  categorySlug: 'smartwatches',
  brand: 'Apple',
  model: 'Watch SE 3 40mm Cellular',
  variant_name: '64GB',
  model_key: 'apple:watch-se-3-40mm-cellular:unknown',
  name: 'Apple Watch SE 3 40mm Cellular 64GB',
  slug: 'apple-watch-se-3-40mm-cellular',
  description:
    'Apple Watch SE 3 40mm GPS + Cellular vỏ nhôm: kết nối di động RedCap for LTE, màn hình Always-On Retina OLED LTPO 324 x 394 pixel, chip S10 và bộ nhớ 64GB, pin dùng cả ngày (đến 18 giờ), sạc nhanh 80% trong khoảng 45 phút, kháng nước 50 m.',
  ram_gb: null,
  storage_gb: 64,
  screen_size_inch: null,
  battery_mah: null,
  has_5g: false,
  colors: ['Đêm Xanh Thẳm', 'Ánh Sao'],
  images: [
    'https://www.apple.com/vn/apple-watch-se-3/images/meta/apple-watch-se-3__d0wwc67lzg02_og.png',
  ],
  specifications: {
    category_slug: 'smartwatches',
    availability: {
      announced: '2025, September 9',
      status: 'Available from 2025, September 19 (pre-orders from 2025, September 9)',
    },
    design: {
      dimensions: '40 x 34 x 10.7 mm',
      weight_g: 26.4,
      materials: 'Aluminium case, Ion-X front glass',
      build: 'Weight (40 mm, GPS + Cellular): 26.4 g. Fits 130-200 mm wrists',
      resistance: 'Water resistant 50 m (ISO 22810:2010)',
      keys: 'Digital Crown with haptic feedback, side button, band release button',
      colors: ['Đêm Xanh Thẳm', 'Ánh Sao'],
    },
    display: {
      type: 'Always-On Retina, OLED, LTPO',
      resolution: '324 x 394 pixels (326 ppi)',
      ppi: 326,
      protection: 'Ion-X front glass',
      features: 'Up to 1000 nits peak, 2 nits minimum; display area 759 mm²',
    },
    hardware: {
      chipset: 'Apple S10 (64-bit dual-core processor), 4-core Neural Engine',
      storage_gb: 64,
      os: 'watchOS; needs an iPhone 11 or later (including iPhone SE 2nd generation or later) with iOS 27 or later',
    },
    battery: {
      type: 'Built-in rechargeable lithium-ion; up to 18 h normal use, up to 32 h in Low Power Mode, up to 7 h workout tracking',
      charging:
        'Fast charge: up to 80% in about 45 min, 15 min for up to 8 h of normal use, 8 min for up to 8 h of sleep tracking; Apple Watch Magnetic Fast Charger to USB-C Cable (1 m) in the box',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 4 (802.11n), 2.4 GHz',
      location: 'GPS L1 (GLONASS, Galileo, QZSS, BeiDou)',
      sensors:
        'Second-generation optical heart sensor, temperature sensor, compass, always-on altimeter, high-g accelerometer, high dynamic range gyroscope, ambient light sensor',
      other: 'Apple Pay; GymKit',
    },
    cellular: {
      technology:
        'GPS + Cellular model (A3326 and A3328; the page does not say which fits 40 mm): RedCap for LTE, cellular data plan required',
      bands_4g: `${FDD_LTE_BANDS}; TDD-LTE 38, 39, 40, 41`,
    },
    multimedia: {
      loudspeaker: 'Speaker with media playback',
      audio_features: 'Microphone',
    },
    regulatory: {
      certifications: 'Cellular model numbers A3326 and A3328',
    },
  },
  key_specs: {
    screen: 'Always-On LTPO OLED, 324 x 394 px, up to 1000 nits',
    chip: 'Apple S10, 4-core Neural Engine',
    battery: 'Up to 18 h (32 h Low Power Mode), 80% in about 45 min',
    storage: '64GB',
  },
  sources: {
    availability: SE3_NEWS,
    'availability.announced': SE3_NEWS,
    'availability.status': SE3_NEWS,
    design: SE3_VN,
    display: SE3_VN,
    hardware: SE3_VN,
    'hardware.chipset': SE3_VN,
    battery: SE3_VN,
    connectivity: SE3_VN,
    'connectivity.bluetooth': SE3_VN,
    cellular: SE3_VN,
    'cellular.technology': SE3_VN,
    'cellular.bands_4g': SE3_VN,
    multimedia: SE3_VN,
    regulatory: SE3_VN,
    'regulatory.certifications': SE3_VN,
  },
  aliases: [
    'Apple Watch SE 3 - Cellular, 40mm - Vỏ Nhôm Dây Cao Su M/L',
    'Apple Watch SE 3 LTE 40mm viền nhôm dây thể thao',
    'Apple Watch SE 3 40mm Cellular viền nhôm dây thể thao',
  ],
  retract_spec_fields: SE3_RETRACTIONS,
};

const SERIES10_46_COLORS = ['Xám Đá Phiến', 'Gold', 'Tự Nhiên'];

const WATCH_SERIES10_46_CELLULAR_TITANIUM: FlagshipDeviceSeed = {
  categorySlug: 'smartwatches',
  brand: 'Apple',
  model: 'Watch Series 10 46mm Cellular Titanium',
  variant_name: '64GB',
  model_key: 'apple:watch-series-10-46mm-cellular-titanium:64gb',
  name: 'Apple Watch Series 10 46mm Cellular Titanium 64GB',
  slug: 'apple-watch-series-10-46mm-cellular-titanium-64gb',
  description:
    'Apple Watch Series 10 46mm GPS + Cellular vỏ titan, kính sapphire: kết nối di động LTE và UMTS, màn hình Always-On Retina OLED LTPO3 416 x 496 pixel sáng đến 2000 nit, chip S10 và bộ nhớ 64GB, pin dùng cả ngày (đến 18 giờ), sạc nhanh 80% trong khoảng 30 phút, kháng nước 50 m.',
  ram_gb: null,
  storage_gb: 64,
  screen_size_inch: null,
  battery_mah: null,
  has_5g: false,
  colors: SERIES10_46_COLORS,
  images: [
    'https://www.apple.com/newsroom/images/2024/09/introducing-apple-watch-series-10/article/Apple-Watch-Series-10-titanium-natural-240909_inline.jpg.large.jpg',
  ],
  specifications: {
    category_slug: 'smartwatches',
    availability: {
      announced: '2024, September 9',
      status: 'Available from 2024, September 20 (pre-orders from 2024, September 9)',
    },
    design: {
      dimensions: '46 x 39 x 9.7 mm',
      weight_g: 41.7,
      materials: 'Titanium case, sapphire front crystal',
      build: 'Weight (46 mm titanium): 41.7 g. Fits 140-245 mm wrists',
      resistance: 'Water resistant 50 m (ISO 22810:2010), IP6X dust resistant',
      keys: 'Digital Crown with haptic feedback, side button, band release button',
      colors: SERIES10_46_COLORS,
    },
    display: {
      type: 'Always-On Retina, wide-angle OLED, LTPO3',
      resolution: '416 x 496 pixels (326 ppi)',
      ppi: 326,
      protection: 'Sapphire crystal (titanium)',
      features:
        'Up to 2000 nits peak, 1 nit minimum; up to 40% brighter when viewed at an angle; display area 1196 mm²',
    },
    hardware: {
      chipset:
        'Apple S10 SiP (64-bit dual-core processor), 4-core Neural Engine; Apple W3 wireless chip',
      storage_gb: 64,
      os: 'watchOS (the page links watchOS 11); needs an iPhone Xs or later (including iPhone SE 2nd generation or later) with iOS 18 or later',
    },
    battery: {
      type: 'Built-in rechargeable lithium-ion; up to 18 h normal use, up to 36 h in Low Power Mode',
      charging:
        'Fast charge: up to 80% in about 30 min, 15 min for up to 8 h of normal use, 8 min for up to 8 h of sleep tracking; Apple Watch Magnetic Fast Charger to USB-C Cable (1 m) in the box, 20 W USB-C adapter (A2305) not included',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 4 (802.11n)',
      location: 'GPS L1 (GLONASS, Galileo, QZSS, BeiDou)',
      sensors:
        'Electrical heart sensor, third-generation optical heart sensor, blood oxygen sensor, temperature sensor, depth gauge, water temperature sensor, compass, always-on altimeter, high-g accelerometer, high dynamic range gyroscope, ambient light sensor',
      other:
        'Second-generation Ultra Wideband chip (availability varies by region); Apple Pay; GymKit',
    },
    cellular: {
      technology:
        'GPS + Cellular model: LTE and UMTS, cellular data plan required (the page lists no band numbers or cellular model numbers)',
    },
    multimedia: {
      loudspeaker: 'Speaker with media playback',
      audio_features: 'Microphone with Voice Isolation',
    },
    regulatory: {
      certifications: 'Water resistant 50 m (ISO 22810:2010), IP6X dust resistant',
    },
  },
  key_specs: {
    screen: 'Always-On LTPO3 wide-angle OLED, 416 x 496 px, up to 2000 nits, sapphire',
    chip: 'Apple S10, 4-core Neural Engine',
    battery: 'Up to 18 h (36 h Low Power Mode), 80% in about 30 min',
    storage: '64GB',
  },
  sources: {
    availability: S10_NEWS,
    'availability.announced': S10_NEWS,
    'availability.status': S10_NEWS,
    design: S10_VI,
    'design.colors': S10_VI,
    'design.materials': S10_VI,
    display: S10_VI,
    hardware: S10_VI,
    'hardware.chipset': S10_VI,
    battery: S10_VI,
    connectivity: S10_VI,
    'connectivity.bluetooth': S10_VI,
    'connectivity.other': S10_EN,
    cellular: S10_VI,
    'cellular.technology': S10_VI,
    multimedia: S10_EN,
    regulatory: S10_VI,
    'regulatory.certifications': S10_VI,
  },
  aliases: [
    'Apple Watch Series 10 Cellular 46mm Viền Titan Dây Milan Loop',
    'Apple Watch Series 10 LTE 46mm Viền Titan Tự Nhiên',
    'Apple Watch Series 10 46mm Cellular Titanium Case',
  ],
  retract_spec_fields: SERIES10_RETRACTIONS,
};

const WATCH_ULTRA_3: FlagshipDeviceSeed = {
  categorySlug: 'smartwatches',
  brand: 'Apple',
  model: 'Watch Ultra 3 49mm',
  variant_name: '64GB',
  model_key: 'apple:watch-ultra-3:64gb',
  name: 'Apple Watch Ultra 3 49mm 64GB',
  slug: 'apple-watch-ultra-3-49mm-64gb',
  description:
    'Apple Watch Ultra 3 49mm GPS + Cellular vỏ titan cấp 5, kính sapphire phẳng: kết nối di động RedCap cho 5G và LTE, màn hình Always-On Retina OLED LTPO3 422 x 514 pixel sáng đến 3000 nit, chip S10 và bộ nhớ 64GB, pin đến 42 giờ (72 giờ ở chế độ Tiết kiệm pin), sạc nhanh 80% trong khoảng 45 phút, kháng nước 100 m, GPS hai tần số L1 và L5.',
  ram_gb: null,
  storage_gb: 64,
  screen_size_inch: null,
  battery_mah: null,
  has_5g: true,
  colors: ['Tự Nhiên', 'Đen'],
  images: [
    'https://www.apple.com/newsroom/images/2025/09/introducing-apple-watch-ultra-3/article/Apple-Watch-Ultra-3-hero-250909_big.jpg.large.jpg',
  ],
  specifications: {
    category_slug: 'smartwatches',
    availability: {
      announced: '2025, September 9',
      status: 'Available from 2025, September 19 (pre-orders from 2025, September 9)',
    },
    design: {
      dimensions: '49 x 44 x 12 mm',
      weight_g: 61.6,
      materials: 'Grade 5 titanium case, flat sapphire crystal',
      build: 'Weight 61.6 g (Natural) or 61.8 g (Black). Fits 130-210 mm wrists',
      resistance:
        'Water resistant 100 m (ISO 22810:2010), IP6X dust resistant (IEC 60529), recreational scuba diving to 40 m (EN13319, with a compatible third-party app), tested to MIL-STD 810H',
      keys: 'Digital Crown with haptic feedback, side button, customizable Action button',
      colors: ['Tự Nhiên', 'Đen'],
    },
    display: {
      type: 'Always-On Retina, wide-angle OLED, LTPO3, refresh rate listed as 1 Hz',
      resolution: '422 x 514 pixels (326 ppi)',
      ppi: 326,
      protection: 'Flat sapphire crystal',
      features: 'Up to 3000 nits peak, 1 nit minimum; display area 1245 mm²',
    },
    hardware: {
      chipset: 'Apple S10 (64-bit dual-core processor), 4-core Neural Engine',
      storage_gb: 64,
      os: 'watchOS; needs an iPhone 11 or later (including iPhone SE 2nd generation or later) with iOS 26 or later',
    },
    battery: {
      type: 'Built-in rechargeable lithium-ion; up to 42 h normal use, up to 72 h in Low Power Mode',
      charging:
        'Fast charge: up to 80% in about 45 min, 15 min for up to 12 h of normal use, 5 min for up to 8 h of sleep tracking; Apple Watch Magnetic Fast Charger to USB-C Cable (1 m) in the box',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 4 (802.11n), 2.4 GHz and 5 GHz',
      location: 'Precision dual-frequency GPS L1 and L5 (GPS, GLONASS, Galileo, QZSS, BeiDou)',
      sensors:
        'Electrical heart sensor, third-generation optical heart sensor, blood oxygen sensor, temperature sensor, depth gauge, water temperature sensor, compass, always-on altimeter, high-g accelerometer, high dynamic range gyroscope, ambient light sensor',
      other:
        'Second-generation Ultra Wideband chip (availability varies by region); Apple Pay; GymKit',
    },
    cellular: {
      has_5g: true,
      technology: 'GPS + Cellular model A3281: RedCap for 5G and LTE',
      bands_5g:
        'FDD-5G NR n1, n2, n3, n5, n7, n8, n12, n14, n20, n25, n26, n28, n66, n71; TDD-5G NR n38, n40, n41, n53',
      bands_4g: `${FDD_LTE_BANDS}; TDD-LTE 38, 39, 40, 41, 53`,
    },
    multimedia: {
      loudspeaker: 'Dual speakers, siren',
      audio_features: 'Three-microphone array with beamforming and wind noise mitigation',
    },
    regulatory: {
      certifications: 'Cellular model number A3281',
    },
  },
  key_specs: {
    screen: 'Always-On LTPO3 wide-angle OLED, 422 x 514 px, up to 3000 nits, sapphire',
    chip: 'Apple S10, 4-core Neural Engine',
    battery: 'Up to 42 h (72 h Low Power Mode), 80% in about 45 min',
    storage: '64GB',
  },
  sources: {
    availability: U3_NEWS,
    'availability.announced': U3_NEWS,
    'availability.status': U3_NEWS,
    design: U3_VI,
    'design.colors': U3_VI,
    display: U3_VI,
    hardware: U3_VI,
    'hardware.chipset': U3_VI,
    battery: U3_VI,
    connectivity: U3_VI,
    'connectivity.bluetooth': U3_VI,
    cellular: U3_VI,
    'cellular.technology': U3_VI,
    'cellular.bands_5g': U3_VI,
    'cellular.bands_4g': U3_VI,
    multimedia: U3_EN,
    regulatory: U3_VI,
    'regulatory.certifications': U3_VI,
  },
  aliases: [
    'Apple Watch Ultra 3 GPS + Cellular 49mm',
    'Apple Watch Ultra 3 - GPS + Cellular, 49mm - Vỏ Titan Tự Nhiên Dây Alpine',
    'Apple Watch Ultra 3 5G 49mm viền titan',
  ],
  retract_spec_fields: ULTRA3_RETRACTIONS,
};

export const SOURCED_SEEDS_3491_APPLE: FlagshipDeviceSeed[] = [
  AIRPODS_PRO_2,
  WATCH_SE3_40_CELLULAR,
  WATCH_SERIES10_46_CELLULAR_TITANIUM,
  WATCH_ULTRA_3,
];
