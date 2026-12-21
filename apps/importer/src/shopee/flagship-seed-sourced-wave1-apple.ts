import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

// Apple Vietnam spec pages (apple.com/vn, support.apple.com/vi-vn) fetched on 2026-11-29.
const SPECS_17_PRO_MAX_VN = 'https://support.apple.com/vi-vn/125091';
const SPECS_17_PRO_VN = 'https://support.apple.com/vi-vn/125090';
const SPECS_17_VN = 'https://www.apple.com/vn/iphone-17/specs/';
const SPECS_AIR_VN = 'https://www.apple.com/vn/iphone-air/specs/';
const SPECS_DUO_VN = 'https://www.apple.com/vn/iphone-duo/specs/';
// Apple newsroom (announcement and availability dates).
const NEWSROOM_17_PRO =
  'https://www.apple.com/newsroom/2025/09/apple-unveils-iphone-17-pro-and-iphone-17-pro-max/';
const NEWSROOM_17 = 'https://www.apple.com/newsroom/2025/09/apple-debuts-iphone-17/';
const NEWSROOM_AIR =
  'https://www.apple.com/newsroom/2025/09/introducing-iphone-air-a-powerful-new-iphone-with-a-breakthrough-design/';
const NEWSROOM_DUO = 'https://www.apple.com/newsroom/2026/09/apple-unveils-iphone-duo/';
// Apple's "identify your iPhone" page: model numbers per region, SIM tray, rear cameras.
const IDENTIFY = 'https://support.apple.com/en-us/108044';
// Wikipedia: RAM and battery capacity (Apple does not publish either).
const WIKI_17_PRO = 'https://en.wikipedia.org/wiki/IPhone_17_Pro';
const WIKI_17 = 'https://en.wikipedia.org/wiki/IPhone_17';
const WIKI_AIR = 'https://en.wikipedia.org/wiki/IPhone_Air';
const WIKI_DUO = 'https://en.wikipedia.org/wiki/IPhone_Duo';

/**
 * Sourced seeds for five Apple phones of the iPhone 17 / Duo generation (DOS/Rate#1993,
 * wave 1): iPhone 17 Pro Max (256GB, 512GB), iPhone Duo (256GB, 512GB), iPhone 17 (256GB),
 * iPhone 17 Pro (256GB) and iPhone Air (256GB). Each phone's values come from that phone's
 * own Apple Vietnam spec page; nothing is copied across the family. Spec-only, like every
 * seed: no listing, price, merchant or review, and no `images` (Rate holds no licensed
 * picture of them).
 *
 * Market: the Vietnamese models, i.e. the "other countries and regions" model numbers on
 * Apple's identify page (iPhone 17 Pro Max A3526, 17 Pro A3523, 17 A3520, Air A3517, Duo
 * A3720). apple.com/vn states nano-SIM + eSIM (dual eSIM supported) for the 17, 17 Pro and
 * 17 Pro Max, and eSIM only for the iPhone Air and iPhone Duo. apple.com/vn/iphone-17-pro
 * now only shows the iPhone hub, so the 17 Pro and 17 Pro Max values come from Apple's
 * Vietnamese support spec pages (support.apple.com/vi-vn/125090 and 125091). Colour names
 * are the Vietnamese ones those pages write (the iPhone Duo spec page names its colours
 * "Trời Đêm" and "Trắng Ánh Sao", the hub page "Night Sky" and "Star White").
 *
 * RAM and battery capacity are not published by Apple: both come from the Wikipedia
 * infobox of each phone (RAM: 12 GB for the 17 Pro, 17 Pro Max, Air and Duo, 8 GB for the
 * 17; battery: 3692 mAh for the 17, 3149 mAh for the Air, 4883 mAh for the Duo, and for the
 * 17 Pro and Pro Max the physical-SIM figures 3988 mAh and 4823 mAh, which is the nano-SIM
 * + eSIM model sold in Vietnam; the eSIM-only 17 Pro / Pro Max have 4252 and 5088 mAh).
 * The infobox cites regulatory filings, not a second spec site, so these are single-source
 * figures. Left out because no fetched page states them: wired charging wattage as one
 * number, SAR, FCC ID, loudspeaker layout, CPU clock speeds, process node and price.
 * Weights are Apple Vietnam's (17 Pro 204 g, 17 Pro Max 231 g); Wikipedia lists 206 g and
 * 233 g. Researched on 2026-11-29.
 */
