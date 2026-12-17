import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * Wave 8 sourced seeds (Refs DOS/Rate-Services#1782):
 * - Part A: 3 Vietnam pilot exact-variant SKUs lifting the pilot catalog from 22/25 to 25/25:
 *   1. Xiaomi Redmi Pad 2 WiFi 6GB 128GB (`xiaomi:redmi-pad-2-wifi-6gb:128gb`)
 *   2. Samsung Galaxy Tab S10 FE 5G 128GB (`samsung:galaxy-tab-s10-fe-5g:128gb`)
 *   3. Apple Watch Series 11 42mm GPS 64GB (`apple:watch-series-11-42mm:64gb`)
 * - Part B: 4 active MacBook Pro M5 Pro / M5 Max PROLED XDR configurations:
 *   4. Apple MacBook Pro M5 Pro 14 inch PROLED XDR 24GB 1TB
 *      (`apple:macbook-pro-m5-pro-14-proled:1024gb`)
 *   5. Apple MacBook Pro M5 Pro 14 inch PROLED XDR 18CPU 20GPU 48GB 1TB
 *      (`apple:macbook-pro-m5-pro-14-proled-18cpu-20gpu-48gb:1024gb`)
 *   6. Apple MacBook Pro M5 Max 14 inch PROLED XDR 36GB 2TB
 *      (`apple:macbook-pro-m5-max-14-proled:2048gb`)
 *   7. Apple MacBook Pro M5 Max 16 inch PROLED XDR 36GB 2TB
 *      (`apple:macbook-pro-m5-max-16-proled:2048gb`)
 *
 * Spec-only: no listing, price, merchant or review. Every populated spec group is cited in
 * `sources` with an official manufacturer `https://` URL verified on 2026-12-17. Values not
 * stated on the official pages (Apple Watch RAM / mAh / screen diagonal, laptop mAh, retail MSRP)
 * are omitted rather than guessed.
 */

const MI_VN_PAD2 = 'https://www.mi.com/vn/product/redmi-pad-2/specs/';
const MI_VN_PAD2_OVERVIEW = 'https://www.mi.com/vn/product/redmi-pad-2/';

const VN_S10FE_5G =
  'https://www.samsung.com/vn/tablets/galaxy-tab-s/galaxy-tab-s10-fe-gray-128gb-sm-x526bzaaxxv/';
const NEWS_S10FE =
  'https://news.samsung.com/global/galaxy-tab-s10-fe-series-brings-intelligent-experiences-to-the-forefront-with-premium-versatile-design';

const WATCH_S11_EN = 'https://support.apple.com/en-us/125093';
const WATCH_S11_VI = 'https://support.apple.com/vi-vn/125093';
const WATCH_S11_NEWS =
  'https://www.apple.com/newsroom/2025/09/apple-debuts-apple-watch-series-11-featuring-groundbreaking-health-insights/';

const MBP_PROLED_SPECS = 'https://www.apple.com/macbook-pro/proled-xdr-display/specs/';
const MBP_PROLED_NEWS =
  'https://www.apple.com/newsroom/2026/10/apple-unveils-groundbreaking-macbook-pro-with-proled-xdr-display/';
const MBP_PROLED_IMAGE =
  'https://www.apple.com/v/macbook-pro/proled-xdr-display/b/images/meta/mbp_proled_xdr__f7755bx607yq_og.png';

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

/**
 * Apple publishes no RAM and no battery capacity in mAh; the Watch Series 11 42mm base key covers
 * both GPS and GPS + Cellular listings, so cellular fields stay retracted.
 */
const WATCH_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  ...UNSOURCED_REGULATORY,
  'hardware.ram_gb',
  'battery.capacity_mah',
  'key_specs.camera',
  'key_specs.ram',
];

