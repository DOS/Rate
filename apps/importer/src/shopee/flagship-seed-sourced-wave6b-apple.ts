import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * DOS/Rate#2608, wave 6b (part 2): sourced seeds that replace two hand-written Apple seeds
 * (MacBook Air M4 13 inch 256GB, iPhone 16 Pro 256GB). Spec-only, like every seed: no
 * listing, price, merchant or review. Every spec group is cited in `sources` (a whole group,
 * or a field path where one page is narrower, -> URL), manufacturer pages only. Researched on
 * 2026-12-04 from Apple's Vietnamese support spec pages (support.apple.com/vi-vn) cross-read
 * against the English ones (support.apple.com/en-us), which agree on every number, and the
 * Apple Newsroom releases for dates. The current apple.com spec pages now describe the
 * MacBook Air M5 and the iPhone 17 / 18 line, so the support pages are the M4 and 16 Pro
 * sources.
 *
 * Kept from the hand-written seeds: name, slug, model_key, variant, the single `images`
 * entry and the colour list (the MacBook Air colours are now Apple's Vietnamese finish names).
 *
 * Left out because no Apple page states them (JOY, #1858: only sourced values stay), and
 * listed in `retract_spec_fields` so the backfill removes the old hand-written value:
 * - Retail prices (`availability.prices_msrp`), battery capacity in mAh, charging wattage as
 *   one number and "reverse charging" (Apple states watt-hours / hours / percent only), RAM of
 *   the iPhone (Apple publishes none), process node (3 nm), refresh rate of the MacBook Air
 *   display, CPU clock speeds, storage expansion state, the MacBook Air hall sensor, the
 *   iPhone "Apple Log", spatial video, LiDAR "PDAF + TOF" and "tri-band" Wi-Fi claims,
 *   loudspeaker layout and headphone jack state of the iPhone, VoLTE, FCC ID and SAR values.
 *
 * Corrected against the pages: the MacBook Air M4 battery is 53.8 Wh (the hand seed had
 * 52.6 Wh, the M3 figure), its macOS names no version (the hand seed said Sequoia), and the
 * external display line is Apple's own wording; the iPhone 16 Pro uses a 6-core GPU, Wi-Fi 7
 * 2x2 MIMO, Qi2 up to 15 W and MagSafe up to 25 W, video playback up to 27 hours, front
 * camera f/1.9, 5x telephoto 120 mm f/2.8 with a 20 degree field of view, and its 2x telephoto
 * is cropped from the Fusion sensor; Apple Vietnam sells it from 2024-09-27, one week after
 * the first wave.
 *
 * A model_key can cover more than one configuration. Apple's MacBook Air M4 page does not
 * say which GPU comes with which SSD (8-core or 10-core GPU), so the GPU is stated as
 * Apple's two options and the box adapter is not stated. The iPhone key covers the Vietnamese
 * model A3293 (nano-SIM and eSIM, dual eSIM supported) and its cellular values are those of
 * the Vietnamese page, which lists sub-6 GHz 5G only.
 */

// MacBook Air (13-inch, M4, 2025).
const MBA_SPECS = 'https://support.apple.com/vi-vn/122209';
const MBA_SPECS_EN = 'https://support.apple.com/en-us/122209';
const MBA_NEWS =
  'https://www.apple.com/newsroom/2025/03/apple-introduces-the-new-macbook-air-with-the-m4-chip-and-a-sky-blue-color/';
// iPhone 16 Pro.
const IPHONE_SPECS = 'https://support.apple.com/vi-vn/121031';
const IPHONE_SPECS_EN = 'https://support.apple.com/en-us/121031';
// Apple's "identify your iPhone" page: model numbers per region and the SIM tray.
const IPHONE_IDENTIFY = 'https://support.apple.com/en-us/108044';
const IPHONE_NEWS =
  'https://www.apple.com/newsroom/2024/09/apple-debuts-iphone-16-pro-and-iphone-16-pro-max/';

const MACBOOK_AIR_M4_13: FlagshipDeviceSeed = {
  categorySlug: 'laptops',
  brand: 'Apple',
  model: 'MacBook Air M4 13 inch',
  variant_name: '16GB/256GB',
  model_key: 'apple:macbook-air-m4-13:256gb',
  name: 'Apple MacBook Air M4 13 inch 256GB',
  slug: 'apple-macbook-air-m4-13-inch-256gb',
  description:
    'Laptop Apple MacBook Air 13.6 inch chip M4 (CPU 10 nhân, GPU 8 hoặc 10 nhân), 16GB bộ nhớ thống nhất, SSD 256GB, màn hình Liquid Retina 500 nits, camera 12MP Center Stage có Desk View, Wi-Fi 6E, Bluetooth 5.3, pin 53.8 Wh dùng đến 18 giờ xem video.',
  ram_gb: 16,
  storage_gb: 256,
  screen_size_inch: 13.6,
  battery_mah: null,
  has_5g: false,
  colors: ['Xanh Da Trời', 'Bạc', 'Ánh Sao', 'Đêm Xanh Thẳm'],
  images: ['/img/devices/apple-macbook-air-m4-13-inch-256gb.jpg'],
  specifications: {
    category_slug: 'laptops',
    availability: {
      announced: '2025, March 5',
      status: 'Available from 2025, March 12 (pre-orders from 2025, March 5)',
    },
    design: {
      dimensions: '304.1 x 215.0 x 11.3 mm',
      weight_g: 1240,
      materials: '100% recycled aluminium in the enclosure and trackpad gel plate',
      biometrics: 'Touch ID',
      keys: 'Backlit Magic Keyboard (78 ANSI or 79 ISO keys, 12 full-height function keys, 4 arrow keys in an inverted-T arrangement) with Touch ID; Force Touch trackpad',
      colors: ['Xanh Da Trời', 'Bạc', 'Ánh Sao', 'Đêm Xanh Thẳm'],
    },
    display: {
      size_inch: 13.6,
      type: 'Liquid Retina, LED-backlit display with IPS technology, 500 nits',
      resolution: '2560 x 1664 pixels (224 ppi)',
      ppi: 224,
      features:
        'Support for 1 billion colors, wide color (P3), True Tone; built-in display at full native resolution with up to two external displays up to 6K at 60Hz',
    },
    hardware: {
      chipset: 'Apple M4',
      cpu: '10-core CPU (4 performance + 6 efficiency cores); 16-core Neural Engine',
      gpu: '8-core or 10-core GPU with hardware-accelerated ray tracing; 120GB/s memory bandwidth',
      ram_gb: 16,
      storage_gb: 256,
      os: 'macOS',
    },
    battery: {
      type: 'Built-in 53.8 Wh lithium-polymer battery; up to 18 hours video streaming, up to 15 hours wireless web',
      charging:
        'MagSafe 3 charging port; USB-C to MagSafe 3 cable (2 m) in the box; fast-charge capable with the 70W USB-C Power Adapter',
    },
    camera: {
      front_camera:
        '12MP Center Stage camera with Desk View; 1080p HD video recording; advanced image signal processor with computational video',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 6E (802.11ax)',
      usb: 'Two Thunderbolt 4 (USB-C) ports (charging, DisplayPort, Thunderbolt 4 and USB 4 up to 40Gb/s); MagSafe 3 charging port',
      sensors: 'Touch ID, ambient light sensor',
    },
    cellular: {},
    multimedia: {
      loudspeaker: 'Four-speaker sound system',
      headphone_jack_35mm: true,
      audio_features:
        'Spatial Audio with Dolby Atmos on built-in speakers; three-mic array with directional beamforming; Voice Isolation and Wide Spectrum microphone modes; 3.5 mm headphone jack',
    },
    regulatory: {
      certifications: 'ENERGY STAR certified',
    },
  },
  key_specs: {
    screen: '13.6" Liquid Retina (2560 x 1664, 500 nits)',
    chip: 'Apple M4 (10-core CPU, 8 or 10-core GPU)',
    camera: '12MP Center Stage camera with Desk View',
    battery: '53.8 Wh (lên đến 18 giờ xem video)',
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
    battery: MBA_SPECS,
    camera: MBA_SPECS_EN,
    connectivity: MBA_SPECS,
    cellular: MBA_SPECS,
    multimedia: MBA_SPECS_EN,
    regulatory: MBA_SPECS,
  },
  aliases: [
    'Apple MacBook Air M4 13 inch 10CPU 8GPU 16GB/256GB',
    'MacBook Air M4 13 inch 256GB',
    'Laptop Apple MacBook Air M4 13 inch 256GB',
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

const IPHONE_16_PRO: FlagshipDeviceSeed = {
  categorySlug: 'smartphones',
  brand: 'Apple',
  model: 'iPhone 16 Pro',
  variant_name: '256GB',
  model_key: 'apple:iphone-16-pro:256gb',
  name: 'Apple iPhone 16 Pro 256GB',
  slug: 'apple-iphone-16-pro-256gb',
  description:
    'Apple iPhone 16 Pro 256GB: màn hình Super Retina XDR OLED 6.3 inch ProMotion 120Hz, thiết kế titan, chip A18 Pro (CPU 6 nhân, GPU 6 nhân), camera Fusion 48MP, Ultra Wide 48MP và Telephoto 5x 12MP, Face ID, 5G, Wi-Fi 7, pin xem video đến 27 giờ.',
  ram_gb: null,
  storage_gb: 256,
  screen_size_inch: 6.3,
  battery_mah: null,
  has_5g: true,
  colors: ['Titan Sa Mạc', 'Titan Tự Nhiên', 'Titan Trắng', 'Titan Đen'],
  images: [
    'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/iphone-16-pro-finish-select-202409-6-3inch-naturaltitanium?wid=800&hei=800&fmt=jpeg',
  ],
  specifications: {
    category_slug: 'smartphones',
    availability: {
      announced: '2024, September 9',
      status:
        'Available from 2024, September 20 (pre-orders from 2024, September 13); in Vietnam from 2024, September 27',
    },
    design: {
      dimensions: '149.6 x 71.5 x 8.25 mm',
      weight_g: 199,
      materials:
        'Titanium design, latest-generation Ceramic Shield front, textured matte glass back, sapphire crystal camera lens cover',
      resistance: 'IP68 (maximum depth of 6 m up to 30 minutes, IEC 60529)',
      biometrics: 'Face ID (TrueDepth camera)',
      keys: 'Action button, Camera Control, side button, volume buttons',
      colors: ['Titan Sa Mạc', 'Titan Tự Nhiên', 'Titan Trắng', 'Titan Đen'],
    },
    display: {
      size_inch: 6.3,
      type: 'Super Retina XDR all-screen OLED, ProMotion adaptive refresh rate up to 120Hz, Always-On, HDR, 1000 nits (typical), 1600 nits (HDR peak), 2000 nits (outdoor peak), 1 nit minimum',
      resolution: '2622 x 1206 pixels (460 ppi)',
      refresh_rate_hz: 120,
      ppi: 460,
      protection:
        'Latest-generation Ceramic Shield front; fingerprint-resistant oleophobic coating',
      features:
        'Dynamic Island, True Tone, wide color (P3), Haptic Touch, 2,000,000:1 contrast ratio',
    },
    hardware: {
      chipset: 'Apple A18 Pro',
      cpu: '6-core CPU (2 performance + 4 efficiency cores)',
      gpu: '6-core GPU; 16-core Neural Engine',
      storage_gb: 256,
      os: 'iOS',
    },
    battery: {
      type: 'Built-in rechargeable lithium-ion battery; video playback up to 27 hours, streamed video up to 22 hours, audio playback up to 85 hours',
      charging:
        'USB-C fast charge to 50% in about 30 minutes with a 20W or higher adapter; MagSafe wireless up to 25W with a 30W or higher adapter; Qi2 wireless up to 15W; Qi wireless up to 7.5W',
    },
    camera: {
      rear_setup: 'Triple Camera (Ultra Wide, Fusion, Telephoto)',
      main_camera:
        '48 MP Fusion, 24mm, f/1.78, second-generation sensor-shift OIS, 100% Focus Pixels; 12 MP 2x Telephoto (48mm, f/1.78) from the same sensor',
      second_camera:
        '12 MP 5x Telephoto, 120mm, f/2.8, 20 degree field of view, tetraprism design, 3D sensor-shift OIS and autofocus; 5x optical zoom in, 2x out (10x optical range), digital zoom up to 25x',
      third_camera: '48 MP Ultra Wide, 13mm, f/2.2, 120 degree field of view, Hybrid Focus Pixels',
      front_camera: '12 MP TrueDepth, f/1.9, autofocus with Focus Pixels, Retina Flash',
      flash: 'Adaptive True Tone flash',
      video_recording:
        '4K Dolby Vision at 24, 25, 30, 60, 100 or 120 fps; 1080p Dolby Vision at 25, 30, 60 or 120 fps; 720p Dolby Vision at 30 fps; Cinematic mode up to 4K 30 fps; ProRes up to 4K 120 fps with external recording; slo-mo 1080p up to 240 fps; Log video',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Wi-Fi 7 (802.11be) with 2x2 MIMO',
      usb: 'USB-C: charging, DisplayPort, USB 3 (up to 10Gb/s)',
      nfc: true,
      location:
        'Dual-frequency GPS (GPS, GLONASS, Galileo, QZSS, BeiDou, NavIC); digital compass; Wi-Fi and cellular positioning; iBeacon microlocation',
      sensors:
        'Face ID, LiDAR Scanner, barometer, high dynamic range gyro, high-g accelerometer, proximity sensor, dual ambient light sensors',
      other:
        'Thread; second-generation Ultra Wideband chip (availability varies by region); NFC with reader mode, Express Cards with power reserve; Emergency SOS; Crash Detection',
    },
    cellular: {
      has_5g: true,
      bands_5g:
        'FDD n1, n2, n3, n5, n7, n8, n12, n14, n20, n25, n26, n28, n29, n30, n66, n70, n71, n75, n76; TDD n38, n40, n41, n48, n53, n77, n78, n79 (sub-6 GHz)',
      bands_4g:
        'FDD-LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 66; TDD-LTE 34, 38, 39, 40, 41, 42, 48, 53',
      technology: 'GSM/EDGE / UMTS/HSPA+/DC-HSDPA / LTE / 5G',
      data_speed: '5G (sub-6 GHz) with 4x4 MIMO, Gigabit LTE with 4x4 MIMO',
      sim_type: 'Dual SIM (nano-SIM and eSIM); dual eSIM supported (A3293)',
      vowifi: true,
    },
    multimedia: {
      audio_features:
        'Four studio-quality microphones; Spatial Audio and stereo recording; wind noise reduction; AAC, APAC, MP3, Apple Lossless, FLAC, Dolby Digital, Dolby Digital Plus and Dolby Atmos playback',
    },
    regulatory: {
      certifications:
        'Model numbers A3083 (United States, Puerto Rico), A3292 (Bahrain, Canada, Iraq, Guam, Japan, Jordan, Kuwait, Mexico, Oman, Qatar, Saudi Arabia, United Arab Emirates, U.S. Virgin Islands), A3294 (China mainland, Hong Kong, Macao), A3293 (other countries and regions, which covers Vietnam)',
    },
  },
  key_specs: {
    screen: '6.3" Super Retina XDR OLED, 2622 x 1206, ProMotion 120Hz',
    chip: 'Apple A18 Pro, CPU 6 nhân, GPU 6 nhân',
    camera: '48MP Fusion + 48MP Ultra Wide + 12MP Telephoto 5x',
    battery: 'Xem video đến 27 giờ, sạc 50% trong khoảng 30 phút (bộ sạc 20W trở lên), MagSafe 25W',
    storage: '256GB',
  },
  sources: {
    availability: IPHONE_NEWS,
    'availability.announced': IPHONE_NEWS,
    'availability.status': IPHONE_NEWS,
    design: IPHONE_SPECS,
    display: IPHONE_SPECS,
    hardware: IPHONE_SPECS,
    battery: IPHONE_SPECS,
    camera: IPHONE_SPECS,
    'camera.flash': IPHONE_SPECS_EN,
    'camera.rear_setup': IPHONE_IDENTIFY,
    connectivity: IPHONE_SPECS,
    cellular: IPHONE_SPECS,
    multimedia: IPHONE_SPECS,
    'multimedia.audio_features': IPHONE_SPECS_EN,
    regulatory: IPHONE_IDENTIFY,
  },
  aliases: [
    'Apple iPhone 16 Pro 256GB Chính hãng VN/A',
    'Điện thoại iPhone 16 Pro 256GB',
    'iPhone 16 Pro 256GB',
  ],
  retract_spec_fields: [
    'availability.prices_msrp',
    'design.build',
    'hardware.storage_expansion',
    'hardware.ram_gb',
    'battery.capacity_mah',
    'battery.fast_charging_w',
    'battery.reverse_charging',
    'cellular.volte',
    'multimedia.loudspeaker',
    'multimedia.headphone_jack_35mm',
    'regulatory.fcc_approval',
    'regulatory.sar_head',
    'regulatory.sar_body',
    'key_specs.ram',
  ],
};

export const SOURCED_SEEDS_WAVE6B_APPLE: FlagshipDeviceSeed[] = [MACBOOK_AIR_M4_13, IPHONE_16_PRO];