export function iphone17ProMax(storageGb: 256 | 512 | 1024 | 2048): FlagshipDeviceSeed {
  const storage = `${storageGb}GB`;
  const colors = ['Bạc', 'Cam Vũ Trụ', 'Xanh Đậm'];
  return {
    categorySlug: 'smartphones',
    brand: 'Apple',
    model: 'iPhone 17 Pro Max',
    variant_name: storage,
    model_key: `apple:iphone-17-pro-max:${storageGb}gb`,
    name: `Apple iPhone 17 Pro Max ${storage}`,
    slug: `apple-iphone-17-pro-max-${storageGb}gb`,
    description:
      'Apple iPhone 17 Pro Max: màn hình OLED 6,9 inch ProMotion 120Hz, chip Apple A19 Pro (CPU 6 nhân, GPU 6 nhân), ba camera sau 48MP (Fusion Main, Ultra Wide, Telephoto 4x), pin 4823 mAh, sạc không dây MagSafe/Qi2 25W.',
    ram_gb: 12,
    storage_gb: storageGb,
    screen_size_inch: 6.9,
    battery_mah: 4823,
    has_5g: true,
    colors,
    images: [],
    key_specs: {
      screen: '6.9" OLED Super Retina XDR, ProMotion 120Hz, 3000 nit (ngoài trời)',
      chip: 'Apple A19 Pro, CPU 6 nhân, GPU 6 nhân',
      ram: '12GB',
      storage,
      camera:
        '3 camera sau 48MP (Fusion Main + Ultra Wide + Telephoto 4x/8x); trước 18MP Center Stage',
      battery:
        '4823 mAh, xem video đến 37 giờ, sạc 50% trong 20 phút (bộ sạc 40W trở lên), MagSafe/Qi2 25W',
    },
    specifications: {
      availability: {
        announced: '2025, September 9',
        status: 'Released 2025, September 19 (pre-orders from 2025, September 12)',
      },
      design: {
        dimensions: '163.4 x 78.0 x 8.75 mm',
        weight_g: 231,
        materials: 'Aluminium unibody, Ceramic Shield 2 front, Ceramic Shield back',
        resistance: 'IP68 (maximum depth of 6 m up to 30 minutes, IEC 60529)',
        biometrics: 'Face ID',
        keys: 'Action button, Camera Control, side button, volume buttons',
        colors,
      },
      display: {
        size_inch: 6.9,
        type: 'Super Retina XDR OLED, ProMotion adaptive refresh rate up to 120Hz, Always-On, HDR, 1000 nits (typ), 1600 nits (HDR peak), 3000 nits (outdoor peak), 1 nit min',
        resolution: '2868 x 1320 pixels (460 ppi)',
        refresh_rate_hz: 120,
        ppi: 460,
        protection: 'Ceramic Shield 2 front, oleophobic and anti-reflective coatings',
        features: 'Dynamic Island, True Tone, wide colour (P3), Haptic Touch, 2,000,000:1 contrast',
      },
      hardware: {
        chipset: 'Apple A19 Pro',
        cpu: '6-core CPU (2 performance + 4 efficiency cores)',
        gpu: 'Apple 6-core GPU with Neural Accelerators, hardware-accelerated ray tracing; 16-core Neural Engine',
        os: 'iOS 26 at launch',
        ram_gb: 12,
        storage_gb: storageGb,
      },
      battery: {
        capacity_mah: 4823,
        type: 'Li-ion 4823 mAh (18.748 Wh), nano-SIM + eSIM model; the eSIM-only model has 5088 mAh',
        charging:
          'USB-C: up to 50% in 20 min with a 40W adapter or higher; MagSafe up to 25W (50% in 30 min with a 30W adapter or higher) and Qi2 up to 25W. Video playback up to 37 h (streamed up to 33 h)',
      },
      camera: {
        rear_setup:
          'Triple Camera (48MP Pro Fusion: Fusion Main, Fusion Ultra Wide, Fusion Telephoto)',
        main_camera:
          '48 MP Fusion Main, 24mm, f/1.78, second-generation sensor-shift OIS, 100% Focus Pixels; 12 MP 2x Telephoto (48mm, f/1.78) from the same sensor',
        second_camera:
          '48 MP Fusion Ultra Wide, 13mm, f/2.2, 120 degree field of view, Hybrid Focus Pixels',
        third_camera:
          '48 MP Fusion Telephoto, 100mm (4x), f/2.8, 3D sensor-shift OIS, autofocus, tetraprism; 12 MP 8x Telephoto (200mm, f/2.8) from the same sensor',
        flash: 'Adaptive True Tone flash',
        video_recording:
          '4K Dolby Vision 24/25/30/60/100/120fps, 1080p Dolby Vision 25/30/60/120fps, Cinematic mode 4K 30fps, Action mode 2.8K 60fps, slo-mo 1080p up to 240fps, ProRes and ProRes RAW, Apple Log 2, Genlock, Spatial Audio and stereo recording',
        front_camera:
          '18 MP Center Stage, f/1.9, autofocus with Focus Pixels, Retina Flash; 4K Dolby Vision up to 60fps',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be) with 2x2 MIMO (Apple N1 wireless chip)',
        usb: 'USB-C, USB 3 (up to 10Gb/s), DisplayPort',
        nfc: true,
        location:
          'Dual-frequency GPS (GPS, GLONASS, Galileo, QZSS, BeiDou, NavIC); digital compass; Wi-Fi and cellular positioning; iBeacon microlocation',
        sensors:
          'Face ID, LiDAR Scanner, barometer, high dynamic range gyro, high-g accelerometer, proximity sensor, two ambient light sensors, magnetometer',
        other:
          'Thread; 2nd-generation Apple Ultra Wideband chip; NFC with reader mode, Express Cards with power reserve; Emergency SOS; Crash Detection',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n30, n66, n70, n75; TDD n38, n40, n41, n48, n53, n77, n78, n79 (sub-6 GHz) - A3523 and A3526',
        bands_4g:
          'FDD-LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 66; TD-LTE 34, 38, 39, 40, 41, 42, 48, 53 - A3523 and A3526',
        technology: 'GSM/EDGE / UMTS/HSPA+/DC-HSDPA / LTE / 5G',
        data_speed: '5G (sub-6 GHz) with 4x4 MIMO, Gigabit LTE with 4x4 MIMO',
        sim_type: 'Dual SIM (nano-SIM and eSIM); dual eSIM supported (A3523 and A3526)',
      },
      multimedia: {
        audio_features:
          'Stereo speakers, four studio-quality microphones; Spatial Audio; AAC, APAC, MP3, Apple Lossless, FLAC, Dolby Digital, Dolby Digital Plus and Dolby Atmos playback; wind noise reduction, Audio Mix',
      },
      regulatory: {
        certifications:
          'Model numbers A3257 (United States, Puerto Rico), A3525 (Bahrain, Canada, Guam, Japan, Kuwait, Mexico, Oman, Qatar, Saudi Arabia, United Arab Emirates, U.S. Virgin Islands), A3527 (China mainland), A3526 (other countries and regions, which covers Vietnam)',
      },
    },
    sources: {
      availability: NEWSROOM_17_PRO,
      design: SPECS_17_PRO_MAX_VN,
      display: SPECS_17_PRO_MAX_VN,
      hardware: SPECS_17_PRO_MAX_VN,
      'hardware.os': WIKI_17_PRO,
      'hardware.ram_gb': WIKI_17_PRO,
      battery: SPECS_17_PRO_MAX_VN,
      'battery.capacity_mah': WIKI_17_PRO,
      'battery.type': WIKI_17_PRO,
      camera: SPECS_17_PRO_MAX_VN,
      connectivity: SPECS_17_PRO_MAX_VN,
      cellular: SPECS_17_PRO_MAX_VN,
      multimedia: SPECS_17_PRO_MAX_VN,
      regulatory: IDENTIFY,
    },
    aliases: [
      `Apple iPhone 17 Pro Max ${storage} Chính hãng VN/A`,
      `Điện thoại iPhone 17 Pro Max ${storage}`,
      `iPhone 17 Pro Max ${storage}`,
    ],
  };
}