interface ProledSeedInput {
  readonly size: 14 | 16;
  readonly chipKey: 'm5-pro' | 'm5-max';
  readonly chipLabel: 'M5 Pro' | 'M5 Max';
  readonly keySuffix: string;
  readonly modelSuffix: string;
  readonly cpu: string;
  readonly cpuShort: string;
  readonly gpuCores: number;
  readonly ramGb: number;
  readonly storageGb: 1024 | 2048;
  readonly bandwidth: string;
  readonly adapterW: 70 | 96 | 140;
  readonly weightG: number;
  readonly videoHours: number;
  readonly webHours: number;
  readonly aliases: readonly string[];
}

function macbookProProled(input: ProledSeedInput): FlagshipDeviceSeed {
  const big = input.size === 16;
  const storage = input.storageGb === 2048 ? '2TB' : '1TB';
  const screenInch = big ? 16.3 : 14.2;
  const batteryWh = big ? '100' : '72.6';
  const fastChargeW = big ? '140W' : '96W';
  const adapterLabel =
    input.adapterW === 140 ? '140W USB-C Power Adapter' : `${input.adapterW}W Power Adapter`;
  const chipLine = `${input.chipLabel} (${input.cpuShort} / ${input.gpuCores}-core GPU)`;
  const modelKey = `apple:macbook-pro-${input.chipKey}-${input.size}-proled${input.keySuffix}:${input.storageGb}gb`;
  const slug = `apple-macbook-pro-${input.chipKey}-${input.size}-proled${input.keySuffix}-${storage.toLowerCase()}`;
  const model = `MacBook Pro ${input.chipLabel} ${input.size} inch PROLED${input.modelSuffix}`;
  const name = `Apple MacBook Pro ${input.chipLabel} ${input.size} inch PROLED XDR${input.modelSuffix ? input.modelSuffix : ` ${input.ramGb}GB`} ${storage}`;

  return {
    categorySlug: 'laptops',
    brand: 'Apple',
    model,
    variant_name: storage,
    model_key: modelKey,
    name,
    slug,
    description: `Apple MacBook Pro ${screenInch} inch PROLED XDR tandem OLED cảm ứng (ProMotion 10-120Hz, Dynamic Island, đỉnh 2000 nits), chip Apple ${input.chipLabel} (${input.cpuShort}, ${input.gpuCores}-core GPU), ${input.ramGb}GB unified memory, ${storage} SSD, Wi-Fi 7, Bluetooth 6, pin ${batteryWh} Wh đến ${input.videoHours} giờ xem video.`,
    ram_gb: input.ramGb,
    storage_gb: input.storageGb,
    screen_size_inch: screenInch,
    battery_mah: null,
    has_5g: false,
    colors: ['Space Black', 'Silver'],
    images: [MBP_PROLED_IMAGE],
    key_specs: {
      screen: big
        ? '16.3" PROLED XDR tandem OLED (3472 x 2266, 254 ppi, 2000 nits)'
        : '14.2" PROLED XDR tandem OLED (3024 x 1986, 254 ppi, 2000 nits)',
      chip: `Apple ${chipLine}`,
      ram: `${input.ramGb}GB`,
      storage,
      battery: `${batteryWh} Wh (lên đến ${input.videoHours} giờ xem video, ${input.webHours} giờ lướt web)`,
    },
    specifications: {
      availability: {
        announced: '2026, October 28',
        status: 'Available from 2026, November 6 (pre-orders from 2026, October 28)',
      },
      design: {
        dimensions: big ? '355.5 x 244.2 x 16.0 mm' : '310.8 x 216.3 x 15.0 mm',
        weight_g: input.weightG,
        materials: '100% recycled aluminum enclosure',
        biometrics: 'Touch ID',
        keys: 'Backlit Magic Keyboard (78 ANSI or 79 ISO keys, 12 full-height function keys) with Touch ID; Force Touch trackpad',
        colors: ['Space Black', 'Silver'],
      },
      display: {
        size_inch: screenInch,
        type: 'PROLED XDR tandem OLED; 10,000,000:1 contrast ratio; XDR brightness up to 1000 nits sustained full-screen, 2000 nits peak (HDR); SDR brightness up to 1000 nits sustained full-screen, 2000 nits peak (outdoor); 1 nit minimum',
        resolution: big
          ? '3472 x 2266 native resolution at 254 pixels per inch'
          : '3024 x 1986 native resolution at 254 pixels per inch',
        refresh_rate_hz: 120,
        ppi: 254,
        features:
          'ProMotion adaptive refresh rates from 10Hz to 120Hz, 1 billion colors, P3 + Adobe RGB wide color gamuts, True Tone, Multi-Touch gesture support, Dynamic Island, antireflective and oleophobic coatings, nano-texture glass option',
      },
      hardware: {
        chipset: `Apple ${input.chipLabel}`,
        cpu: input.cpu,
        gpu: `${input.gpuCores}-core GPU with Neural Accelerators and hardware-accelerated ray tracing; ${input.bandwidth} memory bandwidth`,
        ram_gb: input.ramGb,
        storage_gb: input.storageGb,
        os: 'macOS',
      },
      battery: {
        type: big
          ? 'Built-in 100 Wh lithium-polymer battery (actual rating 99.6 Wh)'
          : 'Built-in 72.6 Wh lithium-polymer battery',
        charging: `${adapterLabel} and USB-C to MagSafe 3 Cable (2 m) in box; fast-charge capable with ${fastChargeW} or higher USB PD power source; up to ${input.videoHours} hours video streaming, up to ${input.webHours} hours wireless web`,
      },
      camera: {
        front_camera: '12MP Center Stage camera with support for Desk View',
        video_recording: '1080p HD video recording',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be)',
        usb: 'Three Thunderbolt 5 (USB-C) ports (up to 120Gb/s, USB 4, DisplayPort, Genlock), HDMI port, MagSafe 3 port, SDXC card slot',
        sensors: 'Touch ID, ambient light sensor',
        other: 'Apple N1 wireless networking chip; Thread networking technology',
      },
      cellular: {
        has_5g: false,
      },
      multimedia: {
        loudspeaker: 'High-fidelity six-speaker sound system with force-cancelling woofers',
        headphone_jack_35mm: true,
        audio_features:
          'Spatial Audio with Dolby Atmos on built-in speakers; studio-quality three-mic array with Voice Isolation and Wide Spectrum; 3.5 mm headphone jack with high-impedance support; HDMI multichannel audio output',
      },
      regulatory: {
        certifications: 'ENERGY STAR certified',
      },
    },
    sources: {
      availability: MBP_PROLED_NEWS,
      design: MBP_PROLED_SPECS,
      display: MBP_PROLED_SPECS,
      hardware: MBP_PROLED_SPECS,
      battery: MBP_PROLED_SPECS,
      camera: MBP_PROLED_SPECS,
      connectivity: MBP_PROLED_SPECS,
      cellular: MBP_PROLED_SPECS,
      multimedia: MBP_PROLED_SPECS,
      regulatory: MBP_PROLED_SPECS,
    },
    aliases: input.aliases,
  };
}

