import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * DOS/Rate#2608, wave 6: sourced seeds that replace three hand-written Apple seeds (MacBook
 * Air M3 13 inch, Apple Watch Series 10 42mm, iPad Pro M4 11 inch). Spec-only, like every
 * seed: no listing, price, merchant or review. Every spec group is cited in `sources` (a
 * whole group, or a field path where one page is narrower, -> URL), manufacturer pages only.
 * Researched on 2026-12-04 from Apple's Vietnamese support spec pages (support.apple.com/vi-vn)
 * and the Apple Newsroom releases for dates; the English spec pages were read as well and
 * agree with them.
 *
 * Kept from the hand-written seeds: name, slug, model_key, variant, the single `images`
 * entry and the colour list (now Apple's Vietnamese finish names).
 *
 * Left out because no Apple page states them (JOY, #1858: only sourced values stay), and
 * listed in `retract_spec_fields` so the backfill removes the old hand-written value:
 * - Retail prices (`availability.prices_msrp`), battery capacity in mAh and charging wattage
 *   (Apple states watt-hours only), process node (3 nm), refresh rate of the MacBook Air and
 *   Watch displays, the MacBook Air and iPad display protection lines, NFC, Wi-Fi positioning,
 *   the MacBook Air anodization claim, biometrics on the Watch, FCC IDs and SAR values,
 *   headphone jack state of the iPad and the Watch.
 * - RAM of the Apple Watch (Apple publishes none) and the Watch screen diagonal.
 * - The 122 degree ultra-wide front camera and the LiDAR "second camera" of the iPad Pro, the
 *   Mac and iPad "reverse charging", and the MacBook Air video recording line.
 *
 * Corrected against the pages: the iPad Pro 11 resolution is 2420 x 1668 (the hand seed had
 * it reversed), its front camera is f/2.0 without the 122 degree claim, the MacBook Air runs
 * "macOS" (the page names no version), the Watch Series 10 weighs 30 g in 42mm aluminium
 * and its Wi-Fi is "Wi-Fi 4 (802.11n)".
 *
 * A model_key can cover more than one configuration. The tablet key covers Wi-Fi and
 * Wi-Fi + Cellular iPad Pro, so its `cellular` group is empty and `has_5g` is null, as for
 * every wave 1 tablet. The Watch key covers GPS and GPS + Cellular, so its `cellular` group
 * is empty too. Each seed states Apple's configuration for its storage (8GB RAM and the
 * 9-core CPU on the 256GB iPad Pro; 16GB, 8-core GPU on the 256GB MacBook Air).
 */

// MacBook Air (13-inch, M3, 2024).
const MBA_SPECS = 'https://support.apple.com/vi-vn/118551';
const MBA_NEWS =
  'https://www.apple.com/newsroom/2024/03/apple-unveils-the-new-13-and-15-inch-macbook-air-with-the-powerful-m3-chip/';
// Apple Newsroom, 2024-10-30: MacBook Air with M2 and M3 comes standard with 16GB.
const MBA_16GB_NEWS =
  'https://www.apple.com/newsroom/2024/10/new-macbook-pro-features-m4-family-of-chips-and-apple-intelligence/';
// Apple Watch Series 10.
const WATCH_SPECS = 'https://support.apple.com/vi-vn/121202';
const WATCH_NEWS = 'https://www.apple.com/newsroom/2024/09/introducing-apple-watch-series-10/';
// iPad Pro 11-inch (M4).
const IPAD_SPECS = 'https://support.apple.com/vi-vn/119892';
const IPAD_NEWS =
  'https://www.apple.com/newsroom/2024/05/apple-unveils-stunning-new-ipad-pro-with-m4-chip-and-apple-pencil-pro/';

const MACBOOK_AIR_M3_13: FlagshipDeviceSeed = {
  categorySlug: 'laptops',
  brand: 'Apple',
  model: 'MacBook Air M3 13 inch',
  variant_name: '256GB',
  model_key: 'apple:macbook-air-m3-13:256gb',
  name: 'Apple MacBook Air M3 13 inch 256GB',
  slug: 'apple-macbook-air-m3-13-inch-256gb',
  description:
    'Laptop Apple MacBook Air 13.6 inch chip M3 (CPU 8 nhân, GPU 8 nhân), 16GB bộ nhớ thống nhất, SSD 256GB, màn hình Liquid Retina 500 nits, Wi-Fi 6E, Bluetooth 5.3, pin 52.6 Wh dùng đến 18 giờ xem video.',
  ram_gb: 16,
  storage_gb: 256,
  screen_size_inch: 13.6,
  battery_mah: null,
  has_5g: false,
  colors: ['Bạc', 'Ánh Sao', 'Xám Không Gian', 'Đêm Xanh Thẳm'],
  images: [
    'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/mba13-midnight-select-202402?wid=800&hei=800&fmt=jpeg',
  ],
  specifications: {
    category_slug: 'laptops',
    availability: {
      announced: '2024, March 4',
      status: 'Available from 2024, March 8 (pre-orders from 2024, March 4)',
    },
    design: {
      dimensions: '304.1 x 215.0 x 11.3 mm',
      weight_g: 1240,
      materials: '100% recycled aluminium enclosure',
      biometrics: 'Touch ID',
      keys: 'Backlit Magic Keyboard (78 ANSI or 79 ISO keys, 12 full-height function keys) with Touch ID; Force Touch trackpad',
      colors: ['Bạc', 'Ánh Sao', 'Xám Không Gian', 'Đêm Xanh Thẳm'],
    },
    display: {
      size_inch: 13.6,
      type: 'Liquid Retina, LED-backlit display with IPS technology, 500 nits',
      resolution: '2560 x 1664 pixels (224 ppi)',
      ppi: 224,
      features:
        'Support for 1 billion colors, wide color (P3), True Tone; built-in display at native resolution with one external display up to 6K at 60Hz, and a second external display up to 5K at 60Hz with the lid closed',
    },
    hardware: {
      chipset: 'Apple M3',
      cpu: '8-core CPU (4 performance + 4 efficiency cores); 16-core Neural Engine',
      gpu: '8-core GPU (configurable to 10-core) with hardware-accelerated ray tracing; 100GB/s memory bandwidth',
      ram_gb: 16,
      storage_gb: 256,
      os: 'macOS',
    },
    battery: {
      type: 'Built-in 52.6 Wh lithium-polymer battery; up to 18 hours Apple TV app movie playback, up to 15 hours wireless web',
      charging:
        'MagSafe 3 charging port; 30W USB-C Power Adapter (8-core GPU models) and USB-C to MagSafe 3 cable (2 m) in the box; fast-charge capable with the 70W USB-C Power Adapter',
    },
    camera: {
      front_camera: '1080p FaceTime HD camera with advanced image signal processor',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 6E (802.11ax)',
      usb: 'Two Thunderbolt / USB 4 ports (charging, DisplayPort, up to 40Gb/s); MagSafe 3 charging port',
      sensors: 'Touch ID, ambient light sensor',
    },
    cellular: {},
    multimedia: {
      loudspeaker: 'Four-speaker sound system',
      headphone_jack_35mm: true,
      audio_features:
        'Spatial Audio with Dolby Atmos on built-in speakers; three-mic array with directional beamforming; 3.5 mm headphone jack with high-impedance support',
    },
    regulatory: {
      certifications: 'ENERGY STAR certified',
    },
  },
  key_specs: {
    screen: '13.6" Liquid Retina (2560 x 1664, 500 nits)',
    chip: 'Apple M3 (8-core CPU / 8-core GPU)',
    camera: '1080p FaceTime HD',
    battery: '52.6 Wh (lên đến 18 giờ xem video)',
    storage: '256GB',
    ram: '16GB',
  },
  sources: {
    availability: MBA_NEWS,
    'availability.announced': MBA_NEWS,
    'availability.status': MBA_NEWS,
    design: MBA_SPECS,
    display: MBA_SPECS,
    hardware: MBA_SPECS,
    'hardware.ram_gb': MBA_16GB_NEWS,
    battery: MBA_SPECS,
    camera: MBA_SPECS,
    connectivity: MBA_SPECS,
    cellular: MBA_SPECS,
    multimedia: MBA_SPECS,
    regulatory: MBA_SPECS,
  },
  aliases: [
    'Apple MacBook Air M3 13 inch 8CPU 8GPU 16GB/256GB',
    'MacBook Air M3 13 inch 256GB',
    'Laptop Apple MacBook Air M3 13 inch 256GB',
  ],
  retract_spec_fields: [
    'availability.prices_msrp',
    'design.build',
    'design.resistance',
    'display.refresh_rate_hz',
    'display.protection',
    'hardware.storage_expansion',
    'battery.capacity_mah',
    'battery.fast_charging_w',
    'battery.reverse_charging',
    'camera.rear_setup',
    'camera.main_camera',
    'camera.second_camera',
    'camera.video_recording',
    'connectivity.location',
    'connectivity.nfc',
    'connectivity.other',
    'cellular.has_5g',
    'cellular.technology',
    'cellular.sim_type',
    'cellular.volte',
    'cellular.vowifi',
    'regulatory.fcc_approval',
  ],
};

const WATCH_SERIES_10_42: FlagshipDeviceSeed = {
  categorySlug: 'smartwatches',
  brand: 'Apple',
  model: 'Watch Series 10 42mm GPS',
  variant_name: '64GB',
  model_key: 'apple:watch-series-10-42mm:64gb',
  name: 'Apple Watch Series 10 42mm GPS 64GB',
  slug: 'apple-watch-series-10-42mm-gps-64gb',
  description:
    'Đồng hồ thông minh Apple Watch Series 10 42mm viền nhôm: màn hình Always-On Retina LTPO3 OLED góc rộng 374 x 446 pixel, sáng tối đa 2000 nit, chip S10 SiP với Neural Engine 4 nhân, bộ nhớ 64GB, pin dùng cả ngày (đến 18 giờ), sạc nhanh 80% trong khoảng 30 phút, kháng nước 50 m.',
  ram_gb: null,
  storage_gb: 64,
  screen_size_inch: null,
  battery_mah: null,
  has_5g: false,
  colors: ['Đen Bóng', 'Vàng Hồng', 'Bạc'],
  images: [
    'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/s10-case-unselect-gallery-1-202409?wid=800&hei=800&fmt=jpeg',
  ],
  specifications: {
    category_slug: 'smartwatches',
    availability: {
      announced: '2024, September 9',
      status: 'Available from 2024, September 20 (pre-orders from 2024, September 9)',
    },
    design: {
      dimensions: '42 x 36 x 9.7 mm',
      weight_g: 30,
      materials: 'Aluminium case with Ion-X front glass',
      build:
        'Weight: aluminium 30 g (GPS) or 29.3 g (GPS + Cellular); titanium 34.4 g. Fits 130-200 mm wrists',
      resistance: 'Water resistant 50 m (ISO 22810:2010), IP6X dust resistant',
      keys: 'Digital Crown with haptic feedback, side button, band release button',
      colors: ['Đen Bóng', 'Vàng Hồng', 'Bạc'],
    },
    display: {
      type: 'Always-On Retina, wide-angle LTPO3 OLED, up to 2000 nits peak, 1 nit minimum',
      resolution: '374 x 446 pixels (326 ppi)',
      ppi: 326,
      protection: 'Ion-X front glass (aluminium case)',
      features: 'Up to 40% brighter when viewed at an angle; display area 970 mm²',
    },
    hardware: {
      chipset: 'Apple S10 SiP (64-bit dual-core processor), 4-core Neural Engine',
      storage_gb: 64,
      os: 'watchOS; needs an iPhone Xs or later (including iPhone SE 2nd generation or later) with iOS 18 or later',
    },
    battery: {
      type: 'Built-in rechargeable lithium-ion battery; up to 18 hours normal use, up to 36 hours in Low Power Mode',
      charging:
        'Fast charge: up to 80% in about 30 minutes, 15 minutes for up to 8 hours of normal use; Apple Watch Magnetic Fast Charger to USB-C Cable (1 m) in the box',
    },
    // No camera group: a watch has none and the smartwatch template drops it (DOS/Rate#1796).
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 4 (802.11n)',
      location: 'L1 GPS, GLONASS, Galileo, QZSS, BeiDou',
      sensors:
        'Electrical heart sensor, third-generation optical heart sensor, blood oxygen sensor, temperature sensor, compass, always-on altimeter, high-g accelerometer, high dynamic range gyroscope, ambient light sensor, depth gauge, water temperature sensor',
      other:
        'Second-generation Ultra Wideband chip (availability varies by region); Apple Pay; GymKit',
    },
    // The key covers GPS and GPS + Cellular watches, so no cellular value is true for both.
    cellular: {},
    multimedia: {
      loudspeaker: 'Speaker with media playback',
      audio_features: 'Microphone with Voice Isolation',
    },
    regulatory: {},
  },
  key_specs: {
    screen: 'Always-On LTPO3 wide-angle OLED, 374 x 446 px, up to 2000 nits',
    chip: 'Apple S10 SiP, 4-core Neural Engine',
    battery: 'Up to 18 giờ (36 giờ Low Power Mode), sạc 80% trong khoảng 30 phút',
    storage: '64GB',
  },
  sources: {
    availability: WATCH_NEWS,
    'availability.announced': WATCH_NEWS,
    'availability.status': WATCH_NEWS,
    design: WATCH_SPECS,
    display: WATCH_SPECS,
    hardware: WATCH_SPECS,
    battery: WATCH_SPECS,
    connectivity: WATCH_SPECS,
    cellular: WATCH_SPECS,
    multimedia: WATCH_SPECS,
    regulatory: WATCH_SPECS,
  },
  aliases: [
    'Apple Watch Series 10 - GPS, 42mm - Viền Nhôm Dây Cao Su S/M',
    'Apple Watch Series 10 GPS 42mm viền nhôm dây thể thao',
  ],
  // Health sensors as cameras, and Wi-Fi, Bluetooth and GPS as network values on a GPS model
  // (DOS/Rate#1796), plus every field of the hand-written seed that no Apple page states.
  retract_spec_fields: [
    'availability.prices_msrp',
    'design.biometrics',
    'display.size_inch',
    'display.refresh_rate_hz',
    'hardware.cpu',
    'hardware.gpu',
    'hardware.ram_gb',
    'hardware.storage_expansion',
    'battery.capacity_mah',
    'battery.fast_charging_w',
    'battery.reverse_charging',
    'camera.rear_setup',
    'camera.main_camera',
    'camera.second_camera',
    'camera.front_camera',
    'camera.video_recording',
    'connectivity.usb',
    'connectivity.nfc',
    'cellular.has_5g',
    'cellular.technology',
    'cellular.sim_type',
    'cellular.volte',
    'cellular.vowifi',
    'multimedia.headphone_jack_35mm',
    'regulatory.certifications',
    'regulatory.fcc_approval',
    'regulatory.sar_head',
    'regulatory.sar_body',
    'key_specs.camera',
    'key_specs.ram',
  ],
};