export function iphoneDuo(storageGb: 256 | 512 | 1024 | 2048): FlagshipDeviceSeed {
  const storage = `${storageGb}GB`;
  const colors = ['Trời Đêm', 'Trắng Ánh Sao'];
  return {
    categorySlug: 'smartphones',
    brand: 'Apple',
    model: 'iPhone Duo',
    variant_name: storage,
    model_key: `apple:iphone-duo:${storageGb}gb`,
    name: `Apple iPhone Duo ${storage}`,
    slug: `apple-iphone-duo-${storageGb}gb`,
    description:
      'Apple iPhone Duo, iPhone gập đầu tiên: màn hình trong OLED gập 7,6 inch và màn hình ngoài 5,4 inch, chip Apple A20 Pro, hai camera sau 48MP, khung titan, chỉ dùng eSIM, pin 4883 mAh.',
    ram_gb: 12,
    storage_gb: storageGb,
    screen_size_inch: 7.6,
    battery_mah: 4883,
    has_5g: true,
    colors,
    images: [],
    key_specs: {
      screen: '7.6" OLED gập (trong) + 5.4" OLED (ngoài), ProMotion 120Hz, 3000 nit (ngoài trời)',
      chip: 'Apple A20 Pro, CPU 6 nhân, GPU 7 nhân',
      ram: '12GB',
      storage,
      camera:
        '2 camera sau 48MP (Fusion Main + Ultra Wide); trước 12MP (ngoài), camera dưới màn hình (trong)',
      battery:
        '4883 mAh, xem video đến 44 giờ (màn hình ngoài) / 31 giờ (màn hình trong), sạc 50% trong 20 phút (bộ sạc 60W trở lên), MagSafe/Qi2 25W',
    },
    specifications: {
      availability: {
        announced: '2026, September 9',
        status:
          'Released 2026, October 23 (pre-orders from 2026, October 16; Vietnam in the first wave of countries)',
      },
      design: {
        dimensions: 'Open: 164.6 x 117.8 x 5.2 mm; closed: 84.1 x 117.8 x 11.3 mm',
        weight_g: 254,
        materials: 'Foldable design in titanium, Ceramic Shield 2 front, Ceramic Shield back',
        resistance: 'IP68 (maximum depth of 6 m up to 30 minutes, IEC 60529)',
        biometrics: 'Touch ID (side button)',
        keys: 'Side button with Touch ID, volume buttons, Camera Control',
        colors,
      },
      display: {
        size_inch: 7.6,
        type: 'Inner: 7.6-inch Super Retina XDR foldable OLED, nano-texture, wide-angle OLED; outer: 5.4-inch Super Retina XDR OLED; both ProMotion up to 120Hz, Always-On, HDR, 1000 nits (typ), 1600 nits (HDR peak), 3000 nits (outdoor peak), 1 nit min',
        resolution: 'Inner 1878 x 2670 pixels (430 ppi); outer 1398 x 2034 pixels (460 ppi)',
        refresh_rate_hz: 120,
        ppi: 430,
        protection: 'Ceramic Shield 2 front, oleophobic and anti-reflective coatings',
        features:
          'Dynamic Island on both displays, True Tone, wide colour (P3), Haptic Touch, 2,000,000:1 contrast, Apple Pencil (USB-C) support',
      },
      hardware: {
        chipset: 'Apple A20 Pro',
        cpu: '6-core CPU (2 performance + 4 efficiency cores)',
        gpu: 'Apple 7-core GPU with Neural Accelerators, hardware-accelerated ray tracing; dual 16-core Neural Engine',
        os: 'iOS 27 in the box',
        ram_gb: 12,
        storage_gb: storageGb,
      },
      battery: {
        capacity_mah: 4883,
        type: 'Li-ion 4883 mAh (two cells)',
        charging:
          'USB-C: up to 50% in about 20 min with a 60W adapter or higher; MagSafe and Qi2 wireless up to 25W (50% in about 30 min with a 35W adapter or higher). Video playback up to 44 h (outer display) / 31 h (inner display); streamed up to 37 h / 26 h; typical use up to 24 h',
      },
      camera: {
        rear_setup:
          'Dual Camera (48MP Dual Fusion: Fusion Main with 2x Telephoto, Fusion Ultra Wide)',
        main_camera:
          '48 MP Fusion Main, 26mm, f/1.6, sensor-shift OIS, Hybrid Focus Pixels; 12 MP 2x Telephoto (52mm, f/1.6) from the same sensor',
        second_camera:
          '48 MP Fusion Ultra Wide, 13mm, f/2.2, 120 degree field of view, Hybrid Focus Pixels',
        flash: 'True Tone flash',
        video_recording:
          'Cinematic mode up to 4K Dolby Vision 60fps, Action mode 2.8K Dolby Vision 60fps, slo-mo 1080p up to 240fps and 4K Dolby Vision up to 120fps (Fusion Main), QuickTake 4K Dolby Vision 60fps, Spatial Audio and stereo recording',
        front_camera:
          'Outer: 12 MP Center Stage, f/2.2, Retina Flash; inner: under-display FaceTime camera, f/1.8, QuickTake 1080p 30/60fps',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be) with 2x2 MIMO (Apple N1 wireless chip)',
        usb: 'USB-C, USB 3 (up to 10Gb/s), DisplayPort',
        nfc: true,
        location:
          'Dual-frequency GPS (GPS, GLONASS, Galileo, QZSS, BeiDou, NavIC); digital compass; Wi-Fi and cellular positioning; iBeacon microlocation',
        sensors:
          'Touch ID, barometer, high dynamic range gyro, high-g accelerometer, proximity sensor, four ambient light sensors, magnetometer',
        other:
          'Thread; 2nd-generation Apple Ultra Wideband chip; NFC with reader mode, Express Cards with power reserve; Emergency SOS; Crash Detection',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n30, n66, n70, n75; TDD n38, n40, n41, n48, n53, n77, n78, n79 (sub-6 GHz) - A3720',
        bands_4g:
          'FDD-LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 66, 106; TD-LTE 34, 38, 39, 40, 41, 42, 48, 53 - A3720',
        technology: 'GSM/EDGE / UMTS/HSPA+ / LTE / 5G (Apple C2 modem)',
        data_speed: '5G (sub-6 GHz) with 4x4 MIMO, Gigabit LTE with 4x4 MIMO',
        sim_type:
          'Dual eSIM (two eSIMs active at once, eight or more stored); no physical SIM (A3720)',
      },
      multimedia: {
        audio_features:
          'Stereo speakers and microphones; Spatial Audio; AAC, APAC, MP3, Apple Lossless, FLAC, Dolby Digital, Dolby Digital Plus and Dolby Atmos playback; wind noise reduction, Audio Mix',
      },
      regulatory: {
        certifications:
          'Model numbers A3447 (United States, Puerto Rico), A3719 (Bahrain, Canada, Guam, Japan, Kuwait, Mexico, Oman, Qatar, Saudi Arabia, United Arab Emirates, U.S. Virgin Islands), A3721 (China mainland), A3720 (other countries and regions, which covers Vietnam)',
      },
    },
    sources: {
      availability: NEWSROOM_DUO,
      design: SPECS_DUO_VN,
      display: SPECS_DUO_VN,
      hardware: SPECS_DUO_VN,
      'hardware.ram_gb': WIKI_DUO,
      battery: SPECS_DUO_VN,
      'battery.capacity_mah': WIKI_DUO,
      'battery.type': SPECS_DUO_VN,
      camera: SPECS_DUO_VN,
      connectivity: SPECS_DUO_VN,
      cellular: SPECS_DUO_VN,
      multimedia: SPECS_DUO_VN,
      regulatory: IDENTIFY,
    },
    aliases: [
      `Apple iPhone Duo ${storage} Chính hãng VN/A`,
      `Điện thoại iPhone Duo ${storage}`,
      `iPhone Duo ${storage}`,
    ],
  };
}

