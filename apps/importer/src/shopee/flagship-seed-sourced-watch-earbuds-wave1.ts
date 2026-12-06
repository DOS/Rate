import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * Wave 1 sourced seeds, part 3 (DOS/Rate#1995): seven smartwatches and three earbuds that the
 * 2026-11-29 Rate Services listing census (run 46214455900) found on two or more chains with
 * no master. Spec-only, like every seed: no listing, price, merchant or review. Every spec
 * group is cited in `sources` (a whole group, or a field path where the page is narrower, ->
 * URL), manufacturer pages first. Researched on 2026-11-29.
 *
 * What the sources do not state is left out, never filled from a template (DOS/Rate#1858):
 * no RAM and no battery capacity in mAh (Apple publishes neither), no screen diagonal, no
 * NFC, no FCC, CE or QCVN list, no Bluetooth profile list (Bluetooth is the version only,
 * DOS/Rate#1955), no camera group (a watch and earbuds have none, `category_slug` says so),
 * no listing price. No `images`: Rate holds no licensed picture of these yet.
 *
 * Watches carry the 64GB storage Apple states, so the keys end `:64gb` like the other Apple
 * Watch seeds; a listing that names no storage keys `:unknown` and lands on this single
 * variant. Earbuds have no storage and use `:standard` (a sizeless line keyed `unknown` takes
 * a live `standard` variant). Where Apple's Vietnam page and its English page differ (5G NR
 * bands and 5G RedCap are on the English pages only), the Vietnam page wins: it describes the
 * units Vietnamese chains sell. Watch cellular values belong to the GPS + Cellular models of
 * the line and say so; the GPS-only models carry none. The two cellular masters (DOS/Rate#3087)
 * hold only cellular watches and state the radio plainly.
 *
 * Not seeded although the census lists them: AirPods 4 (apple.com now serves the AirPods 5
 * page at its AirPods 4 URLs, so no source states the AirPods 4), JBL Live Beam 3 and
 * Redmi Buds 8 Pro (the manufacturer pages state no audio chip, no Bluetooth version or no
 * battery capacity, or refuse automated reads), the Huawei and Samsung watches (no readable
 * manufacturer spec page).
 */

// Apple Watch Series 12 (introduced 2026-09-09).
const S12_VN = 'https://www.apple.com/vn/apple-watch-series-12/specs/';
const S12_SUPPORT = 'https://support.apple.com/en-us/148589';
const S12_NEWS =
  'https://apple.com/newsroom/2026/09/introducing-apple-watch-series-12-with-the-all-new-health-sensing-system/';
// Apple Watch Ultra 4.
const U4_VN = 'https://www.apple.com/vn/apple-watch-ultra-4/specs/';
const U4_US = 'https://www.apple.com/apple-watch-ultra-4/specs/';
const U4_NEWS =
  'https://apple.com/newsroom/2026/09/apple-advances-health-and-fitness-capabilities-using-apple-intelligence/';
// Apple Watch SE 3 (introduced 2025-09-09).
const SE3_VN = 'https://www.apple.com/vn/apple-watch-se-3/specs/';
const SE3_NEWS = 'https://www.apple.com/newsroom/2025/09/apple-introduces-apple-watch-se-3/';
// AirPods 5.
const AP5_VN = 'https://www.apple.com/vn/airpods-5/specs/';
const AP5_SUPPORT = 'https://support.apple.com/en-gb/148759';
const AP5_NEWS =
  'https://apple.com/newsroom/2026/09/apple-introduces-airpods-5-with-best-in-class-open-ear-active-noise-cancellation/';
// Samsung Galaxy Buds4 and Buds4 Pro.
const BUDS_US = 'https://www.samsung.com/us/audio-sound/galaxy-buds4';
const BUDS4_VN =
  'https://www.samsung.com/vn/audio-sound/galaxy-buds/galaxy-buds4-black-sm-r540nzkaxxv/';
const BUDS4_PRO_VN =
  'https://www.samsung.com/vn/audio-sound/galaxy-buds/galaxy-buds4-pro-white-sm-r640nzwaxxv/';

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
/** Apple publishes no RAM and no battery capacity; a stored value has no source. */
const WATCH_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  ...UNSOURCED_REGULATORY,
  'hardware.ram_gb',
  'battery.capacity_mah',
  'key_specs.camera',
  'key_specs.ram',
];
const EARBUD_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  'cellular.technology',
  'cellular.bands_4g',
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
  'multimedia.headphone_jack_35mm',
  'battery.capacity_mah',
  'key_specs.screen',
  'key_specs.camera',
  'key_specs.storage',
  'key_specs.ram',
];

interface WatchInput {
  readonly modelName: string;
  readonly keyModel: string;
  readonly description: string;
  readonly colors: string[];
  readonly specifications: FlagshipDeviceSeed['specifications'];
  readonly keySpecs: FlagshipDeviceSeed['key_specs'];
  readonly sources: Readonly<Record<string, string>>;
  readonly aliases: readonly string[];
}

function watchSeed(input: WatchInput): FlagshipDeviceSeed {
  return {
    categorySlug: 'smartwatches',
    brand: 'Apple',
    model: input.modelName,
    variant_name: '64GB',
    model_key: `apple:${input.keyModel}:64gb`,
    name: `Apple ${input.modelName} 64GB`,
    slug: `apple-${input.keyModel}-64gb`,
    description: input.description,
    ram_gb: null,
    storage_gb: 64,
    screen_size_inch: null,
    battery_mah: null,
    has_5g: false,
    colors: input.colors,
    images: [],
    specifications: input.specifications,
    key_specs: input.keySpecs,
    sources: input.sources,
    aliases: input.aliases,
    retract_spec_fields: WATCH_RETRACTIONS,
  };
}

const WATCH_OS =
  'watchOS; needs an iPhone 11 or later (including iPhone SE 2nd generation or later) with iOS 27 or later';
const SERIES_12_SENSORS =
  'Second-generation electrical heart sensor, always-on optical heart sensor, blood oxygen sensor, temperature sensor, depth gauge to 6 m, water temperature sensor, compass, always-on altimeter, high-g accelerometer, high dynamic range gyroscope, ambient light sensor';

function series12(sizeMm: 42 | 46): FlagshipDeviceSeed {
  const is46 = sizeMm === 46;
  return watchSeed({
    modelName: `Watch Series 12 ${sizeMm}mm`,
    keyModel: `watch-series-12-${sizeMm}mm`,
    description: `Apple Watch Series 12 ${sizeMm}mm: màn hình Always-On Retina OLED LTPO3 ${is46 ? '416 x 496' : '374 x 446'} pixel, chip S11 và bộ nhớ 64GB, hệ thống cảm biến sức khỏe thế hệ mới, pin dùng cả ngày (đến 24 giờ), sạc nhanh 80% trong khoảng 30 phút, kháng nước 50 m.`,
    colors: [
      'Dark Bronze',
      'Light Gold',
      'Black',
      'Space Gray',
      'Radiant Gold',
      'Natural',
      'Pearl White',
      'Night Blue',
    ],
    specifications: {
      category_slug: 'smartwatches',
      availability: {
        announced: '2026, September 9',
        status: 'Available from 2026, September 18 (pre-orders from 2026, September 9)',
      },
      design: {
        dimensions: is46
          ? '46 x 40 x 9.7 mm (aluminium and titanium); 47 x 41 x 9.85 mm (ceramic)'
          : '42 x 37 x 9.7 mm (aluminium and titanium); 43 x 37 x 9.85 mm (ceramic)',
        weight_g: is46 ? 39.5 : 32.2,
        materials:
          'Aluminium (Ceramic Shield 2 front crystal), titanium or ceramic (sapphire front crystal)',
        build: is46
          ? 'Weight: aluminium 39.5 g (GPS) or 38.6 g (GPS + Cellular), titanium 44.9 g, ceramic 51.3 g (Pearl White) or 52.9 g (Night Blue). Fits 140-245 mm wrists'
          : 'Weight: aluminium 32.2 g (GPS) or 31.5 g (GPS + Cellular), titanium 36.5 g, ceramic 41.7 g (Pearl White) or 42.8 g (Night Blue). Fits 130-200 mm wrists',
        resistance: 'Water resistant 50 m (ISO 22810:2010), IP6X dust resistant (IEC 60529)',
        keys: 'Digital Crown with haptic feedback, side button, band release button',
        colors: [
          'Dark Bronze',
          'Light Gold',
          'Black',
          'Space Gray',
          'Radiant Gold',
          'Natural',
          'Pearl White',
          'Night Blue',
        ],
      },
      display: {
        type: 'Always-On Retina, wide-angle OLED, LTPO3, refresh rate listed as 1 Hz',
        resolution: is46 ? '416 x 496 pixels (326 ppi)' : '374 x 446 pixels (326 ppi)',
        ppi: 326,
        protection: 'Ceramic Shield 2 (aluminium); sapphire crystal (titanium and ceramic)',
        features: `Up to 2000 nits peak, 1 nit minimum; display area ${is46 ? '1196' : '970'} mm²`,
      },
      hardware: {
        chipset: 'Apple S11 (64-bit dual-core processor), 4-core Neural Engine',
        storage_gb: 64,
        os: WATCH_OS,
      },
      battery: {
        type: 'Built-in rechargeable lithium-ion; up to 24 h normal use, up to 38 h in Low Power Mode, up to 10 h workout tracking',
        charging:
          'Fast charge: up to 80% in about 30 min, 15 min for up to 12 h of normal use; Apple Watch Magnetic Fast Charger to USB-C Cable (1 m) in the box',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 4 (802.11n), 2.4 GHz and 5 GHz',
        location: 'Precision L1 GPS (GPS, GLONASS, Galileo, QZSS, BeiDou)',
        sensors: SERIES_12_SENSORS,
        other: 'Second-generation Ultra Wideband chip; Apple Pay; GymKit',
      },
      cellular: {
        technology: 'GPS + Cellular models only (A3582, A3587): RedCap for LTE',
        bands_4g: `${FDD_LTE_BANDS}; TDD-LTE 38, 39, 40, 41 (GPS + Cellular models only)`,
      },
      multimedia: {
        loudspeaker: 'Speaker with media playback',
        audio_features: 'Microphone with Voice Isolation',
      },
      regulatory: {
        certifications: 'Cellular model numbers A3582 and A3587',
      },
    },
    keySpecs: {
      screen: `Always-On LTPO3 wide-angle OLED, ${is46 ? '416 x 496' : '374 x 446'} px, up to 2000 nits`,
      chip: 'Apple S11, 4-core Neural Engine',
      battery: 'Up to 24 h (38 h Low Power Mode), 80% in about 30 min',
      storage: '64GB',
    },
    sources: {
      availability: S12_NEWS,
      'availability.announced': S12_NEWS,
      'availability.status': S12_NEWS,
      design: S12_VN,
      'design.colors': S12_SUPPORT,
      'design.materials': S12_VN,
      display: S12_VN,
      hardware: S12_VN,
      'hardware.chipset': S12_VN,
      battery: S12_VN,
      connectivity: S12_VN,
      'connectivity.bluetooth': S12_VN,
      cellular: S12_VN,
      'cellular.technology': S12_VN,
      'cellular.bands_4g': S12_VN,
      multimedia: S12_VN,
      regulatory: S12_VN,
      'regulatory.certifications': S12_VN,
    },
    aliases: [
      `Apple Watch Series 12 - GPS, ${sizeMm}mm - Viền Nhôm Dây Cao Su ${is46 ? 'M/L' : 'S/M'}`,
      `Apple Watch Series 12 GPS ${sizeMm}mm viền nhôm dây thể thao`,
    ],
  });
}

/**
 * DOS/Rate#3087: the cellular Apple Watch listings of DOS/Rate#2535 are their own masters, keyed
 * `...-42mm-cellular` (aluminium) and `...-42mm-cellular-titanium` (the normalizer reads
 * "Cellular", "5G" and "LTE" as cellular, and "Titan" beside it as the titanium case). The values
 * are Apple's, narrowed to the cellular model: unlike the GPS seeds, nothing is hedged as
 * "GPS + Cellular models only" because every watch in these masters is a cellular one.
 */
function series12Cellular42(titanium: boolean): FlagshipDeviceSeed {
  const base = series12(42);
  const spec = base.specifications as Record<string, Record<string, unknown>>;
  const colors = titanium
    ? ['Radiant Gold', 'Natural']
    : ['Dark Bronze', 'Light Gold', 'Black', 'Space Gray'];
  const caseName = titanium ? 'titanium' : 'aluminium';
  return {
    ...base,
    model: titanium ? 'Watch Series 12 42mm Cellular Titanium' : 'Watch Series 12 42mm Cellular',
    model_key: titanium
      ? 'apple:watch-series-12-42mm-cellular-titanium:64gb'
      : 'apple:watch-series-12-42mm-cellular:64gb',
    name: titanium
      ? 'Apple Watch Series 12 42mm Cellular Titanium 64GB'
      : 'Apple Watch Series 12 42mm Cellular 64GB',
    slug: titanium
      ? 'apple-watch-series-12-42mm-cellular-titanium-64gb'
      : 'apple-watch-series-12-42mm-cellular-64gb',
    description: `Apple Watch Series 12 42mm Cellular vỏ ${titanium ? 'titan, kính sapphire' : 'nhôm, kính Ceramic Shield 2'}: kết nối di động RedCap for LTE, màn hình Always-On Retina OLED LTPO3 374 x 446 pixel, chip S11 và bộ nhớ 64GB, pin dùng cả ngày (đến 24 giờ), sạc nhanh 80% trong khoảng 30 phút, kháng nước 50 m.`,
    colors,
    specifications: {
      ...base.specifications,
      design: {
        ...spec.design,
        weight_g: titanium ? 36.5 : 31.5,
        materials: titanium
          ? 'Titanium case, sapphire front crystal'
          : 'Aluminium case, Ceramic Shield 2 front crystal',
        build: `Weight (42 mm ${caseName}${titanium ? '' : ', GPS + Cellular'}): ${titanium ? '36.5' : '31.5'} g. Fits 130-200 mm wrists`,
        dimensions: '42 x 37 x 9.7 mm',
        colors,
      },
      display: {
        ...spec.display,
        protection: titanium ? 'Sapphire crystal (titanium)' : 'Ceramic Shield 2 (aluminium)',
      },
      cellular: {
        technology: 'RedCap for LTE',
        bands_4g: `${FDD_LTE_BANDS}; TDD-LTE 38, 39, 40, 41`,
      },
    } as FlagshipDeviceSeed['specifications'],
    // The VN page names the colours per case, which the support page's list does not.
    sources: { ...base.sources, 'design.colors': S12_VN },
    aliases: titanium
      ? [
          'Apple Watch Series 12 Viền Titan Cellular 42mm Dây quấn Milan Titan',
          'Apple Watch Series 12 42mm (5G) Viền Titan vàng Dây Thép MJGL4SA/A',
        ]
      : [
          'Apple Watch Series 12 5G 42mm Viền nhôm Vàng Nhạt dây cao su Be Cát - S/M',
          'Apple Watch Series 12 LTE 42mm viền nhôm dây thể thao',
        ],
  };
}

function watchSe3(sizeMm: 40 | 44): FlagshipDeviceSeed {
  const is44 = sizeMm === 44;
  return watchSeed({
    modelName: `Watch SE 3 ${sizeMm}mm`,
    keyModel: `watch-se-3-${sizeMm}mm`,
    description: `Apple Watch SE 3 ${sizeMm}mm vỏ nhôm: màn hình Always-On Retina OLED ${is44 ? '368 x 448' : '324 x 394'} pixel, chip S10 và bộ nhớ 64GB, pin dùng cả ngày (đến 18 giờ), sạc nhanh 80% trong khoảng 45 phút, kháng nước 50 m, theo dõi giấc ngủ và nhiệt độ cổ tay.`,
    colors: ['Đêm Xanh Thẳm', 'Ánh Sao'],
    specifications: {
      category_slug: 'smartwatches',
      availability: {
        announced: '2025, September 9',
        status: 'Available from 2025, September 19 (pre-orders from 2025, September 9)',
      },
      design: {
        dimensions: is44 ? '44 x 38 x 10.7 mm' : '40 x 34 x 10.7 mm',
        weight_g: is44 ? 32.9 : 26.3,
        materials: 'Aluminium case, Ion-X front glass',
        build: is44
          ? 'Weight 32.9 g (GPS) or 33.0 g (GPS + Cellular). Fits 140-245 mm wrists'
          : 'Weight 26.3 g (GPS) or 26.4 g (GPS + Cellular). Fits 130-200 mm wrists',
        resistance: 'Water resistant 50 m (ISO 22810:2010)',
        keys: 'Digital Crown with haptic feedback, side button, band release button',
        colors: ['Đêm Xanh Thẳm', 'Ánh Sao'],
      },
      display: {
        type: 'Always-On Retina, OLED, LTPO',
        resolution: is44 ? '368 x 448 pixels (326 ppi)' : '324 x 394 pixels (326 ppi)',
        ppi: 326,
        protection: 'Ion-X front glass',
        features: `Up to 1000 nits peak, 2 nits minimum; display area ${is44 ? '977' : '759'} mm²`,
      },
      hardware: {
        chipset: 'Apple S10 (64-bit dual-core processor), 4-core Neural Engine',
        storage_gb: 64,
        os: WATCH_OS,
      },
      battery: {
        type: 'Built-in rechargeable lithium-ion; up to 18 h normal use, up to 32 h in Low Power Mode, up to 7 h workout tracking',
        charging:
          'Fast charge: up to 80% in about 45 min, 15 min for up to 8 h of normal use; Apple Watch Magnetic Fast Charger to USB-C Cable (1 m) in the box',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 4 (802.11n), 2.4 GHz only',
        location: 'GPS L1 (GLONASS, Galileo, QZSS, BeiDou)',
        sensors:
          'Second-generation optical heart sensor, temperature sensor, compass, always-on altimeter, high-g accelerometer, high dynamic range gyroscope, ambient light sensor',
        other: 'Apple Pay; GymKit',
      },
      cellular: {
        technology: 'GPS + Cellular models only (A3326, A3328): RedCap for LTE',
        bands_4g: `${FDD_LTE_BANDS}; TDD-LTE 38, 39, 40, 41 (GPS + Cellular models only)`,
      },
      multimedia: {
        loudspeaker: 'Speaker with media playback',
        audio_features: 'Microphone',
      },
      regulatory: {
        certifications: 'Cellular model numbers A3326 and A3328',
      },
    },
    keySpecs: {
      screen: `Always-On LTPO OLED, ${is44 ? '368 x 448' : '324 x 394'} px, up to 1000 nits`,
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
      `Apple Watch SE 3 - GPS, ${sizeMm}mm - Vỏ Nhôm Dây Cao Su ${is44 ? 'dây M/L' : 'M/L'}`,
      `Apple Watch SE 3 GPS ${sizeMm}mm viền nhôm dây thể thao`,
    ],
  });
}

function watchUltra4(): FlagshipDeviceSeed {
  return watchSeed({
    modelName: 'Watch Ultra 4',
    keyModel: 'watch-ultra-4',
    description:
      'Apple Watch Ultra 4 vỏ titan cấp 5, kính sapphire phẳng: màn hình Always-On Retina OLED LTPO3 422 x 514 pixel, sáng đến 3000 nit, chip S11 và bộ nhớ 64GB, pin đến 50 giờ (84 giờ ở chế độ Tiết kiệm pin), sạc nhanh 80% trong khoảng 45 phút, kháng nước 100 m và GPS hai tần số.',
    colors: ['Natural', 'Black'],
    specifications: {
      category_slug: 'smartwatches',
      availability: {
        announced: '2026, September 9',
      },
      design: {
        dimensions: '49 x 44 x 12 mm',
        weight_g: 63,
        materials: 'Grade 5 titanium case, flat sapphire crystal',
        build: 'Weight 63.0 g (Natural) or 63.1 g (Black). Fits 130-210 mm wrists',
        resistance:
          'Water resistant 100 m (ISO 22810:2010), IP6X dust resistant (IEC 60529), EN13319 recreational scuba diving to 40 m, MIL-STD 810H tested',
        keys: 'Digital Crown with haptic feedback, side button, customizable Action button',
        colors: ['Natural', 'Black'],
      },
      display: {
        type: 'Always-On Retina, wide-angle OLED, LTPO3, refresh rate listed as 1 Hz',
        resolution: '422 x 514 pixels (326 ppi)',
        ppi: 326,
        protection: 'Flat sapphire crystal',
        features: 'Up to 3000 nits peak, 1 nit minimum; display area 1245 mm²; Night Mode',
      },
      hardware: {
        chipset: 'Apple S11 (64-bit dual-core processor), 4-core Neural Engine',
        storage_gb: 64,
        os: WATCH_OS,
      },
      battery: {
        type: 'Built-in rechargeable lithium-ion; up to 50 h normal use, up to 84 h in Low Power Mode, up to 18 h workout tracking',
        charging:
          'Fast charge: up to 80% in about 45 min, 15 min for up to 18 h of normal use; Apple Watch Magnetic Fast Charger to USB-C Cable (1 m) in the box',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 4 (802.11n), 2.4 GHz and 5 GHz',
        location: 'Precision dual-frequency GPS (GPS, Galileo, QZSS, BeiDou)',
        sensors:
          'Second-generation electrical heart sensor, always-on optical heart sensor, blood oxygen sensor, temperature sensor, depth gauge, water temperature sensor, compass, always-on altimeter, high-g accelerometer, high dynamic range gyroscope, ambient light sensor',
        other:
          'Second-generation Ultra Wideband chip (availability varies by region); Apple Pay; GymKit',
      },
      cellular: {
        technology: 'RedCap for LTE (model A3579)',
        bands_4g: `${FDD_LTE_BANDS}; TDD-LTE 38, 39, 40, 41, 53`,
      },
      multimedia: {
        loudspeaker: 'Dual speakers, siren',
        audio_features:
          'Three-microphone array with beamforming and wind noise mitigation; media playback',
      },
      regulatory: {
        certifications: 'Cellular model number A3579',
      },
    },
    keySpecs: {
      screen: 'Always-On LTPO3 wide-angle OLED, 422 x 514 px, up to 3000 nits, sapphire',
      chip: 'Apple S11, 4-core Neural Engine',
      battery: 'Up to 50 h (84 h Low Power Mode), 80% in about 45 min',
      storage: '64GB',
    },
    sources: {
      availability: U4_NEWS,
      'availability.announced': U4_NEWS,
      design: U4_US,
      'design.dimensions': U4_VN,
      display: U4_US,
      hardware: U4_VN,
      'hardware.chipset': U4_VN,
      battery: U4_VN,
      connectivity: U4_VN,
      'connectivity.bluetooth': U4_VN,
      cellular: U4_VN,
      'cellular.technology': U4_VN,
      'cellular.bands_4g': U4_VN,
      multimedia: U4_US,
      regulatory: U4_VN,
      'regulatory.certifications': U4_VN,
    },
    aliases: [
      'Apple Watch Ultra 4 - GPS + Cellular, 49mm - Viền Titan Dây Alpine S',
      'Apple Watch Ultra 4 GPS + Cellular 49mm viền titan',
    ],
  });
}

interface EarbudInput {
  readonly brand: 'Apple' | 'Samsung';
  readonly model: string;
  readonly itemSlug: string;
  readonly name: string;
  readonly description: string;
  readonly colors: string[];
  readonly specifications: FlagshipDeviceSeed['specifications'];
  readonly keySpecs: FlagshipDeviceSeed['key_specs'];
  readonly sources: Readonly<Record<string, string>>;
  readonly aliases: readonly string[];
}

function earbudSeed(input: EarbudInput): FlagshipDeviceSeed {
  return {
    categorySlug: 'earbuds',
    brand: input.brand,
    model: input.model,
    variant_name: 'Tiêu chuẩn',
    model_key: `${input.brand.toLowerCase()}:${input.itemSlug}:standard`,
    name: input.name,
    slug: `${input.brand.toLowerCase()}-${input.itemSlug}`,
    description: input.description,
    ram_gb: null,
    storage_gb: null,
    screen_size_inch: null,
    battery_mah: null,
    has_5g: false,
    colors: input.colors,
    images: [],
    specifications: input.specifications,
    key_specs: input.keySpecs,
    sources: input.sources,
    aliases: input.aliases,
    // Template values an earlier AI or template write may have left on a master of this key
    // (the earbuds template has no display, camera or cellular network, DOS/Rate#1793). Any
    // retract list also makes the backfill overwrite the master's columns and description from
    // the seed (`seedMasterSpecUpdate`), which is intended: the seed is the sourced truth.
    retract_spec_fields: EARBUD_RETRACTIONS,
  };
}

function airpods5(): FlagshipDeviceSeed {
  return earbudSeed({
    brand: 'Apple',
    model: 'AirPods 5',
    itemSlug: 'airpods-5',
    name: 'Apple AirPods 5',
    description:
      'Tai nghe Apple AirPods 5 với chip H2, chống ồn chủ động kiểu open-ear, Adaptive Audio, Transparency, Conversation Awareness và Voice Isolation, Bluetooth 5.3, kháng bụi nước IP57; bản hộp sạc không dây có thêm loa Find My và cảm ứng vuốt chỉnh âm lượng.',
    // Apple's Vietnam page states no colour option; it describes the earbuds and the wireless
    // case as white in its image descriptions, which is the only colour stated.
    colors: ['White'],
    specifications: {
      category_slug: 'earbuds',
      availability: {
        announced: '2026, September 9',
        status: 'Available from 2026, September 18 (pre-orders from 2026, September 9)',
      },
      design: {
        dimensions:
          'Each earbud 30.2 x 18.3 x 18.1 mm (height x width x depth); case 46.2 x 50.1 x 21.2 mm',
        weight_g: 4.3,
        materials:
          '70% recycled plastic in the wireless charging case; 100% recycled aluminium in the case hinge',
        build:
          'Earbud weight 4.3 g each; case 32.3 g (USB-C case) or 34.7 g (Wireless Charging Case)',
        resistance: 'IP57 dust, sweat and water resistant (IEC 60529)',
        keys: 'Force sensor on the stem (press, hold); swipe for volume on the Wireless Charging Case version',
        colors: ['White'],
      },
      hardware: {
        chipset: 'Apple H2 headphone chip',
      },
      battery: {
        type: 'Earbuds up to 4 h with ANC on, 6 h with noise control off; with the USB-C case up to 20 h with ANC on. Wireless Charging Case version: earbuds 5 h / 7 h, with case up to 22 h with ANC on',
        charging:
          'USB-C case; the Wireless Charging Case also charges with an Apple Watch charger or a Qi charger; 5 min in the case gives about 1 h of battery life',
      },
      connectivity: {
        bluetooth: '5.3',
        usb: 'USB-C charging case',
        sensors:
          'Dual beam-forming microphones, inward-facing microphone, optical in-ear sensor, motion-detecting accelerometer, speech-detecting accelerometer, force sensor',
        other: 'Wireless Charging Case version has a speaker for Find My',
      },
      multimedia: {
        loudspeaker: 'Custom high-excursion Apple driver, custom high dynamic range amplifier',
        audio_features:
          'Active Noise Cancellation, Adaptive Audio, Transparency, Conversation Awareness, Voice Isolation, Personalised Spatial Audio with dynamic head tracking, Adaptive EQ',
      },
      regulatory: {
        certifications: 'Complies with EU Directive 2011/65/EU and its amendments (Apple)',
      },
    },
    keySpecs: {
      chip: 'Apple H2',
      battery: '4 h ANC on (20 h with case); Wireless Charging Case version 5 h (22 h)',
    },
    sources: {
      availability: AP5_NEWS,
      'availability.announced': AP5_NEWS,
      'availability.status': AP5_NEWS,
      design: AP5_VN,
      hardware: AP5_VN,
      'hardware.chipset': AP5_VN,
      battery: AP5_VN,
      connectivity: AP5_VN,
      'connectivity.bluetooth': AP5_VN,
      multimedia: AP5_SUPPORT,
      regulatory: AP5_VN,
      'regulatory.certifications': AP5_VN,
    },
    aliases: ['Tai nghe AirPods 5 - Sạc không dây', 'Tai nghe Apple AirPods 5 (hộp sạc USB-C)'],
  });
}

function galaxyBuds4(pro: boolean): FlagshipDeviceSeed {
  const label = pro ? 'Galaxy Buds4 Pro' : 'Galaxy Buds4';
  // The per-model Vietnam product page states the SKU (and, for the Pro, the colours).
  const vnPage = pro ? BUDS4_PRO_VN : BUDS4_VN;
  return earbudSeed({
    brand: 'Samsung',
    model: label,
    itemSlug: pro ? 'galaxy-buds4-pro' : 'galaxy-buds4',
    name: `Samsung ${label}`,
    description: pro
      ? 'Tai nghe Samsung Galaxy Buds4 Pro: driver 2 chiều (woofer và tweeter) với bộ khuếch đại kép, chống ồn chủ động Adaptive ANC 2.0, Bluetooth 6.1, codec SSC-UHQ 24-bit/96 kHz, 6 micro, kháng bụi nước IP57, kèm 3 cặp đệm silicone.'
      : 'Tai nghe Samsung Galaxy Buds4: driver 1 chiều với bộ khuếch đại đơn, chống ồn chủ động Adaptive ANC 1.0, Bluetooth 6.1, codec SSC-UHQ 24-bit/96 kHz, 6 micro, tai nghe kháng bụi nước IP54, hộp sạc hỗ trợ sạc không dây.',
    colors: ['White', 'Black'],
    specifications: {
      category_slug: 'earbuds',
      availability: {
        // The pages state no launch date; the SKUs prove the model is on sale at samsung.com.
        status: pro
          ? 'On sale at samsung.com (Vietnam SKU SM-R640NZWAXXV, US SKU SM-R640NZWAXAR)'
          : 'On sale at samsung.com (Vietnam SKU SM-R540NZKAXXV, US SKU SM-R540NZWAXAR)',
      },
      design: {
        ...(pro ? { build: 'Comes with 3 sets of silicone ear tips in different sizes' } : {}),
        resistance: pro
          ? 'Earbuds IP57 dust and water resistant (immersion up to 3 ft of fresh water for up to 30 minutes)'
          : 'Earbuds IP54 dust and water-splash resistant',
        keys: 'Swipe control, pinch control, head gestures (One UI 8.5 or later)',
        colors: ['White', 'Black'],
      },
      // Neither Samsung page states an audio chip, so the group the audit requires stays {}.
      hardware: {},
      battery: {
        type: pro
          ? 'Samsung lists play time as 7.0/30 hr with ANC off and 6.0/26 hr with ANC on'
          : 'Samsung lists play time as 6.0/30 hr with ANC off and 5.0/24 hr with ANC on',
        charging:
          'The charging case can be charged wirelessly (pad sold separately); charger and USB-C cable are not in the box',
      },
      connectivity: {
        bluetooth: '6.1',
        sensors: 'Six microphones (voice-isolating); head tracking for 360 Audio',
        other: 'LE Audio, Auracast, Super Clear Call; connects to iOS and PCs over Bluetooth only',
      },
      multimedia: {
        loudspeaker: pro
          ? 'Enhanced 2-way dynamic driver (woofer + tweeter), dual amplifier'
          : '1-way dynamic driver, single amplifier',
        audio_features: pro
          ? 'Codecs SSC-UHQ (24-bit / 96 kHz), SSC, AAC, SBC, LC3; Adaptive ANC 2.0, Adaptive Noise Control, Adaptive EQ, Volume EQ, 360 Audio with head tracking'
          : 'Codecs SSC-UHQ (24-bit / 96 kHz), SSC, AAC, SBC, LC3; Adaptive ANC 1.0, Adaptive Noise Control, Adaptive EQ, Volume EQ, 360 Audio with head tracking',
      },
      regulatory: {
        certifications: pro
          ? 'Model SM-R640 (Vietnam SKU SM-R640NZWAXXV, white)'
          : 'Model SM-R540 (Vietnam SKU SM-R540NZKAXXV, black)',
      },
    },
    keySpecs: {
      battery: pro
        ? '7 h ANC off, 6 h ANC on (Samsung 7.0/30 and 6.0/26)'
        : '6 h ANC off, 5 h ANC on (Samsung 6.0/30 and 5.0/24)',
    },
    sources: {
      availability: vnPage,
      design: BUDS_US,
      'design.colors': pro ? BUDS4_PRO_VN : BUDS_US,
      hardware: BUDS_US,
      battery: BUDS_US,
      connectivity: BUDS_US,
      'connectivity.bluetooth': BUDS_US,
      multimedia: BUDS_US,
      regulatory: vnPage,
      'regulatory.certifications': vnPage,
    },
    aliases: [`Tai nghe ${label}`, `Samsung ${label} chính hãng`],
  });
}

export const SOURCED_SEEDS_WATCH_EARBUDS_WAVE1: FlagshipDeviceSeed[] = [
  series12(42),
  series12(46),
  series12Cellular42(false),
  series12Cellular42(true),
  watchUltra4(),
  watchSe3(40),
  watchSe3(44),
  airpods5(),
  galaxyBuds4(false),
  galaxyBuds4(true),
];