const IPAD_PRO_M4_11: FlagshipDeviceSeed = {
  categorySlug: 'tablets',
  brand: 'Apple',
  model: 'iPad Pro M4 11 inch',
  variant_name: '256GB',
  model_key: 'apple:ipad-pro-m4-11:256gb',
  name: 'Apple iPad Pro M4 11 inch 256GB',
  slug: 'apple-ipad-pro-m4-11-inch-256gb',
  description:
    'Máy tính bảng Apple iPad Pro M4 11 inch 256GB: màn hình Ultra Retina XDR Tandem OLED 2420 x 1668 ProMotion 10-120Hz, mỏng 5.3 mm, chip Apple M4 (CPU 9 nhân, GPU 10 nhân) với 8GB RAM, Face ID, Wi-Fi 6E, Bluetooth 5.3, hỗ trợ Apple Pencil Pro.',
  ram_gb: 8,
  storage_gb: 256,
  screen_size_inch: 11,
  battery_mah: null,
  has_5g: null,
  colors: ['Bạc', 'Đen Không Gian'],
  images: [
    'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/ipad-pro-finish-select-202405-11inch-spaceblack-wifi?wid=800&hei=800&fmt=jpeg',
  ],
  specifications: {
    category_slug: 'tablets',
    availability: {
      announced: '2024, May 7',
      status: 'Available from 2024, May 15 (pre-orders from 2024, May 7)',
    },
    design: {
      dimensions: '249.7 x 177.5 x 5.3 mm',
      weight_g: 444,
      materials: '100% recycled aluminium enclosure',
      build: 'Weight: 444 g (Wi-Fi) or 446 g (Wi-Fi + Cellular)',
      biometrics: 'Face ID',
      keys: 'Top button, volume buttons, Smart Connector, magnetic connector for Apple Pencil, USB connector',
      colors: ['Bạc', 'Đen Không Gian'],
    },
    display: {
      size_inch: 11,
      type: 'Ultra Retina XDR, Tandem OLED; SDR 1000 nits max, XDR 1000 nits full screen and 1600 nits peak (HDR content only)',
      resolution: '2420 x 1668 pixels (264 ppi)',
      refresh_rate_hz: 120,
      ppi: 264,
      features:
        'ProMotion adaptive refresh rate from 10Hz to 120Hz, wide color (P3), True Tone, 2,000,000:1 contrast ratio, fully laminated, antireflective coating, fingerprint-resistant oleophobic coating, nano-texture glass option on 1TB and 2TB models; supports Apple Pencil Pro, Apple Pencil (USB-C) and Apple Pencil hover',
    },
    hardware: {
      chipset: 'Apple M4',
      cpu: '9-core CPU (3 performance + 6 efficiency cores) on 256GB and 512GB models; 16-core Neural Engine',
      gpu: '10-core GPU with hardware-accelerated ray tracing; 120GB/s memory bandwidth',
      ram_gb: 8,
      storage_gb: 256,
      os: 'iPadOS',
    },
    battery: {
      type: 'Built-in 31.29 Wh rechargeable lithium-polymer battery',
      charging:
        'USB-C; 20W USB-C power adapter in the box; up to 10 hours of web surfing on Wi-Fi or video playback (up to 9 hours of web surfing on cellular)',
    },
    camera: {
      rear_setup: 'Single camera',
      main_camera:
        '12 MP Wide, f/1.8, five-element lens, autofocus with Focus Pixels, sapphire crystal lens cover',
      flash: 'Adaptive True Tone flash',
      video_recording:
        '4K video recording at 24, 25, 30 or 60 fps; 1080p HD at 25, 30 or 60 fps; 720p HD at 30 fps; ProRes 1080p at 30 fps (256GB storage); slo-mo 1080p at 120 or 240 fps',
      front_camera:
        '12 MP Center Stage (landscape), f/2.0, TrueDepth, 1080p HD video at 25, 30 or 60 fps, Retina Flash',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 6E (802.11ax), simultaneous dual band',
      usb: 'Thunderbolt / USB 4 (up to 40Gb/s), USB 3 (up to 10Gb/s), DisplayPort',
      sensors:
        'Face ID, LiDAR Scanner, three-axis gyro, accelerometer, barometer, ambient light sensors',
      location: 'Digital compass, Wi-Fi, iBeacon microlocation',
      other: 'Supports Apple Pencil Pro and Apple Pencil (USB-C)',
    },
    // Empty on purpose: the key covers Wi-Fi and Wi-Fi + Cellular models, so no cellular value
    // is true for both (as for every wave 1 tablet).
    cellular: {},
    multimedia: {
      loudspeaker: 'Four-speaker audio',
      audio_features:
        'Studio-quality four-mic array; Spatial Audio and Dolby Atmos playback; Voice Isolation and Wide Spectrum microphone modes',
    },
    regulatory: {
      certifications: 'ENERGY STAR certified',
    },
  },
  key_specs: {
    screen: '11" Ultra Retina XDR Tandem OLED, 2420 x 1668, 264 ppi, 1600 nits (HDR)',
    chip: 'Apple M4, 9-core CPU, 10-core GPU',
    camera: '12MP Wide sau; 12MP Center Stage trước',
    battery: '31.29 Wh, lên đến 10 giờ xem video hoặc lướt web Wi-Fi',
    storage: '256GB',
    ram: '8GB',
  },
  sources: {
    availability: IPAD_NEWS,
    'availability.announced': IPAD_NEWS,
    'availability.status': IPAD_NEWS,
    design: IPAD_SPECS,
    display: IPAD_SPECS,
    hardware: IPAD_SPECS,
    battery: IPAD_SPECS,
    camera: IPAD_SPECS,
    connectivity: IPAD_SPECS,
    cellular: IPAD_SPECS,
    multimedia: IPAD_SPECS,
    regulatory: IPAD_SPECS,
  },
  aliases: [
    'Apple iPad Pro M4 11 inch Wi-Fi 256GB',
    'iPad Pro M4 11 inch 256GB',
    'Máy tính bảng iPad Pro M4 11 inch 256GB',
  ],
  retract_spec_fields: [
    'availability.prices_msrp',
    'design.resistance',
    'display.protection',
    'hardware.storage_expansion',
    'battery.capacity_mah',
    'battery.fast_charging_w',
    'battery.reverse_charging',
    'camera.second_camera',
    'connectivity.nfc',
    'cellular.has_5g',
    'cellular.technology',
    'cellular.sim_type',
    'cellular.volte',
    'cellular.vowifi',
    'multimedia.headphone_jack_35mm',
    'regulatory.fcc_approval',
    'regulatory.sar_body',
  ],
};

export const SOURCED_SEEDS_WAVE6_APPLE: FlagshipDeviceSeed[] = [
  MACBOOK_AIR_M3_13,
  WATCH_SERIES_10_42,
  IPAD_PRO_M4_11,
];