export function iphone17(storageGb: 256 | 512): FlagshipDeviceSeed {
  const storage = `${storageGb}GB`;
  const colors = ['Đen', 'Trắng', 'Xanh Lam Khói', 'Xanh Lá Xô Thơm', 'Tím Oải Hương'];
  return {
    categorySlug: 'smartphones',
    brand: 'Apple',
    model: 'iPhone 17',
    variant_name: storage,
    model_key: `apple:iphone-17:${storageGb}gb`,
    name: `Apple iPhone 17 ${storage}`,
    slug: `apple-iphone-17-${storageGb}gb`,
    description:
      'Apple iPhone 17: màn hình OLED 6,3 inch ProMotion 120Hz, chip Apple A19 (CPU 6 nhân, GPU 5 nhân), hai camera sau 48MP (Fusion Main và Ultra Wide), camera trước 18MP Center Stage, pin 3692 mAh.',
    ram_gb: 8,
    storage_gb: storageGb,
    screen_size_inch: 6.3,
    battery_mah: 3692,
    has_5g: true,
    colors,
    images: [],
    key_specs: {
      screen: '6.3" OLED Super Retina XDR, ProMotion 120Hz, 3000 nit (ngoài trời)',
      chip: 'Apple A19, CPU 6 nhân, GPU 5 nhân',
      ram: '8GB',
      storage,
      camera: '2 camera sau 48MP (Fusion Main + Ultra Wide); trước 18MP Center Stage',
      battery:
        '3692 mAh, xem video đến 30 giờ, sạc 50% trong 20 phút (bộ sạc 40W trở lên), MagSafe/Qi2 25W',
    },
    specifications: {
      availability: {
        announced: '2025, September 9',
        status: 'Released 2025, September 19 (pre-orders from 2025, September 12)',
      },
      design: {
        dimensions: '149.6 x 71.5 x 7.95 mm',
        weight_g: 177,
        materials:
          'Aluminium design, Ceramic Shield 2 front, tinted glass back (Black, Mist Blue, Sage, Lavender)',
        resistance: 'IP68 (maximum depth of 6 m up to 30 minutes, IEC 60529)',
        biometrics: 'Face ID',
        keys: 'Action button, Camera Control, side button, volume buttons',
        colors,
      },
      display: {
        size_inch: 6.3,
        type: 'Super Retina XDR OLED, ProMotion adaptive refresh rate up to 120Hz, Always-On, HDR, 1000 nits (typ), 1600 nits (HDR peak), 3000 nits (outdoor peak), 1 nit min',
        resolution: '2622 x 1206 pixels (460 ppi)',
        refresh_rate_hz: 120,
        ppi: 460,
        protection: 'Ceramic Shield 2 front, oleophobic and anti-reflective coatings',
        features: 'Dynamic Island, True Tone, wide colour (P3), Haptic Touch, 2,000,000:1 contrast',
      },
      hardware: {
        chipset: 'Apple A19',
        cpu: '6-core CPU (2 performance + 4 efficiency cores)',
        gpu: 'Apple 5-core GPU with Neural Accelerators, hardware-accelerated ray tracing; 16-core Neural Engine',
        os: 'iOS 27 in the box',
        ram_gb: 8,
        storage_gb: storageGb,
      },
      battery: {
        capacity_mah: 3692,
        type: 'Li-ion 3692 mAh (14.351 Wh)',
        charging:
          'USB-C: up to 50% in 20 min with a 40W adapter or higher; MagSafe up to 25W (50% in 30 min with a 30W adapter or higher) and Qi2 up to 25W. Video playback up to 30 h (streamed up to 27 h)',
      },
      camera: {
        rear_setup:
          'Dual Camera (48MP Dual Fusion: Fusion Main with 2x Telephoto, Fusion Ultra Wide)',
        main_camera:
          '48 MP Fusion Main, 26mm, f/1.6, sensor-shift OIS, 100% Focus Pixels; 12 MP 2x Telephoto (52mm, f/1.6) from the same sensor',
        second_camera:
          '48 MP Fusion Ultra Wide, 13mm, f/2.2, 120 degree field of view, Hybrid Focus Pixels',
        flash: 'True Tone flash',
        video_recording:
          '4K Dolby Vision 24/25/30/60fps, 1080p Dolby Vision 25/30/60fps, 720p Dolby Vision 30fps, Cinematic mode 4K 30fps, Action mode 2.8K 60fps, slo-mo 1080p 120/240fps, Spatial Audio and stereo recording',
        front_camera:
          '18 MP Center Stage, f/1.9, autofocus with Focus Pixels, Retina Flash; 4K Dolby Vision up to 60fps',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be) with 2x2 MIMO (Apple N1 wireless chip)',
        usb: 'USB-C, USB 2 (up to 480Mb/s), DisplayPort',
        nfc: true,
        location:
          'Dual-frequency GPS (GPS, GLONASS, Galileo, QZSS, BeiDou, NavIC); digital compass; Wi-Fi and cellular positioning; iBeacon microlocation',
        sensors:
          'Face ID, barometer, high dynamic range gyro, high-g accelerometer, proximity sensor, two ambient light sensors, magnetometer',
        other:
          'Thread; 2nd-generation Apple Ultra Wideband chip; NFC with reader mode, Express Cards with power reserve; Emergency SOS; Crash Detection',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n30, n66, n70, n75; TDD n38, n40, n41, n48, n53, n77, n78, n79 (sub-6 GHz) - A3520',
        bands_4g:
          'FDD-LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 66; TD-LTE 34, 38, 39, 40, 41, 42, 48, 53 - A3520',
        technology: 'GSM/EDGE / UMTS/HSPA+/DC-HSDPA / LTE / 5G',
        data_speed: '5G (sub-6 GHz) with 4x4 MIMO, Gigabit LTE with 4x4 MIMO',
        sim_type: 'Dual SIM (nano-SIM and eSIM); dual eSIM supported (A3520)',
      },
      multimedia: {
        audio_features:
          'Stereo speakers and microphones; Spatial Audio; AAC, APAC, MP3, Apple Lossless, FLAC, Dolby Digital, Dolby Digital Plus and Dolby Atmos playback; wind noise reduction, Audio Mix',
      },
      regulatory: {
        certifications:
          'Model numbers A3258 (United States, Puerto Rico), A3519 (Bahrain, Canada, Guam, Japan, Kuwait, Mexico, Oman, Qatar, Saudi Arabia, United Arab Emirates, U.S. Virgin Islands), A3521 (China mainland), A3520 (other countries and regions, which covers Vietnam)',
      },
    },
    sources: {
      availability: NEWSROOM_17,
      design: SPECS_17_VN,
      display: SPECS_17_VN,
      hardware: SPECS_17_VN,
      'hardware.ram_gb': WIKI_17,
      battery: SPECS_17_VN,
      'battery.capacity_mah': WIKI_17,
      'battery.type': WIKI_17,
      camera: SPECS_17_VN,
      connectivity: SPECS_17_VN,
      cellular: SPECS_17_VN,
      multimedia: SPECS_17_VN,
      regulatory: IDENTIFY,
    },
    aliases: [
      `Apple iPhone 17 ${storage} Chính hãng VN/A`,
      `Điện thoại iPhone 17 ${storage}`,
      `iPhone 17 ${storage}`,
    ],
  };
}