export const SOURCED_SEEDS_WAVE8_PILOT_PROLED: FlagshipDeviceSeed[] = [
  // ---------------------------------------------------------------------------
  // 1. Xiaomi Redmi Pad 2 WiFi 6GB 128GB
  // ---------------------------------------------------------------------------
  {
    categorySlug: 'tablets',
    brand: 'Xiaomi',
    model: 'Redmi Pad 2 WiFi 6GB',
    variant_name: '128GB',
    model_key: 'xiaomi:redmi-pad-2-wifi-6gb:128gb',
    name: 'Xiaomi Redmi Pad 2 WiFi 6GB 128GB',
    slug: 'xiaomi-redmi-pad-2-wifi-6gb-128gb',
    description:
      'Xiaomi Redmi Pad 2 Wi-Fi 6GB/128GB: màn hình 11 inch 2.5K (2560 x 1600, 274 ppi) tần số quét 90Hz sáng 600 nit ngoài trời, chip MediaTek Helio G100-Ultra (6 nm), thân kim loại nguyên khối 510 g, pin 9000 mAh sạc nhanh 18W, 4 loa Dolby Atmos, Xiaomi HyperOS 2.',
    ram_gb: 6,
    storage_gb: 128,
    screen_size_inch: 11,
    battery_mah: 9000,
    has_5g: false,
    colors: ['Xám Khoáng Thạch', 'Xanh Bạc Hà', 'Tím Oải Hương'],
    images: ['https://i02.appmifile.com/221_item_vn/03/07/2025/d248d3673ce76fb6d02ff6d947b695d9.png'],
    key_specs: {
      screen: '11" 2.5K 2560 x 1600, 90Hz, 600 nits',
      chip: 'MediaTek Helio G100-Ultra (6 nm)',
      ram: '6GB',
      storage: '128GB',
      camera: '8MP sau; 5MP trước',
      battery: '9000 mAh (typ), sạc nhanh 18W',
    },
    specifications: {
      availability: {
        status: 'Listed on Xiaomi Vietnam (4GB+128GB, 6GB+128GB, 8GB+256GB)',
      },
      design: {
        dimensions: '254.58 x 166.04 x 7.36 mm',
        weight_g: 510,
        materials: 'Unibody metal back cover',
        colors: ['Xám Khoáng Thạch', 'Xanh Bạc Hà', 'Tím Oải Hương'],
      },
      display: {
        size_inch: 11,
        type: '2.5K, 16:10, up to 90Hz, 500 nits (typ), 600 nits (outdoor), 1.07 billion colors',
        resolution: '2560 x 1600 pixels (274 ppi)',
        refresh_rate_hz: 90,
        ppi: 274,
        features:
          'Touch sampling rate up to 360Hz (240Hz with pen); reading mode; wet touch technology; 10X super resolution',
      },
      hardware: {
        chipset: 'MediaTek Helio G100-Ultra (6 nm)',
        cpu: 'Octa-core (2x Cortex-A76 @ 2.2GHz + 6x Cortex-A55 @ 2.0GHz)',
        gpu: 'Mali-G57 MC2',
        ram_gb: 6,
        storage_gb: 128,
        storage_expansion: 'microSD up to 2TB',
        os: 'Xiaomi HyperOS 2',
      },
      battery: {
        capacity_mah: 9000,
        type: '9000 mAh (typ)',
        charging: '18W fast charging (15W adapter in box), USB Type-C, PD2.0 / QC2.0',
        fast_charging_w: 18,
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '8 MP, 1/4", 1.12µm, f/2.0',
        video_recording: '1080p@30fps, 720p@30fps',
        front_camera: '5 MP, 1/5", 1.12µm, f/2.2; video 1080p@30fps, 720p@30fps',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 5',
        usb: 'USB Type-C, USB 2.0',
        sensors: 'Accelerometer, virtual ambient light sensor, Hall sensor',
        other: 'IPv6',
      },
      cellular: {
        has_5g: false,
      },
      regulatory: {
        certifications:
          'TÜV Rheinland: Low Blue Light (Software Solution), Flicker Free, Circadian Friendly (display, per mi.com/vn)',
      },
      multimedia: {
        loudspeaker: 'Quad speakers (Dolby Atmos)',
        audio_features: 'Dolby Atmos, SBC, AAC, LDAC',
      },
    },
    sources: {
      availability: MI_VN_PAD2,
      design: MI_VN_PAD2,
      'design.materials': MI_VN_PAD2_OVERVIEW,
      display: MI_VN_PAD2,
      hardware: MI_VN_PAD2,
      battery: MI_VN_PAD2,
      camera: MI_VN_PAD2,
      connectivity: MI_VN_PAD2,
      cellular: MI_VN_PAD2,
      regulatory: MI_VN_PAD2,
      multimedia: MI_VN_PAD2_OVERVIEW,
      'multimedia.audio_features': MI_VN_PAD2,
    },
    aliases: [
      'Máy tính bảng Xiaomi Redmi Pad 2 Wi-Fi 6GB/128GB',
      'Xiaomi Redmi Pad 2 WiFi 6GB/128GB',
      'Redmi Pad 2 WiFi 6/128GB',
      'Máy tính bảng Redmi Pad 2 6GB 128GB',
    ],
  },

  // ---------------------------------------------------------------------------
  // 2. Samsung Galaxy Tab S10 FE 5G 128GB (SM-X526BZAAXXV)
  // ---------------------------------------------------------------------------
  {
    categorySlug: 'tablets',
    brand: 'Samsung',
    model: 'Galaxy Tab S10 FE 5G',
    variant_name: '128GB',
    model_key: 'samsung:galaxy-tab-s10-fe-5g:128gb',
    name: 'Samsung Galaxy Tab S10 FE 5G 128GB',
    slug: 'samsung-galaxy-tab-s10-fe-5g-128gb',
    description:
      'Samsung Galaxy Tab S10 FE 5G 8GB/128GB (SM-X526B): kết nối 5G Sub6 Dual SIM (SIM + eSIM), màn hình 10.9 inch 2304 x 1440 tần số quét 90Hz, chip Exynos 1580, camera sau 13MP, camera trước 12MP, pin 8000 mAh sạc 45W, kháng nước bụi IP68, kèm bút S Pen.',
    ram_gb: 8,
    storage_gb: 128,
    screen_size_inch: 10.9,
    battery_mah: 8000,
    has_5g: true,
    colors: ['Xám', 'Bạc', 'Xanh Dương'],
    images: [
      'https://images.samsung.com/is/image/samsung/p6pim/vn/sm-x526bzaaxxv/gallery/vn-galaxy-tab-s10-fe-sm-x526-543468-sm-x526bzaaxxv-thumb-545766440',
    ],
    key_specs: {
      screen: '10.9" LCD WUXGA+ 2304 x 1440, 90Hz, 600 nits (800 nits HBM)',
      chip: 'Exynos 1580',
      ram: '8GB',
      storage: '128GB',
      camera: '13MP sau; 12MP trước',
      battery: '8000 mAh, sạc 45W',
    },
    specifications: {
      availability: {
        announced: '2025, April 2',
        status: 'Available from 2025, April 3 in select markets',
      },
      design: {
        dimensions: '254.3 x 165.8 x 6.0 mm',
        weight_g: 500,
        resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
        biometrics: 'Fingerprint (power key)',
        colors: ['Xám', 'Bạc', 'Xanh Dương'],
      },
      display: {
        size_inch: 10.9,
        type: 'LCD (TFT), 16M colors, up to 90Hz, 600 nits (800 nits in high brightness mode)',
        resolution: '2304 x 1440 pixels (WUXGA+)',
        refresh_rate_hz: 90,
        features: 'Vision Booster; S Pen supported, S Pen in box',
      },
      hardware: {
        chipset: 'Exynos 1580',
        cpu: 'Octa-core (2.9GHz, 2.6GHz, 1.9GHz)',
        ram_gb: 8,
        storage_gb: 128,
        storage_expansion: 'microSD up to 2TB',
        os: 'Android 15',
      },
      battery: {
        capacity_mah: 8000,
        type: '8000 mAh (typical), non-removable; video playback up to 20 h',
        charging: '45W wired (45W adapter sold separately)',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '13 MP, autofocus',
        video_recording: 'UHD 4K (3840 x 2160) @30fps',
        front_camera: '12 MP ultra-wide',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: '802.11a/b/g/n/ac/ax 2.4GHz+5GHz, HE80, MIMO, 1024-QAM',
        usb: 'USB 2.0',
        sensors: 'Accelerometer, fingerprint, gyro, geomagnetic, Hall, light',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: false,
      },
      cellular: {
        has_5g: true,
        technology: '2G GSM / 3G UMTS / 4G LTE / 5G Sub6',
        sim_type: 'Dual SIM (SIM 1 + eSIM + microSD)',
        bands_2g: 'GSM850, GSM900, DCS1800, PCS1900',
        bands_3g: 'B1(2100), B2(1900), B4(AWS), B5(850), B8(900)',
        bands_4g:
          'FDD-LTE B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B20, B25, B26, B28, B32, B66; TDD-LTE B38, B40, B41',
        bands_5g:
          'FDD Sub6 n1, n3, n5, n7, n8, n20, n26, n28, n66, n71; TDD Sub6 n38, n40, n41, n77, n78',
      },
      regulatory: {
        certifications: 'Samsung Vietnam page SKU SM-X526BZAAXXV (5G)',
      },
      multimedia: {
        loudspeaker: 'Dual speakers',
      },
    },
    sources: {
      availability: NEWS_S10FE,
      design: VN_S10FE_5G,
      'design.dimensions': NEWS_S10FE,
      'design.biometrics': NEWS_S10FE,
      display: VN_S10FE_5G,
      hardware: VN_S10FE_5G,
      'hardware.ram_gb': NEWS_S10FE,
      'hardware.os': NEWS_S10FE,
      battery: VN_S10FE_5G,
      'battery.charging': NEWS_S10FE,
      'battery.fast_charging_w': NEWS_S10FE,
      camera: VN_S10FE_5G,
      connectivity: VN_S10FE_5G,
      cellular: VN_S10FE_5G,
      'cellular.bands_5g': VN_S10FE_5G,
      regulatory: VN_S10FE_5G,
      multimedia: NEWS_S10FE,
    },
    aliases: [
      'Samsung Galaxy Tab S10 FE 5G 8GB/128GB',
      'Máy tính bảng Samsung Galaxy Tab S10 FE 5G 8GB/128GB',
      'Samsung Galaxy Tab S10 FE (SM-X526B) 8GB/128GB',
      'Máy tính bảng Samsung Galaxy Tab S10 FE 5G 128GB',
    ],
  },

  // ---------------------------------------------------------------------------
  // 3. Apple Watch Series 11 42mm GPS 64GB
  // ---------------------------------------------------------------------------
  {
    categorySlug: 'smartwatches',
    brand: 'Apple',
    model: 'Watch Series 11 42mm',
    variant_name: '64GB',
    model_key: 'apple:watch-series-11-42mm:64gb',
    name: 'Apple Watch Series 11 42mm GPS 64GB',
    slug: 'apple-watch-series-11-42mm-64gb',
    description:
      'Apple Watch Series 11 42mm GPS vỏ nhôm: màn hình Always-On Retina OLED LTPO3 374 x 446 pixel sáng đến 2000 nits với mặt kính Ion-X chống trầy gấp 2 lần, chip Apple S10 và bộ nhớ 64GB, cảm biến nhịp tim quang học thế hệ 3, SpO2 và nhiệt độ cổ tay, pin đến 24 giờ, sạc nhanh 80% trong 30 phút, kháng nước 50 m và bụi IP6X.',
    ram_gb: null,
    storage_gb: 64,
    screen_size_inch: null,
    battery_mah: null,
    // The base key accepts GPS and "GPS + Cellular" listings (5G RedCap on Cellular), so has_5g
    // is left null while cellular stays empty.
    has_5g: null,
    colors: ['Rose Gold', 'Silver', 'Space Gray', 'Jet Black'],
    images: ['https://cdsassets.apple.com/live/7WUAS350/images/tech-specs/apple-watch-series-11-hero.png'],
    key_specs: {
      screen: 'Always-On Retina LTPO3 OLED, 374 x 446 px, 2000 nits',
      chip: 'Apple S10, 4-core Neural Engine',
      battery: 'Up to 24 h (38 h Low Power Mode), 80% in about 30 min',
      storage: '64GB',
    },
    specifications: {
      category_slug: 'smartwatches',
      availability: {
        announced: '2025, September 9',
        status: 'Available from 2025, September 19 (pre-orders from 2025, September 9)',
      },
      design: {
        dimensions: '42 x 36 x 9.7 mm',
        weight_g: 30.3,
        materials: '100% recycled aluminum case with Ion-X front glass (2x scratch resistance)',
        build:
          'Weight: aluminum 30.3 g (GPS) or 29.7 g (GPS + Cellular); titanium 34.6 g. Fits 130-200 mm wrists',
        resistance: 'Water resistant 50 m (ISO 22810:2010, swimproof), IP6X dust resistant',
        keys: 'Digital Crown with haptic feedback, side button, band release button',
        colors: ['Rose Gold', 'Silver', 'Space Gray', 'Jet Black'],
      },
      display: {
        type: 'Always-On Retina display with wide-angle OLEDs and LTPO3',
        resolution: '374 x 446 pixels (326 ppi)',
        ppi: 326,
        protection: 'Ion-X front glass with ceramic coating (2x scratch resistance)',
        features: 'Up to 2000 nits peak brightness, 1 nit minimum brightness; 970 sq mm display area',
      },
      hardware: {
        chipset: 'Apple S10 chip with 64-bit dual-core processor, 4-core Neural Engine, W3 Apple wireless chip',
        storage_gb: 64,
        os: 'watchOS; requires iPhone 11 or later (including iPhone SE 2nd generation or later) with iOS 26 or later',
      },
      battery: {
        type: 'Built-in rechargeable lithium-ion; up to 24 h normal use, up to 38 h in Low Power Mode',
        charging:
          'Fast-charge capable: up to 80% in about 30 min, 15 min for up to 8 h normal use, 5 min for up to 8 h sleep tracking; Apple Watch Magnetic Fast Charger to USB-C Cable (1 m) in box',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 4 (802.11n), 2.4GHz and 5GHz',
        location: 'L1 GPS, GLONASS, Galileo, QZSS, BeiDou',
        sensors:
          'Electrical heart sensor, third-generation optical heart sensor, blood oxygen sensor, temperature sensor, compass, always-on altimeter, high-g accelerometer, high dynamic range gyroscope, ambient light sensor, depth gauge to 6 m, water temperature sensor',
        other: 'Second-generation Ultra Wideband chip; Apple Pay; GymKit',
      },
      cellular: {},
      multimedia: {
        loudspeaker: 'Built-in speaker with media playback',
        audio_features: 'Microphone with Voice Isolation',
      },
      regulatory: {
        certifications:
          'Water resistant 50 m (ISO 22810:2010), IP6X dust resistant; meets California Energy Commission energy efficiency standards for small battery charger systems',
      },
    },
    sources: {
      availability: WATCH_S11_NEWS,
      'availability.announced': WATCH_S11_NEWS,
      'availability.status': WATCH_S11_NEWS,
      design: WATCH_S11_EN,
      'design.dimensions': WATCH_S11_VI,
      display: WATCH_S11_EN,
      hardware: WATCH_S11_EN,
      battery: WATCH_S11_EN,
      connectivity: WATCH_S11_EN,
      cellular: WATCH_S11_EN,
      multimedia: WATCH_S11_EN,
      regulatory: WATCH_S11_EN,
    },
    aliases: [
      'Apple Watch Series 11 GPS 42mm viền nhôm dây cao su',
      'Apple Watch Series 11 42mm GPS',
      'Đồng hồ thông minh Apple Watch Series 11 42mm GPS',
      'Apple Watch Series 11 GPS 42mm Chính Hãng VN/A',
    ],
    retract_spec_fields: WATCH_RETRACTIONS,
  },

  // ---------------------------------------------------------------------------
  // 4. MacBook Pro 14 M5 Pro PROLED XDR 24GB/1TB
  // ---------------------------------------------------------------------------
  macbookProProled({
    size: 14,
    chipKey: 'm5-pro',
    chipLabel: 'M5 Pro',
    keySuffix: '',
    modelSuffix: '',
    cpu: '15-core CPU (5 super cores + 10 performance cores); 16-core Neural Engine',
    cpuShort: '15-core CPU',
    gpuCores: 16,
    ramGb: 24,
    storageGb: 1024,
    bandwidth: '307GB/s',
    adapterW: 70,
    weightG: 1380,
    videoHours: 22,
    webHours: 14,
    aliases: [
      'Macbook Pro 14 inch PROLED M5 Pro 24GB/1TB',
      'MacBook Pro 14 PROLED XDR M5 Pro 15CPU/16GPU/24GB/1TB/70W',
      'Apple MacBook Pro 14 inch M5 Pro PROLED XDR 24GB/1TB Chính Hãng',
      'Laptop Apple MacBook Pro M5 Pro 14 inch PROLED 1TB',
    ],
  }),

  // ---------------------------------------------------------------------------
  // 5. MacBook Pro 14 M5 Pro PROLED XDR 18CPU/20GPU 48GB/1TB
  // ---------------------------------------------------------------------------
  macbookProProled({
    size: 14,
    chipKey: 'm5-pro',
    chipLabel: 'M5 Pro',
    keySuffix: '-18cpu-20gpu-48gb',
    modelSuffix: ' 18CPU 20GPU 48GB',
    cpu: '18-core CPU (6 super cores + 12 performance cores); 16-core Neural Engine',
    cpuShort: '18-core CPU',
    gpuCores: 20,
    ramGb: 48,
    storageGb: 1024,
    bandwidth: '307GB/s',
    adapterW: 96,
    weightG: 1380,
    videoHours: 22,
    webHours: 14,
    aliases: [
      'MacBook Pro 14 PROLED XDR M5 Pro 18CPU/20GPU/48GB/1TB',
      'Apple MacBook Pro 14 inch PROLED M5 Pro 18CPU 20GPU 48GB/1TB',
      'Laptop Apple MacBook Pro M5 Pro 14 inch PROLED 18CPU 20GPU 48GB 1TB',
      'Macbook Pro 14 inch M5 Pro PROLED XDR 18CPU 20GPU 48GB 1TB Chính Hãng',
    ],
  }),

  // ---------------------------------------------------------------------------
  // 6. MacBook Pro 14 M5 Max PROLED XDR 36GB/2TB
  // ---------------------------------------------------------------------------
  macbookProProled({
    size: 14,
    chipKey: 'm5-max',
    chipLabel: 'M5 Max',
    keySuffix: '',
    modelSuffix: '',
    cpu: '18-core CPU (6 super cores + 12 performance cores); 16-core Neural Engine',
    cpuShort: '18-core CPU',
    gpuCores: 32,
    ramGb: 36,
    storageGb: 2048,
    bandwidth: '460GB/s',
    adapterW: 96,
    weightG: 1400,
    videoHours: 20,
    webHours: 13,
    aliases: [
      'MacBook Pro M5 Max PROLED XDR 14 inch 36GB/2TB Chính Hãng',
      'Apple MacBook Pro 14 inch PROLED M5 Max 18CPU 32GPU 36GB/2TB',
      'Laptop Apple MacBook Pro M5 Max 14 inch PROLED XDR 2TB',
      'Macbook Pro 14 PROLED M5 Max 36GB 2TB',
    ],
  }),

  // ---------------------------------------------------------------------------
  // 7. MacBook Pro 16 M5 Max PROLED XDR 36GB/2TB
  // ---------------------------------------------------------------------------
  macbookProProled({
    size: 16,
    chipKey: 'm5-max',
    chipLabel: 'M5 Max',
    keySuffix: '',
    modelSuffix: '',
    cpu: '18-core CPU (6 super cores + 12 performance cores); 16-core Neural Engine',
    cpuShort: '18-core CPU',
    gpuCores: 32,
    ramGb: 36,
    storageGb: 2048,
    bandwidth: '460GB/s',
    adapterW: 140,
    weightG: 1840,
    videoHours: 22,
    webHours: 16,
    aliases: [
      'MacBook Pro M5 Max PROLED XDR 16 inch 36GB/2TB Chính Hãng',
      'Apple MacBook Pro 16 inch PROLED M5 Max 18CPU 32GPU 36GB/2TB',
      'Laptop Apple MacBook Pro M5 Max 16 inch PROLED XDR 2TB',
      'Macbook Pro 16 PROLED M5 Max 36GB 2TB',
    ],
  }),
];