export function iphone17Pro(storageGb: 256 | 512 | 1024): FlagshipDeviceSeed {
  const storage = `${storageGb}GB`;
  const colors = ['Bạc', 'Cam Vũ Trụ', 'Xanh Đậm'];
  return {
    categorySlug: 'smartphones',
    brand: 'Apple',
    model: 'iPhone 17 Pro',
    variant_name: storage,
    model_key: `apple:iphone-17-pro:${storageGb}gb`,
    name: `Apple iPhone 17 Pro ${storage}`,
    slug: `apple-iphone-17-pro-${storageGb}gb`,
    description:
      'Apple iPhone 17 Pro: màn hình OLED 6,3 inch ProMotion 120Hz, chip Apple A19 Pro (CPU 6 nhân, GPU 6 nhân), ba camera sau 48MP (Fusion Main, Ultra Wide, Telephoto 4x), pin 3988 mAh, sạc không dây MagSafe/Qi2 25W.',
    ram_gb: 12,
    storage_gb: storageGb,
    screen_size_inch: 6.3,
    battery_mah: 3988,
    has_5g: true,
    colors,
    images: [],
    key_specs: {
      screen: '6.3" OLED Super Retina XDR, ProMotion 120Hz, 3000 nit (ngoài trời)',
      chip: 'Apple A19 Pro, CPU 6 nhân, GPU 6 nhân',
      ram: '12GB',
      storage,
      camera:
        '3 camera sau 48MP (Fusion Main + Ultra Wide + Telephoto 4x/8x); trước 18MP Center Stage',
      battery:
        '3988 mAh, xem video đến 31 giờ, sạc 50% trong 20 phút (bộ sạc 40W trở lên), MagSafe/Qi2 25W',
    },
    specifications: {
      availability: {
        announced: '2025, September 9',
        status: 'Released 2025, September 19 (pre-orders from 2025, September 12)',
      },
      design: {
        dimensions: '150.0 x 71.9 x 8.75 mm',
        weight_g: 204,
        materials: 'Aluminium unibody, Ceramic Shield 2 front, Ceramic Shield back',
        resistance: 'IP68 (maximum depth of 6 m up to 30 minutes, IEC 60529)',
        biometrics: 'Face ID',
        keys: 'Action button, Camera Control, side button, volume buttons',
        colors,
      },
      display: {
        size_inch: 6.3,
        type: 'Super Retina XDR OLED, ProMotion adaptive refresh rate up to 120Hz, Always-On, HDR, 1000 nits (typ), 1600 nits (HDR peak), 3000 nits (outdoor peak), 1 nit min',
        resolution: '2622 x 1206 pixels (460 ppi)',
        refresh_rate_hz: 120,
        ppi: 460,
        protection: 'Ceramic Shield 2 front, oleophobic and anti-reflective coatings',
        features: 'Dynamic Island, True Tone, wide colour (P3), Haptic Touch, 2,000,000:1 contrast',
      },
      hardware: {
        chipset: 'Apple A19 Pro',
        cpu: '6-core CPU (2 performance + 4 efficiency cores)',
        gpu: 'Apple 6-core GPU with Neural Accelerators, hardware-accelerated ray tracing; 16-core Neural Engine',
        os: 'iOS 26 at launch',
        ram_gb: 12,
        storage_gb: storageGb,
      },
      battery: {
        capacity_mah: 3988,
        type: 'Li-ion 3988 mAh (15.534 Wh), nano-SIM + eSIM model; the eSIM-only model has 4252 mAh',
        charging:
          'USB-C: up to 50% in 20 min with a 40W adapter or higher; MagSafe up to 25W (50% in 30 min with a 30W adapter or higher) and Qi2 up to 25W. Video playback up to 31 h (streamed up to 28 h)',
      },
      camera: {
        rear_setup:
          'Triple Camera (48MP Pro Fusion: Fusion Main, Fusion Ultra Wide, Fusion Telephoto)',
        main_camera:
          '48 MP Fusion Main, 24mm, f/1.78, second-generation sensor-shift OIS, 100% Focus Pixels; 12 MP 2x Telephoto (48mm, f/1.78) from the same sensor',
        second_camera:
          '48 MP Fusion Ultra Wide, 13mm, f/2.2, 120 degree field of view, Hybrid Focus Pixels',
        third_camera:
          '48 MP Fusion Telephoto, 100mm (4x), f/2.8, 3D sensor-shift OIS, autofocus, tetraprism; 12 MP 8x Telephoto (200mm, f/2.8) from the same sensor',
        flash: 'Adaptive True Tone flash',
        video_recording:
          '4K Dolby Vision 24/25/30/60/100/120fps, 1080p Dolby Vision 25/30/60/120fps, Cinematic mode 4K 30fps, Action mode 2.8K 60fps, slo-mo 1080p up to 240fps, ProRes and ProRes RAW, Apple Log 2, Genlock, Spatial Audio and stereo recording',
        front_camera:
          '18 MP Center Stage, f/1.9, autofocus with Focus Pixels, Retina Flash; 4K Dolby Vision up to 60fps',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be) with 2x2 MIMO (Apple N1 wireless chip)',
        usb: 'USB-C, USB 3 (up to 10Gb/s), DisplayPort',
        nfc: true,
        location:
          'Dual-frequency GPS (GPS, GLONASS, Galileo, QZSS, BeiDou, NavIC); digital compass; Wi-Fi and cellular positioning; iBeacon microlocation',
        sensors:
          'Face ID, LiDAR Scanner, barometer, high dynamic range gyro, high-g accelerometer, proximity sensor, two ambient light sensors, magnetometer',
        other:
          'Thread; 2nd-generation Apple Ultra Wideband chip; NFC with reader mode, Express Cards with power reserve; Emergency SOS; Crash Detection',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n30, n66, n70, n75; TDD n38, n40, n41, n48, n53, n77, n78, n79 (sub-6 GHz) - A3523 and A3526',
        bands_4g:
          'FDD-LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 66; TD-LTE 34, 38, 39, 40, 41, 42, 48, 53 - A3523 and A3526',
        technology: 'GSM/EDGE / UMTS/HSPA+/DC-HSDPA / LTE / 5G',
        data_speed: '5G (sub-6 GHz) with 4x4 MIMO, Gigabit LTE with 4x4 MIMO',
        sim_type: 'Dual SIM (nano-SIM and eSIM); dual eSIM supported (A3523 and A3526)',
      },
      multimedia: {
        audio_features:
          'Stereo speakers, four studio-quality microphones; Spatial Audio; AAC, APAC, MP3, Apple Lossless, FLAC, Dolby Digital, Dolby Digital Plus and Dolby Atmos playback; wind noise reduction, Audio Mix',
      },
      regulatory: {
        certifications:
          'Model numbers A3256 (United States, Puerto Rico), A3522 (Bahrain, Canada, Guam, Japan, Kuwait, Mexico, Oman, Qatar, Saudi Arabia, United Arab Emirates, U.S. Virgin Islands), A3524 (China mainland), A3523 (other countries and regions, which covers Vietnam)',
      },
    },
    sources: {
      availability: NEWSROOM_17_PRO,
      design: SPECS_17_PRO_VN,
      display: SPECS_17_PRO_VN,
      hardware: SPECS_17_PRO_VN,
      'hardware.os': WIKI_17_PRO,
      'hardware.ram_gb': WIKI_17_PRO,
      battery: SPECS_17_PRO_VN,
      'battery.capacity_mah': WIKI_17_PRO,
      'battery.type': WIKI_17_PRO,
      camera: SPECS_17_PRO_VN,
      connectivity: SPECS_17_PRO_VN,
      cellular: SPECS_17_PRO_VN,
      multimedia: SPECS_17_PRO_VN,
      regulatory: IDENTIFY,
    },
    aliases: [
      `Apple iPhone 17 Pro ${storage} Chính hãng VN/A`,
      `Điện thoại iPhone 17 Pro ${storage}`,
      `iPhone 17 Pro ${storage}`,
    ],
  };
}

export function iphoneAir(storageGb: 256 | 512 | 1024): FlagshipDeviceSeed {
  const storage = `${storageGb}GB`;
  const colors = ['Đen Không Gian', 'Trắng Mây', 'Vàng Nhạt', 'Xanh Da Trời'];
  return {
    categorySlug: 'smartphones',
    brand: 'Apple',
    model: 'iPhone Air',
    variant_name: storage,
    model_key: `apple:iphone-air:${storageGb}gb`,
    name: `Apple iPhone Air ${storage}`,
    slug: `apple-iphone-air-${storageGb}gb`,
    description:
      'Apple iPhone Air: khung titan dày 5,64 mm, màn hình OLED 6,5 inch ProMotion 120Hz, chip Apple A19 Pro (CPU 6 nhân, GPU 5 nhân), một camera sau 48MP Fusion, chỉ dùng eSIM, pin 3149 mAh.',
    ram_gb: 12,
    storage_gb: storageGb,
    screen_size_inch: 6.5,
    battery_mah: 3149,
    has_5g: true,
    colors,
    images: [],
    key_specs: {
      screen: '6.5" OLED Super Retina XDR, ProMotion 120Hz, 3000 nit (ngoài trời)',
      chip: 'Apple A19 Pro, CPU 6 nhân, GPU 5 nhân',
      ram: '12GB',
      storage,
      camera: '1 camera sau 48MP Fusion (Telephoto 2x); trước 18MP Center Stage',
      battery:
        '3149 mAh, xem video đến 27 giờ, sạc 50% trong 30 phút (bộ sạc 20W trở lên), MagSafe/Qi2 20W',
    },
    specifications: {
      availability: {
        announced: '2025, September 9',
        status: 'Released 2025, September 19 (pre-orders from 2025, September 12)',
      },
      design: {
        dimensions: '156.2 x 74.7 x 5.64 mm',
        weight_g: 165,
        materials: 'Titanium design, Ceramic Shield 2 front, Ceramic Shield back',
        resistance: 'IP68 (maximum depth of 6 m up to 30 minutes, IEC 60529)',
        biometrics: 'Face ID',
        keys: 'Action button, Camera Control, side button, volume buttons',
        colors,
      },
      display: {
        size_inch: 6.5,
        type: 'Super Retina XDR OLED, ProMotion adaptive refresh rate up to 120Hz, Always-On, HDR, 1000 nits (typ), 1600 nits (HDR peak), 3000 nits (outdoor peak), 1 nit min',
        resolution: '2736 x 1260 pixels (460 ppi)',
        refresh_rate_hz: 120,
        ppi: 460,
        protection: 'Ceramic Shield 2 front, oleophobic and anti-reflective coatings',
        features: 'Dynamic Island, True Tone, wide colour (P3), Haptic Touch, 2,000,000:1 contrast',
      },
      hardware: {
        chipset: 'Apple A19 Pro',
        cpu: '6-core CPU (2 performance + 4 efficiency cores)',
        gpu: 'Apple 5-core GPU with Neural Accelerators, hardware-accelerated ray tracing; 16-core Neural Engine',
        os: 'iOS 27 in the box',
        ram_gb: 12,
        storage_gb: storageGb,
      },
      battery: {
        capacity_mah: 3149,
        type: 'Li-ion 3149 mAh (12.263 Wh)',
        charging:
          'USB-C: up to 50% in 30 min with a 20W adapter or higher; MagSafe up to 20W (50% in 30 min with a 30W adapter or higher) and Qi2 up to 20W. Video playback up to 27 h (up to 40 h with the MagSafe Battery for iPhone Air; streamed up to 22 h, up to 35 h with it)',
      },
      camera: {
        rear_setup: 'Single Camera (48MP Fusion, 2-in-1 with 2x Telephoto)',
        main_camera:
          '48 MP Fusion Main, 26mm, f/1.6, sensor-shift OIS, 100% Focus Pixels; 12 MP 2x Telephoto (52mm, f/1.6) from the same sensor',
        flash: 'True Tone flash',
        video_recording:
          'Action mode 2.8K Dolby Vision 60fps, slo-mo 1080p 120/240fps, QuickTake 4K Dolby Vision 60fps, Spatial Audio and stereo recording',
        front_camera:
          '18 MP Center Stage, f/1.9, autofocus with Focus Pixels, Retina Flash; QuickTake 4K Dolby Vision 60fps',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 7 (802.11be) with 2x2 MIMO (Apple N1 wireless chip)',
        usb: 'USB-C, USB 2 (up to 480Mb/s)',
        nfc: true,
        location:
          'Dual-frequency GPS (GPS, GLONASS, Galileo, QZSS, BeiDou, NavIC); digital compass; Wi-Fi and cellular positioning; iBeacon microlocation',
        sensors:
          'Face ID, barometer, high dynamic range gyro, high-g accelerometer, proximity sensor, two ambient light sensors, magnetometer',
        other:
          'Thread; 2nd-generation Apple Ultra Wideband chip; NFC with reader mode, Express Cards with power reserve; Emergency SOS; Crash Detection',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n30, n66, n70, n75; TDD n38, n40, n41, n48, n53, n77, n78, n79 (sub-6 GHz) - A3517',
        bands_4g:
          'FDD-LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 66; TD-LTE 34, 38, 39, 40, 41, 42, 48, 53 - A3517',
        technology: 'GSM/EDGE / UMTS/HSPA+ / LTE / 5G (Apple C1X modem)',
        data_speed: '5G (sub-6 GHz) with 4x4 MIMO, Gigabit LTE with 4x4 MIMO',
        sim_type:
          'Dual eSIM (two eSIMs active at once, eight or more stored); no physical SIM (A3517)',
      },
      multimedia: {
        audio_features:
          'Spatial Audio with compatible AirPods; AAC, APAC, MP3, Apple Lossless, FLAC, Dolby Digital, Dolby Digital Plus and Dolby Atmos playback; wind noise reduction, Audio Mix',
      },
      regulatory: {
        certifications:
          'Model numbers A3260 (United States, Puerto Rico, Bahrain, Canada, Guam, Kuwait, Mexico, Oman, Qatar, Saudi Arabia, United Arab Emirates, U.S. Virgin Islands), A3516 (Japan), A3518 (China mainland), A3517 (other countries and regions, which covers Vietnam)',
      },
    },
    sources: {
      availability: NEWSROOM_AIR,
      design: SPECS_AIR_VN,
      display: SPECS_AIR_VN,
      hardware: SPECS_AIR_VN,
      'hardware.ram_gb': WIKI_AIR,
      battery: SPECS_AIR_VN,
      'battery.capacity_mah': WIKI_AIR,
      'battery.type': WIKI_AIR,
      camera: SPECS_AIR_VN,
      'camera.rear_setup': IDENTIFY,
      connectivity: SPECS_AIR_VN,
      cellular: SPECS_AIR_VN,
      multimedia: SPECS_AIR_VN,
      regulatory: IDENTIFY,
    },
    aliases: [
      `Apple iPhone Air ${storage} Chính hãng VN/A`,
      `Điện thoại iPhone Air ${storage}`,
      `iPhone Air ${storage}`,
    ],
  };
}

// Listed in model_key order (the audit test's in-memory client pages by id but sorts by
// model_key, so the last key must also be the last row inserted).
export const SOURCED_SEEDS_WAVE1_APPLE: FlagshipDeviceSeed[] = [
  iphone17ProMax(256),
  iphone17ProMax(512),
  iphone17Pro(256),
  iphone17(256),
  iphoneAir(256),
  iphoneDuo(256),
  iphoneDuo(512),
];
