import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

import {
  iphone17,
  iphone17Pro,
  iphone17ProMax,
  iphoneAir,
} from './flagship-seed-sourced-wave1-apple.js';

const S_VN_S25FE =
  'https://www.samsung.com/vn/smartphones/galaxy-s/galaxy-s25-fe-navy-128gb-sm-s731bdbbxxv/';
const S_NEWS_S25FE = 'https://news.samsung.com/vn/samsung-gioi-thieu-galaxy-s25-fe';

const S_VN_S26FE =
  'https://www.samsung.com/vn/smartphones/galaxy-s/galaxy-s26-fe-pistachio-128gb-sm-s741blgbxxv/';
const S_NEWS_S26FE =
  'https://news.samsung.com/vn/samsung-galaxy-s26-fe-mang-den-trai-nghiem-flagship-moi-nhat-tap-trung-gia-tri-thiet-yeu-cho-nguoi-dung';

const S_VN_S26P =
  'https://www.samsung.com/vn/business/smartphones/galaxy-s/galaxy-s26-plus-black-256gb-sm-s947bzkbxxv';
const S_NEWS_S26_VN =
  'https://news.samsung.com/vn/samsung-to-chuc-su-kien-ra-mat-galaxy-s26-series-tai-viet-nam-galaxy-ai-phone-tich-hop-dinh-chuan-trai-nghiem';
const S_NEWS_S26_GLOBAL =
  'https://news.samsung.com/global/samsung-unveils-galaxy-s26-series-the-most-intuitive-galaxy-ai-phone-yet';
const S_UK_S26_COMPARE =
  'https://www.samsung.com/uk/support/mobile-devices/what-are-the-differences-between-the-galaxy-s26-ultra-s26-plus-and-s26/';

/**
 * Wave 2 sourced seeds for three Samsung Galaxy S phones sold in Vietnam (DOS/Rate#2044), one per
 * census key: Galaxy S25 FE 128GB, Galaxy S26 FE 128GB and Galaxy S26+ 256GB. Spec-only, like
 * every seed: no price, listing, rating or picture. Values come from the product page on
 * samsung.com/vn first (the "Thông số kỹ thuật" table: size, resolution, panel, refresh rate,
 * cameras, RAM and storage, 2G to 5G bands, SIM, Wi-Fi, Bluetooth, USB, sensors, battery, audio
 * formats, security-update date, Vietnamese colour names) and then Samsung Vietnam's own
 * newsroom launch posts (announce and sale dates, chipset name, wired and wireless charging
 * wattage, camera roles). GSMArena was not fetchable (its pages redirect automated clients to a
 * paywall), so nothing here is taken from it.
 *
 * RAM: Samsung Vietnam sells the S25 FE and the S26 FE at 128GB with 8GB only, and the S26+ at
 * 256GB with 12GB only, so each seed carries its single RAM (the S26 FE page labels it "Bộ nhớ
 * đệm (GB)"). The S26+ is sold at 256GB and 512GB only, and the S25 FE and S26 FE at 128GB,
 * 256GB and 512GB, so the storage in each key is unambiguous. All three are 5G phones; the
 * Vietnamese SKUs are SM-S731B, SM-S741B and SM-S947B (SKU suffix XXV).
 *
 * Chipset of the S26+: the samsung.com/vn page lists only a 10-core CPU at 3.8 / 3.26 / 2.76 GHz
 * and never names the chip. Samsung's UK comparison page lists the S26+ with "Exynos 2600 (2nm)",
 * and the Samsung global newsroom says the S26+ uses the Snapdragon 8 Elite Gen 5 for Galaxy or
 * the Exynos 2600 by region. The Vietnamese SM-S947B is the Exynos model: the Snapdragon is an
 * 8-core chip and the Vietnamese page states a 10-core CPU. This is the same reading the wave 1
 * Galaxy S26 seed uses.
 *
 * Deliberately left out because no fetched page states them: the GPU and fabrication detail of
 * the chips, display brightness for the two FE phones, display PPI, Gorilla Glass version of the
 * S25 FE back, the wireless-charging wattage of the S26+ (Samsung only says "Super Fast Wireless
 * Charging"), the camera sensor sizes, SAR, any price, and the rated-capacity battery figure
 * for the S26+ beyond what the page footnote states. Where samsung.com/vn disagrees with its own
 * newsroom the product page wins (S26 FE colour "Đen Graphite" vs "Xám Graphite"). Researched
 * on 2026-11-30.
 */
const SEEDS_SAMSUNG_S: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy S25 FE',
    variant_name: '128GB',
    model_key: 'samsung:galaxy-s25-fe:128gb',
    name: 'Samsung Galaxy S25 FE 128GB',
    slug: 'samsung-galaxy-s25-fe-128gb',
    description:
      'Samsung Galaxy S25 FE 5G 8GB/128GB: màn hình Dynamic AMOLED 2X 6.7 inch 120Hz, chip Exynos 2400, camera chính 50MP có OIS và tele 3x, pin 4900 mAh sạc nhanh 45W, kháng nước bụi IP68.',
    ram_gb: 8,
    storage_gb: 128,
    screen_size_inch: 6.7,
    battery_mah: 4900,
    has_5g: true,
    colors: ['Xanh Navy', 'Đen Smoke', 'Xanh Haze', 'Trắng Snow'],
    images: [],
    key_specs: {
      screen: '6.7" Dynamic AMOLED 2X FHD+, 120Hz',
      chip: 'Exynos 2400',
      ram: '8GB',
      storage: '128GB',
      camera: '50MP OIS + 12MP siêu rộng + 8MP tele 3x; trước 12MP',
      battery: '4900 mAh, sạc nhanh 45W',
    },
    specifications: {
      availability: {
        announced: '2025, September 4',
        status: 'Available in Vietnam. Released 2025, September 12',
      },
      design: {
        dimensions: '161.3 x 76.6 x 7.4 mm',
        weight_g: 190,
        materials: 'Corning Gorilla Glass Victus+, Armor Aluminum frame',
        resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
        biometrics: 'Fingerprint',
        colors: ['Xanh Navy', 'Đen Smoke', 'Xanh Haze', 'Trắng Snow'],
      },
      display: {
        size_inch: 6.7,
        type: 'Dynamic AMOLED 2X, 16M colors',
        resolution: '1080 x 2340 pixels (FHD+)',
        refresh_rate_hz: 120,
        protection: 'Corning Gorilla Glass Victus+',
      },
      hardware: {
        chipset: 'Exynos 2400 (4 nm)',
        cpu: '10-core (3.2 GHz, 2.9 GHz, 2.6 GHz, 1.95 GHz)',
        ram_gb: 8,
        storage_gb: 128,
        os: 'Android 16, One UI 8.0; up to 7 OS upgrades; security updates until 30.09.2032',
      },
      battery: {
        capacity_mah: 4900,
        type: '4900 mAh (typical, non-removable); rated (minimum) 4,755 mAh',
        charging:
          '45W wired (up to 65% in about 30 minutes with the 45W charger, sold separately); 15W wireless; wireless power sharing; video playback up to 28 h',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Triple camera',
        main_camera: '50 MP, F1.8, wide, OIS, autofocus',
        second_camera: '12 MP, F2.2, ultrawide, 123° field of view',
        third_camera: '8 MP, F2.4, telephoto, 3x optical zoom, OIS',
        flash: 'Yes',
        video_recording: 'UHD 8K (7680 x 4320) @30fps; slow motion 240fps @FHD, 120fps @UHD',
        front_camera: '12 MP, F2.2, no autofocus',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: '802.11a/b/g/n/ac/ax 2.4GHz+5GHz+6GHz, HE160, MIMO, 1024-QAM, Wi-Fi Direct',
        usb: 'USB Type-C, USB 3.2 Gen 1',
        sensors:
          'Accelerometer, barometer, fingerprint, gyro, geomagnetic, Hall, ambient light, proximity',
        location: 'GPS, Glonass, Beidou, Galileo, NavIC, QZSS',
        nfc: true,
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD: N1, N2, N3, N5, N7, N8, N12, N20, N25, N26, N28, N66; TDD: N38, N40, N41, N77, N78 (Sub6)',
        bands_4g:
          'FDD: B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B18, B19, B20, B25, B26, B28, B66; TDD: B38, B40, B41',
        bands_3g: 'WCDMA: B1, B2, B4, B5, B8',
        bands_2g: 'GSM 850, 900, 1800, 1900',
        technology: 'GSM / WCDMA / LTE FDD / LTE TDD / 5G Sub6 FDD / 5G Sub6 TDD',
        sim_type: 'Nano-SIM (4FF) and embedded SIM; SIM 1 + SIM 2, SIM 1 + eSIM or dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Stereo sound',
        headphone_jack_35mm: false,
        audio_features:
          'Stereo sound; playback MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI, XMF, MXMF, IMY, RTTTL, RTX, OTA, DFF, DSF, APE',
      },
      regulatory: {
        certifications:
          'Model numbers SM-S731B, SM-S731B/DS (Samsung Vietnam SKU SM-S731BDBBXXV, 8GB/128GB)',
      },
    },
    sources: {
      availability: S_NEWS_S25FE,
      design: S_VN_S25FE,
      'design.materials': S_VN_S25FE,
      'design.biometrics': S_VN_S25FE,
      display: S_VN_S25FE,
      'display.protection': S_VN_S25FE,
      hardware: S_VN_S25FE,
      'hardware.chipset': S_NEWS_S25FE,
      'hardware.os': S_NEWS_S25FE,
      battery: S_VN_S25FE,
      'battery.charging': S_NEWS_S25FE,
      'battery.fast_charging_w': S_NEWS_S25FE,
      camera: S_VN_S25FE,
      'camera.second_camera': S_NEWS_S25FE,
      'camera.third_camera': S_NEWS_S25FE,
      connectivity: S_VN_S25FE,
      cellular: S_VN_S25FE,
      'cellular.bands_5g': S_VN_S25FE,
      multimedia: S_VN_S25FE,
      regulatory: S_VN_S25FE,
    },
    aliases: [
      'Samsung Galaxy S25 FE 5G 8GB/128GB',
      'Điện thoại Samsung Galaxy S25 FE 128GB',
      'Samsung Galaxy S25 FE 5G - 8GB/128GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy S26 FE',
    variant_name: '128GB',
    model_key: 'samsung:galaxy-s26-fe:128gb',
    name: 'Samsung Galaxy S26 FE 128GB',
    slug: 'samsung-galaxy-s26-fe-128gb',
    description:
      'Samsung Galaxy S26 FE 5G 8GB/128GB: màn hình Dynamic AMOLED 2X 6.7 inch 120Hz, chip Exynos 2500, camera chính 50MP có OIS và tele 3x, pin 4900 mAh sạc nhanh 45W, kháng nước bụi IP68.',
    ram_gb: 8,
    storage_gb: 128,
    screen_size_inch: 6.7,
    battery_mah: 4900,
    has_5g: true,
    colors: ['Xanh Pistachio', 'Đen Graphite', 'Xanh Blueberry'],
    images: [],
    key_specs: {
      screen: '6.7" Dynamic AMOLED 2X FHD+, 120Hz',
      chip: 'Exynos 2500',
      ram: '8GB',
      storage: '128GB',
      camera: '50MP OIS + 12MP siêu rộng + 8MP tele 3x; trước 12MP',
      battery: '4900 mAh, sạc nhanh 45W',
    },
    specifications: {
      availability: {
        announced: '2026, August 27',
        status: 'Available in Vietnam from 2026, August 28',
      },
      design: {
        dimensions: '161.6 x 76.9 x 7.4 mm',
        weight_g: 193,
        materials:
          'Corning Gorilla Glass Victus+ (front and back), reinforced Armor Aluminum frame',
        resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
        biometrics: 'Fingerprint',
        colors: ['Xanh Pistachio', 'Đen Graphite', 'Xanh Blueberry'],
      },
      display: {
        size_inch: 6.7,
        type: 'Dynamic AMOLED 2X, 16M colors',
        resolution: '1080 x 2340 pixels (FHD+)',
        refresh_rate_hz: 120,
        protection: 'Corning Gorilla Glass Victus+',
      },
      hardware: {
        chipset: 'Samsung Exynos 2500 (3 nm)',
        cpu: '10-core (3.3 GHz, 2.74 GHz, 2.36 GHz, 1.8 GHz)',
        ram_gb: 8,
        storage_gb: 128,
        os: 'Android 17, One UI 9; up to 7 OS upgrades; security updates until 30.09.2033',
      },
      battery: {
        capacity_mah: 4900,
        type: '4900 mAh (typical, non-removable); rated (minimum) 4,755 mAh',
        charging:
          '45W wired (up to 65% in about 30 minutes with the 45W charger, sold separately); 15W wireless; Wireless PowerShare; video playback up to 29 h',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Triple camera',
        main_camera: '50 MP, F1.8, wide, OIS, autofocus',
        second_camera: '12 MP, F2.2, ultrawide, 123° field of view',
        third_camera: '8 MP, F2.4, telephoto, 3x optical zoom, OIS',
        flash: 'Yes',
        video_recording: 'UHD 8K (7680 x 4320) @30fps; slow motion 240fps @FHD, 120fps @UHD',
        front_camera: '12 MP, F2.2, no autofocus',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: '802.11a/b/g/n/ac/ax 2.4GHz+5GHz+6GHz, HE160, MIMO, 1024-QAM, Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0',
        sensors:
          'Accelerometer, barometer, fingerprint, gyro, geomagnetic, Hall, ambient light, proximity',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD: N1, N2, N3, N5, N7, N8, N12, N20, N25, N26, N28, N66; TDD: N38, N40, N41, N77, N78 (Sub6)',
        bands_4g:
          'FDD: B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B18, B19, B20, B25, B26, B28, B66; TDD: B38, B40, B41',
        bands_3g: 'WCDMA: B1, B2, B4, B5, B8',
        bands_2g: 'GSM 850, 900, 1800, 1900',
        technology: 'GSM / WCDMA / LTE FDD / LTE TDD / 5G Sub6 FDD / 5G Sub6 TDD',
        sim_type: 'Nano-SIM (4FF) and embedded SIM; SIM 1 + SIM 2, SIM 1 + eSIM or dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Stereo sound',
        headphone_jack_35mm: false,
        audio_features:
          'Stereo sound; playback MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI, XMF, MXMF, IMY, RTTTL, RTX, OTA, DFF, DSF, APE',
      },
      regulatory: {
        certifications: 'Model number SM-S741B (Samsung Vietnam SKU SM-S741BLGBXXV, 8GB/128GB)',
      },
    },
    sources: {
      availability: S_NEWS_S26FE,
      design: S_VN_S26FE,
      'design.materials': S_VN_S26FE,
      'design.biometrics': S_VN_S26FE,
      display: S_VN_S26FE,
      'display.protection': S_VN_S26FE,
      hardware: S_VN_S26FE,
      'hardware.chipset': S_NEWS_S26FE,
      battery: S_VN_S26FE,
      'battery.charging': S_NEWS_S26FE,
      'battery.fast_charging_w': S_NEWS_S26FE,
      camera: S_VN_S26FE,
      'camera.second_camera': S_NEWS_S26FE,
      'camera.third_camera': S_NEWS_S26FE,
      connectivity: S_VN_S26FE,
      cellular: S_VN_S26FE,
      'cellular.bands_5g': S_VN_S26FE,
      multimedia: S_VN_S26FE,
      regulatory: S_VN_S26FE,
    },
    aliases: [
      'Samsung Galaxy S26 FE 5G 8GB/128GB',
      'Điện thoại Samsung Galaxy S26 FE 128GB',
      'Samsung Galaxy S26 FE 5G - 8GB/128GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy S26+',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-s26-plus:256gb',
    name: 'Samsung Galaxy S26+ 256GB',
    slug: 'samsung-galaxy-s26-plus-256gb',
    description:
      'Samsung Galaxy S26+ (SM-S947B/DS): màn hình Dynamic AMOLED 2X 6.7 inch QHD+ 120Hz, chip Exynos 2600 (2 nm), 12GB RAM, camera sau 50MP + 10MP (3x) + 12MP, pin 4900 mAh sạc nhanh 45W, khung Armor Aluminum và chuẩn IP68.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.7,
    battery_mah: 4900,
    has_5g: true,
    colors: ['Tím Cobalt', 'Xanh Da Trời', 'Đen', 'Trắng'],
    images: [],
    key_specs: {
      screen: '6.7" Dynamic AMOLED 2X, 3120 x 1440 (QHD+), 120Hz',
      chip: 'Exynos 2600 (2 nm)',
      ram: '12GB',
      storage: '256GB',
      camera: 'Sau 50MP + 10MP (3x) + 12MP siêu rộng; trước 12MP',
      battery: '4900 mAh (typical), 45W có dây',
    },
    specifications: {
      availability: {
        announced: '2026, February 26',
        status:
          'Available in Vietnam. Pre-orders from 2026, February 26, deliveries from 2026, March 6',
      },
      design: {
        dimensions: '158.4 x 75.8 x 7.3 mm',
        weight_g: 190,
        materials: 'Corning Gorilla Glass Victus 2 (front and back), Armor Aluminum frame',
        resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
        biometrics: 'Fingerprint',
        colors: ['Tím Cobalt', 'Xanh Da Trời', 'Đen', 'Trắng'],
      },
      display: {
        size_inch: 6.7,
        type: 'Dynamic AMOLED 2X, 16M colors, peak brightness up to 2,600 nits',
        resolution: '3120 x 1440 pixels (QHD+)',
        refresh_rate_hz: 120,
        protection: 'Corning Gorilla Glass Victus 2',
      },
      hardware: {
        chipset: 'Exynos 2600 (2 nm)',
        cpu: '10-core (3.8 GHz, 3.26 GHz, 2.76 GHz)',
        ram_gb: 12,
        storage_gb: 256,
        os: 'Android, One UI 8.5; security updates until 28.02.2033',
      },
      battery: {
        capacity_mah: 4900,
        type: '4900 mAh (typical, non-removable); rated (minimum) 4,755 mAh',
        charging:
          'Up to 69% in about 30 minutes with the 45W adapter (sold separately); Super Fast Wireless Charging; video playback up to 31 h',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Triple camera',
        main_camera: '50 MP, F1.8, wide, autofocus',
        second_camera: '10 MP, F2.4, telephoto, 3x optical zoom',
        third_camera: '12 MP, F2.2, ultrawide',
        flash: 'Yes',
        video_recording: 'UHD 8K (7680 x 4320) @30fps; slow motion 240fps @FHD, 120fps @UHD',
        front_camera: '12 MP, F2.2, autofocus',
      },
      connectivity: {
        bluetooth: '6.0',
        wlan: '802.11a/b/g/n/ac/ax/be 2.4GHz+5GHz+6GHz, EHT320, MIMO, 4096-QAM, Wi-Fi Direct',
        usb: 'USB Type-C, USB 3.2 Gen 1',
        sensors:
          'Accelerometer, barometer, fingerprint, gyro, geomagnetic, Hall, ambient light, proximity',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
        other: 'UWB (Ultra-Wideband); Samsung DeX supported; SmartThings supported',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD: N1, N2, N3, N5, N7, N8, N12, N20, N25, N26, N28, N66; TDD: N38, N40, N41, N77, N78 (Sub6)',
        bands_4g:
          'FDD: B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B18, B19, B20, B25, B26, B28, B66; TDD: B38, B39, B40, B41',
        bands_3g: 'WCDMA: B1, B2, B4, B5, B8',
        bands_2g: 'GSM 850, 900, 1800, 1900',
        technology: 'GSM / WCDMA / LTE FDD / LTE TDD / 5G Sub6 FDD / 5G Sub6 TDD',
        sim_type: 'Nano-SIM (4FF) and embedded SIM; SIM 1 + SIM 2, SIM 1 + eSIM or dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Stereo sound',
        headphone_jack_35mm: false,
        audio_features:
          'Stereo sound; playback MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI, XMF, MXMF, IMY, RTTTL, RTX, OTA, DFF, DSF, APE',
      },
      regulatory: {
        certifications:
          'Model numbers SM-S947B, SM-S947B/DS (Samsung Vietnam SKU SM-S947BZKBXXV, 12GB/256GB)',
      },
    },
    sources: {
      availability: S_NEWS_S26_VN,
      'availability.announced': S_NEWS_S26_GLOBAL,
      design: S_VN_S26P,
      'design.materials': S_VN_S26P,
      'design.biometrics': S_VN_S26P,
      display: S_VN_S26P,
      'display.type': S_VN_S26P,
      'display.protection': S_VN_S26P,
      hardware: S_VN_S26P,
      'hardware.chipset': S_UK_S26_COMPARE,
      battery: S_VN_S26P,
      'battery.charging': S_NEWS_S26_GLOBAL,
      'battery.fast_charging_w': S_NEWS_S26_GLOBAL,
      camera: S_VN_S26P,
      'camera.second_camera': S_UK_S26_COMPARE,
      'camera.third_camera': S_UK_S26_COMPARE,
      connectivity: S_VN_S26P,
      cellular: S_VN_S26P,
      'cellular.bands_5g': S_VN_S26P,
      multimedia: S_VN_S26P,
      regulatory: S_VN_S26P,
    },
    aliases: [
      'Samsung Galaxy S26+ 5G 12GB/256GB',
      'Điện thoại Samsung Galaxy S26 Plus 256GB',
      'Samsung Galaxy S26 Plus 5G - 12GB/256GB',
    ],
  },
];

// Galaxy Z Flip8 256GB: samsung.com/vn business SKU page (plain-HTML "Thông số kỹ thuật" table),
// consumer pages, and Samsung's global newsroom spec sheet for what the Vietnamese table omits.
const F_VN_FLIP8 =
  'https://www.samsung.com/vn/business/smartphones/galaxy-z/galaxy-z-flip8-graphite-256gb-sm-f776bzkaxxv/';
const F_VN_FLIP8_PAGE = 'https://www.samsung.com/vn/smartphones/galaxy-z-flip8/';
const F_VN_FLIP8_BUY = 'https://www.samsung.com/vn/smartphones/galaxy-z-flip8/buy/';
const F_SS_Z8_NEWS =
  'https://news.samsung.com/global/samsung-galaxy-z-fold8-ultra-fold8-and-flip8foldables-perfected-for-every-way-of-living';
const F_SG_FLIP8_GUIDE =
  'https://www.samsung.com/sg/mobile/mobile-phone-buying-guide/galaxy-z-flip8-features-specs/';

// Galaxy Z Fold7 256GB.
const F_VN_FOLD7 =
  'https://www.samsung.com/vn/business/smartphones/galaxy-z/galaxy-z-fold7-mint-256gb-sm-f966blgdxxv/';
const F_VN_FOLD7_PAGE = 'https://www.samsung.com/vn/smartphones/galaxy-z-fold7/';
const F_VN_FOLD7_SPECS = 'https://www.samsung.com/vn/smartphones/galaxy-z-fold7/specs/';
const F_VN_FOLD7_BUY = 'https://www.samsung.com/vn/smartphones/galaxy-z-fold7/buy/';
const F_SS_FOLD7_NEWS =
  'https://news.samsung.com/global/samsung-galaxy-z-fold7-raising-the-bar-for-smartphones';

// Galaxy A07s 64GB.
const F_VN_A07S =
  'https://www.samsung.com/vn/smartphones/galaxy-a/galaxy-a07s-black-64gb-sm-a077fzkdxxv/';
const F_SS_A07S_ID_NEWS =
  'https://news.samsung.com/id/samsung-galaxy-a07s-smartphone-samsung-paling-terjangkau-dengan-performa-responsif-dan-update-hingga-6-tahun';
const F_TGDD_A07S = 'https://www.thegioididong.com/dtdd/samsung-galaxy-a07s-4gb-64gb';

/**
 * Sourced seeds for three Samsung phones (DOS/Rate#2044, wave 2), one entry each: Galaxy Z Flip8
 * 256GB, Galaxy Z Fold7 256GB and Galaxy A07s 64GB. Spec-only, like every seed: no listing, price,
 * merchant or review, and no `images`. Every spec group is cited in `sources` (a whole group, or a
 * field path where a page is narrower, -> URL).
 *
 * Market and model: the Vietnamese SKUs, read first from samsung.com/vn (the 256GB SKU pages
 * SM-F776B..XXV and SM-F966B..XXV carry the full "Thông số kỹ thuật" table as plain HTML; the
 * A07s page SM-A077F..XXV carries it too). Where the Vietnamese table is silent, Samsung's own
 * global newsroom sheets state the value (IP rating, charging wattage, camera pixel size and field
 * of view, glass, battery rated capacity, launch date). GSMArena could not be fetched in this
 * research (it redirects automated clients to a paywall), so nothing here is taken from it.
 *
 * Foldables: `display.size_inch` / `screen_size_inch` is the main (inner) display (Flip8 6.9",
 * Fold7 8.0"); the cover display is stated in `display.features`. Dimensions are written as
 * Samsung Vietnam lists them (height x width x depth, unfolded first, folded stated too).
 *
 * RAM: samsung.com/vn sells the Flip8 256GB and the Fold7 256GB with 12GB only and the A07s 64GB
 * with 4GB only, so each has a single `ram_gb`. The A07s is a 4G phone (samsung.com/vn lists "2G
 * GSM, 3G WCDMA, 4G LTE FDD, 4G LTE TDD" only), so `has_5g` is false and it carries no 5G text;
 * the 5G phone is the separately keyed Galaxy A07 5G, and no fetched page shows a 5G A07s.
 *
 * Left out because no fetched page states them: SAR and FCC ID, any price, GPU names, the camera
 * sensor sizes the Samsung pages do not give, the Flip8 cover-camera detail beyond Samsung's
 * "FlexCam", the Fold7 and Flip8 speaker count, and for the A07s the announce date, build
 * materials, GPU, fingerprint position, NFC, loudspeaker and data-speed class. Where samsung.com/vn
 * and another Samsung page differ the Vietnamese value is used (Fold7 colour names: the spec and
 * buy pages say Xám Metal, an FAQ says Bạc Shadow). The Flip8 and Fold7 are also sold in 512GB
 * (12GB RAM; the Fold7 1TB has 16GB): those keys are not part of this
 * seed. The A07s samsung.com/vn page shows "Hàng không bán" on Samsung's own shop; Vietnamese
 * retailers list the 4GB/64GB phone from 09/2026. Researched on 2026-11-30.
 */
const SEEDS_SAMSUNG_FOLD: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy Z Flip8',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-z-flip8:256gb',
    name: 'Samsung Galaxy Z Flip8 256GB',
    slug: 'samsung-galaxy-z-flip8-256gb',
    description:
      'Samsung Galaxy Z Flip8 (SM-F776B): điện thoại gập vỏ sò với màn hình chính Dynamic AMOLED 2X 6.9 inch và màn hình phụ Flex Window 4.1 inch, chip Exynos 2600, 12GB RAM, camera sau 50MP + 12MP, pin 4300 mAh, nặng 180 g, chuẩn IP48.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.9,
    battery_mah: 4300,
    has_5g: true,
    colors: ['Hồng Rosé', 'Đen Graphite', 'Trắng Cream', 'Xanh Mint'],
    images: [],
    key_specs: {
      screen:
        'Chính 6.9" Dynamic AMOLED 2X 2520 x 1080 (FHD+), 120Hz; phụ 4.1" Super AMOLED 1048 x 948',
      chip: 'Exynos 2600',
      ram: '12GB',
      storage: '256GB',
      camera: 'Sau 50MP + 12MP; trước 10MP',
      battery: '4300 mAh (typical), 25W có dây, 15W không dây',
    },
    specifications: {
      availability: {
        announced: '2026, July 22',
        status: 'Available (samsung.com/vn: "Hiện có sẵn")',
      },
      design: {
        dimensions: 'Unfolded: 166.9 x 75.4 x 6.1 mm; folded: 85.7 x 75.4 x 13.1 mm',
        weight_g: 180,
        materials: 'Armor Aluminum frame, Corning Gorilla Glass Victus 2 (front)',
        resistance: 'IP48 (lab test: submersion up to 1.5 m of freshwater for up to 30 minutes)',
        biometrics: 'Fingerprint sensor',
        colors: ['Hồng Rosé', 'Đen Graphite', 'Trắng Cream', 'Xanh Mint'],
      },
      display: {
        size_inch: 6.9,
        type: 'Foldable Dynamic AMOLED 2X, 16M colors, 120 Hz adaptive (1-120 Hz)',
        resolution: '2520 x 1080 (FHD+)',
        refresh_rate_hz: 120,
        ppi: 400,
        features:
          'Cover display: 4.1 inch (4.0 inch accounting for rounded corners), 1048 x 948, Super AMOLED, 16M colors',
      },
      hardware: {
        chipset: 'Exynos 2600',
        cpu: 'Deca-core (10-core), 3.8 GHz, 3.26 GHz, 2.76 GHz',
        ram_gb: 12,
        storage_gb: 256,
        os: 'Android 17, One UI 9; security updates until 31 July 2033',
      },
      battery: {
        capacity_mah: 4300,
        type: '4300 mAh (typical) dual battery, non-removable; rated 4174 mAh',
        charging:
          'Wired: up to 55% in around 30 min with 25W adapter and 3A USB-C cable (QC2.0, AFC); fast wireless 15W; Wireless PowerShare',
        fast_charging_w: 25,
        reverse_charging: 'Wireless PowerShare',
      },
      camera: {
        rear_setup: 'Dual camera',
        main_camera:
          '50 MP, f/1.8, 1.0µm, Dual Pixel AF, OIS, FOV 85°, 2x optical quality zoom (wide)',
        second_camera: '12 MP, f/2.2, 1.12µm, FOV 123° (ultrawide)',
        flash: 'Yes',
        video_recording: '4K (3840 x 2160)@60fps; slow motion 240fps @FHD, 120fps @FHD',
        front_camera: '10 MP, f/2.2, 1.12µm, FOV 85°, no autofocus',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: '802.11a/b/g/n/ac/ax/be 2.4GHz+5GHz+6GHz, EHT320, MIMO, 4096-QAM; Wi-Fi Direct',
        usb: 'USB Type-C, USB 3.2 Gen 1',
        sensors:
          'Accelerometer, barometer, fingerprint, gyro, geomagnetic, Hall, ambient light, proximity',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
        other: 'Samsung DeX, SmartThings',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n66, n71; TDD n38, n40, n41, n77, n78 (Sub6)',
        bands_4g:
          'FDD B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B18, B19, B20, B25, B26, B28, B66; TDD B38, B39, B40, B41',
        bands_3g: 'B1(2100), B2(1900), B4(AWS), B5(850), B8(900)',
        bands_2g: 'GSM850, GSM900, DCS1800, PCS1900',
        technology: '2G GSM, 3G WCDMA, 4G LTE FDD, 4G LTE TDD, 5G Sub6 FDD, 5G Sub6 TDD',
        data_speed: '5G, LTE',
        sim_type: 'Dual SIM, Nano-SIM (4FF); SIM 1 + eSIM / Dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Yes, stereo',
        headphone_jack_35mm: false,
        audio_features:
          'USB Type-C audio; playback MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI, DFF, DSF, APE',
      },
      regulatory: {
        certifications: 'Model SM-F776B (Vietnam SKU SM-F776BZKAXXV, suffix XXV)',
      },
    },
    sources: {
      availability: F_VN_FLIP8_PAGE,
      'availability.announced': F_SG_FLIP8_GUIDE,
      design: F_VN_FLIP8,
      'design.materials': F_VN_FLIP8,
      'design.resistance': F_SS_Z8_NEWS,
      'design.colors': F_VN_FLIP8_PAGE,
      display: F_VN_FLIP8,
      'display.ppi': F_SS_Z8_NEWS,
      hardware: F_VN_FLIP8,
      'hardware.chipset': F_VN_FLIP8_BUY,
      'hardware.os': F_SS_Z8_NEWS,
      battery: F_VN_FLIP8,
      'battery.type': F_SS_Z8_NEWS,
      'battery.charging': F_SS_Z8_NEWS,
      'battery.fast_charging_w': F_SS_Z8_NEWS,
      'battery.reverse_charging': F_SS_Z8_NEWS,
      camera: F_VN_FLIP8,
      'camera.main_camera': F_SS_Z8_NEWS,
      'camera.second_camera': F_SS_Z8_NEWS,
      connectivity: F_VN_FLIP8,
      cellular: F_VN_FLIP8,
      'cellular.bands_5g': F_VN_FLIP8,
      'cellular.data_speed': F_SS_Z8_NEWS,
      multimedia: F_VN_FLIP8,
      regulatory: F_VN_FLIP8,
    },
    aliases: [
      'Samsung Galaxy Z Flip8 5G 12GB/256GB',
      'Điện thoại Samsung Galaxy Z Flip8 256GB',
      'Samsung Galaxy Z Flip8 - 12GB/256GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy Z Fold7',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-z-fold7:256gb',
    name: 'Samsung Galaxy Z Fold7 256GB',
    slug: 'samsung-galaxy-z-fold7-256gb',
    description:
      'Samsung Galaxy Z Fold7 (SM-F966B): điện thoại gập với màn hình chính Dynamic AMOLED 2X 8.0 inch và màn hình phụ 6.5 inch, chip Snapdragon 8 Elite for Galaxy, 12GB RAM, camera sau 200MP + 12MP + 10MP, pin 4400 mAh, nặng 215 g, chuẩn IP48.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 8.0,
    battery_mah: 4400,
    has_5g: true,
    colors: ['Xanh Navy', 'Xám Metal', 'Đen Jet', 'Xanh Mint'],
    images: [],
    key_specs: {
      screen:
        'Chính 8.0" Dynamic AMOLED 2X 2184 x 1968 (QXGA+), 120Hz; phụ 6.5" 2520 x 1080 (FHD+)',
      chip: 'Snapdragon 8 Elite for Galaxy',
      ram: '12GB',
      storage: '256GB',
      camera: 'Sau 200MP + 12MP + 10MP; trước 10MP (trong) + 10MP (ngoài)',
      battery: '4400 mAh (typical), 25W có dây',
    },
    specifications: {
      availability: {
        announced: '2025, July 9',
        status: 'Available (samsung.com/vn sells 256GB with 12GB RAM)',
      },
      design: {
        dimensions: 'Unfolded: 158.4 x 143.2 x 4.2 mm; folded: 158.4 x 72.8 x 8.9 mm',
        weight_g: 215,
        materials:
          'Corning Gorilla Glass Ceramic 2 (cover), Corning Gorilla Glass Victus 2 (back), Advanced Armor Aluminum frame',
        resistance: 'IP48 (lab test: submersion up to 1.5 m of freshwater for up to 30 minutes)',
        biometrics: 'Capacitive fingerprint sensor (side)',
        colors: ['Xanh Navy', 'Xám Metal', 'Đen Jet', 'Xanh Mint'],
      },
      display: {
        size_inch: 8.0,
        type: 'Foldable Dynamic AMOLED 2X, 16M colors, 120 Hz adaptive (1-120 Hz)',
        resolution: '2184 x 1968 (QXGA+)',
        refresh_rate_hz: 120,
        ppi: 368,
        features:
          'Cover display: 6.5 inch, 2520 x 1080 (FHD+), 21:9, Dynamic AMOLED 2X, 16M colors; peak brightness up to 2600 nits on both displays',
      },
      hardware: {
        chipset: 'Snapdragon 8 Elite for Galaxy',
        cpu: 'Octa-core, 4.47 GHz, 3.5 GHz',
        ram_gb: 12,
        storage_gb: 256,
        os: 'Android 16, One UI 8; security updates until 31 July 2032',
      },
      battery: {
        capacity_mah: 4400,
        type: '4400 mAh (typical) dual battery, non-removable; rated 4272 mAh',
        charging:
          'Wired: up to 50% in around 30 min with 25W adapter and 3A USB-C cable (QC2.0, AFC); Fast Wireless Charging 2.0; Wireless PowerShare',
        fast_charging_w: 25,
        reverse_charging: 'Wireless PowerShare',
      },
      camera: {
        rear_setup: 'Triple camera',
        main_camera: '200 MP, f/1.7, 0.6µm, Quad Pixel AF, OIS, FOV 85° (wide)',
        second_camera: '12 MP, f/2.2, 1.4µm, Dual Pixel AF, FOV 120° (ultrawide)',
        third_camera: '10 MP, f/2.4, 1.0µm, PDAF, OIS, FOV 36°, 3x optical zoom (telephoto)',
        flash: 'Yes',
        video_recording:
          '8K (7680 x 4320)@30fps; slow motion 240fps @FHD, 120fps @FHD, 120fps @UHD',
        front_camera:
          'Inner: 10 MP, f/2.2, 1.12µm, FOV 100°, no autofocus; cover: 10 MP, f/2.2, 1.12µm, FOV 85°, no autofocus',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: '802.11a/b/g/n/ac/ax/be 2.4GHz+5GHz+6GHz, EHT320, MIMO, 4096-QAM; Wi-Fi Direct',
        usb: 'USB Type-C, USB 3.2 Gen 1',
        sensors:
          'Accelerometer, barometer, fingerprint, gyro, geomagnetic, Hall, ambient light, proximity',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
        other: 'Ultra-Wideband (UWB), Samsung DeX, SmartThings',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n66, n71; TDD n38, n40, n41, n77, n78 (Sub6)',
        bands_4g:
          'FDD B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B18, B19, B20, B25, B26, B28, B66; TDD B38, B39, B40, B41',
        bands_3g: 'B1(2100), B2(1900), B4(AWS), B5(850), B8(900)',
        bands_2g: 'GSM850, GSM900, DCS1800, PCS1900',
        technology: '2G GSM, 3G WCDMA, 4G LTE FDD, 4G LTE TDD, 5G Sub6 FDD, 5G Sub6 TDD',
        data_speed: '5G, LTE',
        sim_type: 'Dual SIM, Nano-SIM (4FF); SIM 1 + SIM 2 / SIM 1 + eSIM / Dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Yes, stereo',
        headphone_jack_35mm: false,
        audio_features:
          'USB Type-C audio; playback MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI, DFF, DSF, APE',
      },
      regulatory: {
        certifications: 'Model SM-F966B (Vietnam SKU SM-F966BLGDXXV, 256GB, suffix XXV)',
      },
    },
    sources: {
      availability: F_VN_FOLD7_BUY,
      'availability.announced': F_SS_FOLD7_NEWS,
      design: F_VN_FOLD7,
      'design.materials': F_SS_FOLD7_NEWS,
      'design.resistance': F_SS_FOLD7_NEWS,
      'design.biometrics': F_SS_FOLD7_NEWS,
      'design.colors': F_VN_FOLD7_SPECS,
      display: F_VN_FOLD7,
      'display.ppi': F_SS_FOLD7_NEWS,
      hardware: F_VN_FOLD7,
      'hardware.chipset': F_SS_FOLD7_NEWS,
      'hardware.os': F_SS_FOLD7_NEWS,
      battery: F_VN_FOLD7,
      'battery.type': F_SS_FOLD7_NEWS,
      'battery.charging': F_SS_FOLD7_NEWS,
      'battery.fast_charging_w': F_SS_FOLD7_NEWS,
      'battery.reverse_charging': F_SS_FOLD7_NEWS,
      camera: F_VN_FOLD7,
      'camera.main_camera': F_SS_FOLD7_NEWS,
      'camera.second_camera': F_SS_FOLD7_NEWS,
      'camera.third_camera': F_SS_FOLD7_NEWS,
      'camera.front_camera': F_SS_FOLD7_NEWS,
      connectivity: F_VN_FOLD7,
      cellular: F_VN_FOLD7,
      'cellular.bands_5g': F_VN_FOLD7,
      'cellular.data_speed': F_SS_FOLD7_NEWS,
      multimedia: F_VN_FOLD7,
      regulatory: F_VN_FOLD7,
    },
    aliases: [
      'Samsung Galaxy Z Fold7 5G 12GB/256GB',
      'Điện thoại Samsung Galaxy Z Fold7 256GB',
      'Samsung Galaxy Z Fold7 - 12GB/256GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy A07s',
    variant_name: '64GB',
    model_key: 'samsung:galaxy-a07s:64gb',
    name: 'Samsung Galaxy A07s 64GB',
    slug: 'samsung-galaxy-a07s-64gb',
    description:
      'Samsung Galaxy A07s 4GB/64GB (4G): màn hình PLS LCD 6.7 inch HD+ 90Hz, chip MediaTek Helio G99+, camera chính 50MP, pin 5000 mAh, kháng bụi và nước IP54, có jack tai nghe 3.5mm.',
    ram_gb: 4,
    storage_gb: 64,
    screen_size_inch: 6.7,
    battery_mah: 5000,
    has_5g: false,
    colors: ['Đen Bóng Đêm', 'Xanh Ngọc Bích', 'Tím Ngân Hà'],
    images: [],
    key_specs: {
      screen: '6.7" PLS LCD HD+, 90Hz',
      chip: 'MediaTek Helio G99+',
      ram: '4GB',
      storage: '64GB',
      camera: '50MP + 2MP; trước 8MP',
      battery: '5000 mAh, sạc nhanh 25W',
    },
    specifications: {
      availability: {
        status: 'Available. Vietnam retail release 09/2026 (4GB/64GB)',
      },
      design: {
        dimensions: '167.4 x 77.4 x 7.6 mm',
        weight_g: 188,
        resistance: 'IP54 (dust and 360° water spray)',
        biometrics: 'Fingerprint sensor',
        colors: ['Đen Bóng Đêm', 'Xanh Ngọc Bích', 'Tím Ngân Hà'],
      },
      display: {
        size_inch: 6.7,
        type: 'PLS LCD, 16M colors',
        resolution: '720 x 1600 (HD+)',
        refresh_rate_hz: 90,
      },
      hardware: {
        chipset: 'MediaTek Helio G99+ (6 nm)',
        cpu: 'Octa-core, 2.2 GHz, 2 GHz',
        ram_gb: 4,
        storage_gb: 64,
        storage_expansion: 'MicroSD up to 2TB (dedicated slot)',
        os: 'Android, up to 6 OS upgrades; security updates until 31 August 2032',
      },
      battery: {
        capacity_mah: 5000,
        type: '5000 mAh (typical), non-removable',
        charging: '25W wired',
        fast_charging_w: 25,
      },
      camera: {
        rear_setup: 'Dual camera',
        main_camera: '50 MP, f/1.8, autofocus, no OIS',
        second_camera: '2 MP, f/2.4',
        flash: 'Yes',
        video_recording: 'FHD (1920 x 1080)@30fps; slow motion 120fps @HD',
        front_camera: '8 MP, f/2.0, no autofocus, no OIS',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: '802.11a/b/g/n/ac 2.4GHz+5GHz, VHT80; Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0',
        sensors: 'Accelerometer, fingerprint, ambient light, proximity',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        other: 'SmartThings supported; Samsung DeX not supported',
      },
      cellular: {
        has_5g: false,
        bands_4g: 'FDD B1, B3, B5, B7, B8, B20, B28; TDD B38, B40, B41',
        bands_3g: 'B1(2100), B5(850), B8(900)',
        bands_2g: 'GSM850, GSM900, DCS1800',
        technology: '2G GSM, 3G WCDMA, 4G LTE FDD, 4G LTE TDD',
        sim_type: 'Dual SIM, Nano-SIM (4FF); SIM 1 + SIM 2 + MicroSD',
      },
      multimedia: {
        headphone_jack_35mm: true,
        audio_features:
          '3.5mm stereo jack; playback MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI',
      },
      regulatory: {
        certifications:
          'Samsung Vietnam SKUs SM-A077FZKDXXV (Đen) and SM-A077FLVDXXV (Tím), 4GB/64GB',
      },
    },
    sources: {
      availability: F_TGDD_A07S,
      design: F_VN_A07S,
      'design.resistance': F_VN_A07S,
      display: F_VN_A07S,
      'display.refresh_rate_hz': F_VN_A07S,
      hardware: F_VN_A07S,
      'hardware.chipset': F_SS_A07S_ID_NEWS,
      battery: F_VN_A07S,
      'battery.charging': F_SS_A07S_ID_NEWS,
      'battery.fast_charging_w': F_SS_A07S_ID_NEWS,
      camera: F_VN_A07S,
      connectivity: F_VN_A07S,
      cellular: F_VN_A07S,
      multimedia: F_VN_A07S,
      regulatory: F_VN_A07S,
    },
    aliases: [
      'Samsung Galaxy A07s 4GB/64GB',
      'Điện thoại Samsung Galaxy A07s 64GB',
      'Samsung Galaxy A07s 4G 64GB',
    ],
  },
];

/**
 * Wave 2 sourced Honor smartphone seeds (DOS/Rate#2044): 600s 5G, 600, X9d, X8d.
 *
 * Sources, fetched 2026-11 (HONOR Vietnam spec page first, GSMArena second):
 * - HONOR Vietnam `/vn/phones/<model>/spec/` pages carry the values in `data-value`
 *   attributes: dimensions, weight, display, CPU/GPU, OS, memory options, cameras, battery,
 *   IP rating, network standards, SIM, Wi-Fi, Bluetooth, sensors, audio.
 * - GSMArena states the launch dates, display refresh rate and ppi, chipset process, band
 *   lists, storage expansion, 3.5 mm jack and reverse charging.
 *
 * Left out because no fetched page states them for the Vietnam variant:
 * - `hardware.ram_gb` and `key_specs.ram` for Honor 600 (8GB and 12GB both sold with 256GB on
 *   the Vietnam page) and X9d (8GB and 12GB both sold with 256GB); `ram_gb` is null.
 * - X8d `connectivity.bluetooth` (Vietnam page: 5.0 on LNA-LX2, 5.1 on LNA-LX3) and
 *   `connectivity.nfc` (Vietnam page states it for LNA-LX2 only).
 * - Display protection of the 600s and 600 (no fetched page states it).
 * - Prices, listings, ratings and images.
 *
 * 4G/5G: all four are single-network models in Vietnam (600s 5G, 600 5G, X9d 5G, X8d 4G only,
 * Snapdragon 6s 4G Gen 2), so none needs a `-5g` key split.
 */

const H_VN_600S = 'https://www.honor.com/vn/phones/honor-600s-5g/spec/';
const H_GSM_600S = 'https://www.gsmarena.com/honor_600s_5g-15047.php';
const H_VN_600 = 'https://www.honor.com/vn/phones/honor-600/spec/';
const H_GSM_600 = 'https://www.gsmarena.com/honor_600_5g-14605.php';
const H_VN_X9D = 'https://www.honor.com/vn/phones/honor-x9d/spec/';
const H_GSM_X9D = 'https://www.gsmarena.com/honor_x9d_5g-14176.php';
const H_VN_X8D = 'https://www.honor.com/vn/phones/honor-x8d/spec/';
const H_GSM_X8D = 'https://www.gsmarena.com/honor_x8d-14351.php';
/** HONOR Vietnam 600S 5G overview page (colour names); the spec page shows swatches only. */
const H_VN_600S_PAGE = 'https://www.honor.com/vn/phones/honor-600s-5g/';

const SEEDS_HONOR: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'Honor',
    model: '600s',
    variant_name: '128GB',
    model_key: 'honor:600s:128gb',
    name: 'Honor 600s 128GB',
    slug: 'honor-600s-128gb',
    description:
      'HONOR 600S 5G 6GB/128GB: man hinh TFT LCD 6.87 inch 120Hz, chip Snapdragon 4 Gen 4 (4 nm), camera chinh 50MP, camera truoc 5MP, pin 8100 mAh sac nhanh 45W HONOR SuperCharge, ho tro 5G, IP68/IP69/IP69K.',
    ram_gb: 6,
    storage_gb: 128,
    screen_size_inch: 6.87,
    battery_mah: 8100,
    has_5g: true,
    colors: ['Tím Thạch Anh', 'Vàng Ánh Kim', 'Đen Thiên Hà'],
    images: [],
    key_specs: {
      screen: '6.87" TFT LCD HD+ (720 x 1592), 120Hz, 1020 nit',
      chip: 'Qualcomm Snapdragon 4 Gen 4 (4 nm)',
      ram: '6GB',
      storage: '128GB',
      camera: 'Sau 50MP; truoc 5MP',
      battery: '8100 mAh, sac nhanh 45W',
    },
    specifications: {
      availability: {
        announced: '2026, September 21',
        status: 'Available. Released 2026, October 01',
      },
      design: {
        dimensions: '168.3 x 78.54 x 8.30 mm',
        weight_g: 216.5,
        resistance: 'IP68/IP69/IP69K',
        biometrics: 'Fingerprint sensor, face recognition',
        colors: ['Tím Thạch Anh', 'Vàng Ánh Kim', 'Đen Thiên Hà'],
      },
      display: {
        size_inch: 6.87,
        type: 'TFT LCD, 16.7M colors, 85% NTSC, 860 nits (typ), 1020 nits (HBM)',
        resolution: '720 x 1592 pixels',
        refresh_rate_hz: 120,
        ppi: 254,
      },
      hardware: {
        chipset: 'Qualcomm SM4450-AF Snapdragon 4 Gen 4 (4 nm)',
        cpu: 'Octa-core (2x2.3 GHz Cortex-A78 & 6x1.95 GHz Cortex-A55)',
        gpu: 'Adreno 613',
        ram_gb: 6,
        storage_gb: 128,
        storage_expansion: 'No',
        os: 'Android 16, MagicOS 10',
      },
      battery: {
        capacity_mah: 8100,
        type: 'Li-Po 8100 mAh (typical), 7900 mAh (rated)',
        charging: '45W HONOR SuperCharge',
        fast_charging_w: 45,
        reverse_charging: '7.5W wired reverse charging',
      },
      camera: {
        rear_setup: 'Dual camera (main camera + auxiliary lens)',
        main_camera: '50 MP, f/1.8',
        second_camera: 'Auxiliary lens, f/3.0',
        flash: 'Single rear LED flash',
        video_recording: '1080p',
        front_camera: '5 MP, f/2.2; 1080p@30fps',
      },
      connectivity: {
        bluetooth: '5.1',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac, 2.4GHz and 5GHz, WLAN hotspot, WLAN Direct',
        usb: 'USB Type-C 2.0, OTG',
        sensors: 'Gravity, fingerprint, compass, accelerometer, ambient light, proximity',
        location: 'BeiDou (B1I+B1C), GPS (L1), GLONASS (G1), Galileo (E1), A-GNSS',
        nfc: true,
      },
      cellular: {
        has_5g: true,
        bands_5g: 'SA/NSA',
        bands_4g: 'LTE FDD / LTE TDD',
        bands_3g: 'HSDPA 850 / 900 / 1900 / 2100',
        bands_2g: 'GSM 850 / 900 / 1800 / 1900',
        technology: 'GSM / WCDMA / LTE / 5G NR',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Dual Nano-SIM',
      },
      multimedia: {
        loudspeaker: 'Stereo speakers',
        headphone_jack_35mm: false,
        audio_features: 'HONOR Sound 7.3',
      },
      regulatory: {
        certifications: 'IP68/IP69/IP69K (HONOR Vietnam official spec)',
      },
    },
    sources: {
      availability: H_GSM_600S,
      design: H_VN_600S,
      'design.colors': H_VN_600S_PAGE,
      display: H_VN_600S,
      'display.refresh_rate_hz': H_GSM_600S,
      'display.ppi': H_GSM_600S,
      hardware: H_VN_600S,
      'hardware.chipset': H_GSM_600S,
      'hardware.cpu': H_GSM_600S,
      'hardware.storage_expansion': H_GSM_600S,
      battery: H_VN_600S,
      'battery.reverse_charging': H_GSM_600S,
      camera: H_VN_600S,
      connectivity: H_VN_600S,
      cellular: H_VN_600S,
      'cellular.bands_5g': H_GSM_600S,
      'cellular.bands_4g': H_GSM_600S,
      'cellular.bands_3g': H_GSM_600S,
      'cellular.bands_2g': H_GSM_600S,
      'cellular.data_speed': H_GSM_600S,
      multimedia: H_VN_600S,
      'multimedia.headphone_jack_35mm': H_GSM_600S,
      regulatory: H_VN_600S,
    },
    aliases: [
      'HONOR 600S 5G 6GB/128GB',
      'Điện thoại HONOR 600S 5G 128GB',
      'HONOR 600s 6GB 128GB Chính hãng',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Honor',
    model: '600',
    variant_name: '256GB',
    model_key: 'honor:600:256gb',
    name: 'Honor 600 256GB',
    slug: 'honor-600-256gb',
    description:
      'HONOR 600 5G 256GB: man hinh AMOLED 6.57 inch 120Hz, chip Snapdragon 7 Gen 4 (4 nm), camera chinh 200MP OIS + 12MP goc sieu rong, camera truoc 50MP, pin 7000 mAh sac nhanh 80W HONOR SuperCharge, ho tro 5G, IP68/IP69/IP69K.',
    ram_gb: null,
    storage_gb: 256,
    screen_size_inch: 6.57,
    battery_mah: 7000,
    has_5g: true,
    colors: ['Cam Hoàng Kim', 'Đen Huyền Bí', 'Trắng Ánh Kim'],
    images: [],
    key_specs: {
      screen: '6.57" AMOLED (1264 x 2728), 120Hz',
      chip: 'Qualcomm Snapdragon 7 Gen 4 (4 nm)',
      storage: '256GB',
      camera: 'Sau 200MP OIS + 12MP goc sieu rong; truoc 50MP',
      battery: '7000 mAh, sac nhanh 80W',
    },
    specifications: {
      availability: {
        announced: '2026, April 22',
        status: 'Available. Released 2026, May 18',
      },
      design: {
        dimensions: '156.0 x 74.7 x 7.8 mm',
        weight_g: 190,
        resistance: 'IP68/IP69/IP69K',
        biometrics: 'Fingerprint sensor, 2D face unlock',
        colors: ['Cam Hoàng Kim', 'Đen Huyền Bí', 'Trắng Ánh Kim'],
      },
      display: {
        size_inch: 6.57,
        type: 'AMOLED, 1.07B colors',
        resolution: '1264 x 2728 pixels',
        refresh_rate_hz: 120,
        ppi: 458,
      },
      hardware: {
        chipset: 'Qualcomm SM7750-AB Snapdragon 7 Gen 4 (4 nm)',
        cpu: 'Octa-core (1x2.8 GHz Cortex-720 & 4x2.4 GHz Cortex-720 & 3x1.8 GHz Cortex-520)',
        gpu: 'Adreno 722',
        storage_gb: 256,
        storage_expansion: 'No',
        os: 'Android 16, MagicOS 10',
      },
      battery: {
        capacity_mah: 7000,
        type: 'Li-Po 7000 mAh (typical)',
        charging: '80W HONOR SuperCharge',
        fast_charging_w: 80,
        reverse_charging: '27W wired reverse charging',
      },
      camera: {
        rear_setup: 'Dual camera',
        main_camera: '200 MP, f/1.9, AF, OIS',
        second_camera: '12 MP, AF (ultrawide)',
        flash: 'LED flash',
        video_recording: 'Up to 3840 x 2160 pixels',
        front_camera: '50 MP, f/2.0; video up to 3840 x 2160 pixels',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/ax, 2x2 MIMO, 2.4GHz and 5GHz, Wi-Fi hotspot, Wi-Fi Direct',
        usb: 'USB Type-C 2.0, OTG',
        sensors:
          'Infrared, ambient light, digital compass, gravity, fingerprint, gyroscope, color temperature, proximity (ultrasonic)',
        location: 'GPS, AGPS, GLONASS, BeiDou, Galileo, QZSS, NavIC',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'SA/NSA',
        bands_4g: 'LTE TDD / LTE FDD',
        bands_3g: 'HSDPA 800 / 850 / 900 / 1700(AWS) / 1900 / 2100',
        bands_2g: 'GSM 850 / 900 / 1800 / 1900',
        technology: 'GSM / WCDMA / LTE / 5G NR',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Nano-SIM; Nano-SIM / eSIM (per HONOR Vietnam spec)',
      },
      multimedia: {
        loudspeaker: 'Stereo speakers',
        headphone_jack_35mm: false,
        audio_features: 'HONOR Sound',
      },
      regulatory: {
        certifications: 'IP68/IP69/IP69K (HONOR Vietnam official spec)',
      },
    },
    sources: {
      availability: H_GSM_600,
      design: H_VN_600,
      display: H_VN_600,
      'display.refresh_rate_hz': H_GSM_600,
      'display.ppi': H_GSM_600,
      hardware: H_VN_600,
      'hardware.chipset': H_GSM_600,
      'hardware.cpu': H_GSM_600,
      'hardware.storage_expansion': H_GSM_600,
      battery: H_VN_600,
      'battery.reverse_charging': H_GSM_600,
      camera: H_VN_600,
      'camera.main_camera': H_GSM_600,
      'camera.flash': H_GSM_600,
      connectivity: H_VN_600,
      'connectivity.location': H_VN_600,
      cellular: H_VN_600,
      'cellular.bands_5g': H_GSM_600,
      'cellular.bands_4g': H_GSM_600,
      'cellular.bands_3g': H_GSM_600,
      'cellular.bands_2g': H_GSM_600,
      'cellular.data_speed': H_GSM_600,
      multimedia: H_VN_600,
      'multimedia.headphone_jack_35mm': H_GSM_600,
      regulatory: H_VN_600,
    },
    aliases: ['HONOR 600 5G 8GB/256GB', 'HONOR 600 5G 12GB/256GB', 'Điện thoại HONOR 600 256GB'],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Honor',
    model: 'X9d',
    variant_name: '256GB',
    model_key: 'honor:x9d:256gb',
    name: 'Honor X9d 256GB',
    slug: 'honor-x9d-256gb',
    description:
      'HONOR X9d 5G 256GB: man hinh AMOLED 6.79 inch 120Hz, chip Snapdragon 6 Gen 4 (4 nm), camera chinh 108MP OIS + 5MP goc rong, camera truoc 16MP, pin 8300 mAh sac nhanh 66W, ho tro 5G, IP66/IP68/IP69/IP69K.',
    ram_gb: null,
    storage_gb: 256,
    screen_size_inch: 6.79,
    battery_mah: 8300,
    has_5g: true,
    colors: ['Đỏ Đôn Hoàng', 'Đen Bóng Đêm', 'Vàng Bình Minh'],
    images: [],
    key_specs: {
      screen: '6.79" AMOLED (1200 x 2640), 120Hz, 1800 nit',
      chip: 'Qualcomm Snapdragon 6 Gen 4 (4 nm)',
      storage: '256GB',
      camera: 'Sau 108MP OIS + 5MP goc rong; truoc 16MP',
      battery: '8300 mAh, sac nhanh 66W',
    },
    specifications: {
      availability: {
        announced: '2025, September 24',
        status: 'Available. Released 2025, October 09',
      },
      design: {
        dimensions: '161.9 x 76.1 x 7.76 mm',
        weight_g: 193,
        resistance: 'IP66, IP68, IP69, IP69K',
        biometrics: 'Fingerprint sensor, face recognition',
        colors: ['Đỏ Đôn Hoàng', 'Đen Bóng Đêm', 'Vàng Bình Minh'],
      },
      display: {
        size_inch: 6.79,
        type: 'AMOLED, 1.07B colors, 100% DCI-P3, 3840Hz PWM dimming, 800 nits (typ), 1800 nits (HBM), 6000 nits (APL)',
        resolution: '1200 x 2640 pixels',
        refresh_rate_hz: 120,
        ppi: 427,
        protection: 'Aluminosilicate glass',
      },
      hardware: {
        chipset: 'Qualcomm Snapdragon 6 Gen 4 (4 nm)',
        cpu: 'Octa-core (1x2.3 GHz Cortex-A720 & 3x2.2 GHz Cortex-A720 & 4x1.8 GHz Cortex-A520)',
        gpu: 'Adreno A810',
        storage_gb: 256,
        storage_expansion: 'No',
        os: 'MagicOS 9.0 (Android 15)',
      },
      battery: {
        capacity_mah: 8300,
        type: 'Li-Po 8300 mAh (typical)',
        charging: '66W wired charging',
        fast_charging_w: 66,
        reverse_charging: '7.5W wired reverse charging',
      },
      camera: {
        rear_setup: 'Dual camera',
        main_camera: '108 MP, f/1.75, OIS',
        second_camera: '5 MP, f/2.2 (wide-angle)',
        flash: 'Single rear LED flash',
        video_recording: '4K (up to 3840 x 2160 pixels)',
        front_camera: '16 MP, f/2.45; 1080p video (up to 2520 x 1080)',
      },
      connectivity: {
        bluetooth: '5.2',
        wlan: 'Wi-Fi 6 (802.11 ax) and 802.11 a/b/g/n/ac, 2.4GHz and 5GHz, Wi-Fi Direct, Wi-Fi hotspot',
        usb: 'USB Type-C 2.0, OTG',
        sensors:
          'Gravity, fingerprint, gyroscope, compass, accelerometer, ambient light, proximity',
        location: 'GPS, AGPS, GLONASS, BeiDou, Galileo',
        nfc: true,
      },
      cellular: {
        has_5g: true,
        bands_5g: 'SA/NSA',
        bands_4g: 'LTE FDD / LTE TDD',
        bands_3g: 'HSDPA 850 / 900 / 1700(AWS) / 1900 / 2100',
        bands_2g: 'GSM 850 / 900 / 1800 / 1900',
        technology: 'GSM / WCDMA / LTE / 5G NR',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Dual Nano-SIM',
      },
      multimedia: {
        loudspeaker: 'Stereo speakers',
        headphone_jack_35mm: false,
        audio_features: 'HONOR Sound 7.3',
      },
      regulatory: {
        certifications: 'IP66, IP68, IP69, IP69K (HONOR Vietnam official spec)',
      },
    },
    sources: {
      availability: H_GSM_X9D,
      design: H_VN_X9D,
      display: H_VN_X9D,
      'display.refresh_rate_hz': H_GSM_X9D,
      'display.ppi': H_GSM_X9D,
      hardware: H_VN_X9D,
      'hardware.chipset': H_GSM_X9D,
      'hardware.storage_expansion': H_GSM_X9D,
      battery: H_VN_X9D,
      'battery.reverse_charging': H_GSM_X9D,
      camera: H_VN_X9D,
      connectivity: H_VN_X9D,
      cellular: H_VN_X9D,
      'cellular.bands_5g': H_GSM_X9D,
      'cellular.bands_4g': H_GSM_X9D,
      'cellular.bands_3g': H_GSM_X9D,
      'cellular.bands_2g': H_GSM_X9D,
      'cellular.data_speed': H_GSM_X9D,
      multimedia: H_VN_X9D,
      'multimedia.headphone_jack_35mm': H_GSM_X9D,
      regulatory: H_VN_X9D,
    },
    aliases: ['HONOR X9d 12GB/256GB', 'HONOR X9d 5G 8GB/256GB', 'Điện thoại HONOR X9d 256GB'],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Honor',
    model: 'X8d',
    variant_name: '128GB',
    model_key: 'honor:x8d:128gb',
    name: 'Honor X8d 128GB',
    slug: 'honor-x8d-128gb',
    description:
      'HONOR X8d 4G 8GB/128GB: man hinh AMOLED 6.77 inch 120Hz, chip Snapdragon 6s 4G Gen 2, camera chinh 108MP + 5MP goc rong, camera truoc 16MP, pin 7000 mAh sac nhanh 45W HONOR SuperCharge, IP65.',
    ram_gb: 8,
    storage_gb: 128,
    screen_size_inch: 6.77,
    battery_mah: 7000,
    has_5g: false,
    colors: ['Xanh Thiên Vân', 'Xám Nguyệt Quang', 'Đen Huyền Bí'],
    images: [],
    key_specs: {
      screen: '6.77" AMOLED FHD+ (1080 x 2392), 120Hz, 1300 nit',
      chip: 'Qualcomm Snapdragon 6s 4G Gen 2',
      ram: '8GB',
      storage: '128GB',
      camera: 'Sau 108MP + 5MP goc rong; truoc 16MP',
      battery: '7000 mAh, sac nhanh 45W',
    },
    specifications: {
      availability: {
        announced: '2025, December',
        status: 'Available. Released 2025, December',
      },
      design: {
        dimensions: '162.9 x 76.31 x 7.5 mm',
        weight_g: 188,
        resistance: 'IP65',
        biometrics: 'Fingerprint sensor, 2D face recognition',
        colors: ['Xanh Thiên Vân', 'Xám Nguyệt Quang', 'Đen Huyền Bí'],
      },
      display: {
        size_inch: 6.77,
        type: 'AMOLED, 1.07B colors, 3840Hz PWM dimming, 800 nits (typ), 1300 nits (HBM), 3000 nits (APL)',
        resolution: '1080 x 2392 pixels',
        refresh_rate_hz: 120,
        ppi: 388,
        protection: 'Aluminosilicate glass',
      },
      hardware: {
        chipset: 'Qualcomm SM6225-AF Snapdragon 6s 4G Gen 2',
        cpu: 'Octa-core (4x2.9 GHz Cortex-A73 & 4x1.9 GHz Cortex-A53)',
        gpu: 'Adreno 610',
        ram_gb: 8,
        storage_gb: 128,
        storage_expansion: 'microSDXC',
        os: 'MagicOS 10 (Android 16)',
      },
      battery: {
        capacity_mah: 7000,
        type: 'Li-Po 7000 mAh (typical), 6800 mAh (rated)',
        charging: '45W HONOR SuperCharge',
        fast_charging_w: 45,
        reverse_charging: '6W wired reverse charging',
      },
      camera: {
        rear_setup: 'Dual camera',
        main_camera: '108 MP, f/1.75',
        second_camera: '5 MP, f/2.2 (wide-angle and depth)',
        flash: 'Single rear LED flash',
        video_recording: '1080p (up to 1920 x 1080)',
        front_camera: '16 MP, f/2.45; 1080p video',
      },
      connectivity: {
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac, 2.4GHz and 5GHz, WLAN hotspot, WLAN Direct',
        usb: 'USB Type-C 2.0, OTG',
        sensors: 'Gravity, fingerprint, compass, ambient light, proximity (ultrasonic)',
        location: 'GPS, AGPS, GLONASS, BeiDou, Galileo',
      },
      cellular: {
        has_5g: false,
        bands_4g: 'LTE FDD / LTE TDD',
        bands_3g: 'HSDPA 850 / 900 / 1900 / 2100',
        bands_2g: 'GSM 850 / 900 / 1800 / 1900',
        technology: 'GSM / WCDMA / LTE',
        data_speed: 'HSPA, LTE',
        sim_type: 'Dual Nano-SIM',
      },
      multimedia: {
        loudspeaker: 'Stereo speakers',
        headphone_jack_35mm: false,
        audio_features: 'HONOR Sound',
      },
      regulatory: {
        certifications: 'IP65 (HONOR Vietnam official spec)',
      },
    },
    sources: {
      availability: H_GSM_X8D,
      design: H_VN_X8D,
      display: H_VN_X8D,
      'display.refresh_rate_hz': H_GSM_X8D,
      'display.ppi': H_GSM_X8D,
      hardware: H_VN_X8D,
      'hardware.chipset': H_GSM_X8D,
      'hardware.storage_expansion': H_GSM_X8D,
      battery: H_VN_X8D,
      'battery.reverse_charging': H_GSM_X8D,
      camera: H_VN_X8D,
      connectivity: H_VN_X8D,
      cellular: H_VN_X8D,
      'cellular.bands_4g': H_GSM_X8D,
      'cellular.bands_3g': H_GSM_X8D,
      'cellular.bands_2g': H_GSM_X8D,
      'cellular.data_speed': H_GSM_X8D,
      multimedia: H_VN_X8D,
      'multimedia.headphone_jack_35mm': H_GSM_X8D,
      regulatory: H_VN_X8D,
    },
    aliases: ['HONOR X8d 8GB/128GB', 'Điện thoại HONOR X8d 128GB', 'HONOR X8d 4G 128GB'],
  },
];

const OX_VN_A7PRO_SPEC = 'https://www.oppo.com/vn/smartphones/series-a/a7-pro-5g/specs/';
const OX_VN_A7PRO = 'https://www.oppo.com/vn/smartphones/series-a/a7-pro-5g/';
const OX_GSM_A7PRO = 'https://www.gsmarena.com/oppo_a7_pro_5g-14928.php';

const OX_VN_RENO16F_SPEC = 'https://www.oppo.com/vn/smartphones/series-reno/reno16-f/specs/';
const OX_VN_RENO16F = 'https://www.oppo.com/vn/smartphones/series-reno/reno16-f/';
const OX_GSM_RENO16F = 'https://www.gsmarena.com/oppo_reno16_f_5g-14751.php';

const OX_VN_REDMI_A7 = 'https://www.mi.com/vn/product/redmi-a7/specs/';
const OX_GSM_REDMI_A7 = 'https://www.gsmarena.com/xiaomi_redmi_a7-14623.php';

const OX_VN_NOTE_17_PRO = 'https://www.mi.com/vn/product/redmi-note-17-pro-5g/specs/';
const OX_GSM_NOTE_17_PRO = 'https://www.gsmarena.com/xiaomi_redmi_note_17_pro_5g-14844.php';

/**
 * Wave 2 sourced seeds (DOS/Rate#2044) for four OPPO / Xiaomi phones, Vietnam market,
 * researched on 2026-11-30. Spec-only like every seed: no listing, price, merchant or review,
 * and no `images`. Each spec group cites the manufacturer's Vietnam page first (oppo.com/vn,
 * mi.com/vn); GSMArena is cited only for the fields the Vietnam pages do not state (launch
 * dates, build materials, loudspeaker, headphone jack, USB standard, NFC of the Redmi A7,
 * flash, GPU, charging of the Redmi A7).
 *
 * oppo:a7-pro:256gb: the OPPO Vietnam spec page sells 6GB+256GB, 8GB+128GB and 8GB+256GB,
 *   so the 256GB key has two RAM sizes: `ram_gb` is null and `ram` is omitted. OPPO Vietnam
 *   lists only "OPPO A7 Pro 5G" (no 4G version on oppo.com/vn or GSMArena), so the key is 5G.
 *   Colors: the Vietnam page writes "Xanh Sóng Biển" and "Titan Ánh Kim"; a third swatch,
 *   "Bloom Pink", is named in English only and is left out. Battery 8000 mAh is the typical
 *   capacity (rated 7820 mAh). GSMArena lists a 7400 mAh / 80W EU version that is not the
 *   Vietnam one.
 * oppo:reno16-f:256gb: 8GB+256GB is the only 256GB option on oppo.com/vn (GSMArena also lists
 *   a 12GB version that is not sold in Vietnam). OPPO Vietnam lists only "OPPO Reno16 F 5G"
 *   (no 4G version). Battery 7000 mAh with 80W is the spec page's figure (OPPO's page and
 *   GSMArena also mention a 6500 mAh / 45W version for other markets).
 * xiaomi:redmi-a7:64gb: mi.com/vn lists the single 3GB+64GB version, LTE only (no 5G).
 * xiaomi:redmi-note-17-pro:256gb: mi.com/vn lists 6GB+256GB, 8GB+256GB and 12GB+256GB, so
 *   `ram_gb` is null and `ram` is omitted. Xiaomi sells only the 5G Pro in Vietnam (no
 *   "Redmi Note 17 Pro" 4G page on mi.com/vn or mi.com/global).
 *
 * Left out because no fetched page states them: prices, SAR, FCC ID, flash and loudspeaker
 * where only a sibling or another market states them, the Vietnamese model number of the
 * Redmi A7 and Note 17 Pro, the frame/back materials of the Redmi A7 and Note 17 Pro frame,
 * and the Reno16 F / A7 Pro IP rating beyond what OPPO Vietnam writes.
 */
const SEEDS_OPPO_XIAOMI: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'OPPO',
    model: 'A7 Pro',
    variant_name: '256GB',
    model_key: 'oppo:a7-pro:256gb',
    name: 'OPPO A7 Pro 256GB',
    slug: 'oppo-a7-pro-256gb',
    description:
      'OPPO A7 Pro 5G (CPH2931): màn hình AMOLED 6.57 inch FHD+ 120Hz, chip MediaTek Dimensity 6360 MAX, camera chính 50MP, camera selfie góc siêu rộng 50MP, pin 8000 mAh, sạc 45W SUPERVOOC, kháng nước bụi IP69K.',
    ram_gb: null,
    storage_gb: 256,
    screen_size_inch: 6.57,
    battery_mah: 8000,
    has_5g: true,
    colors: ['Xanh Sóng Biển', 'Titan Ánh Kim'],
    images: [],
    key_specs: {
      screen: '6.57" AMOLED, 2372 x 1080, 120Hz, 1400 nit (HBM)',
      chip: 'MediaTek Dimensity 6360 MAX',
      storage: '256GB',
      camera: 'Sau 50MP + 2MP đơn sắc; trước 50MP',
      battery: '8000 mAh, sạc 45W SUPERVOOC',
    },
    specifications: {
      availability: {
        announced: '2026, September 08',
        status: 'Available. Released 2026, September 11',
      },
      design: {
        dimensions: '159.08 x 75.81 x 8.80 mm',
        weight_g: 205,
        materials: 'Glass front, plastic frame, plastic back',
        resistance: 'IP69K; OPPO Vietnam: lab-tested to IP66, IP68, IP69 and IP69K',
        biometrics: 'Under-display optical fingerprint sensor, face recognition',
        colors: ['Xanh Sóng Biển', 'Titan Ánh Kim'],
      },
      display: {
        size_inch: 6.57,
        type: 'Flexible AMOLED, adaptive 60/90/120Hz, 10-bit (1.07 billion colours), 800 nits typical, 1400 nits HBM',
        resolution: '2372 x 1080 pixels (FHD+), 397 PPI',
        refresh_rate_hz: 120,
        ppi: 397,
        protection: 'Crystal Guard glass',
        features:
          '100% DCI-P3 (standard mode), 100% sRGB (natural mode), touch sampling up to 240Hz (default 120Hz, 1000Hz instant), 92.8% screen-to-body ratio',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 6360 MAX',
        cpu: '8-core',
        gpu: 'ARM Mali-G57 MC2 @ 1072 MHz',
        storage_gb: 256,
        storage_expansion: 'microSD supported (LPDDR4X RAM, UFS 2.2 storage)',
        os: 'ColorOS 16.0',
      },
      battery: {
        capacity_mah: 8000,
        type: '8000 mAh / 31.36 Wh (tiêu chuẩn); 7820 mAh / 30.66 Wh (định mức)',
        charging:
          'Wired up to 45W SUPERVOOC and 45W UFCS (compatible with SUPERVOOC 33W and below, PPS 45W, PD 13.5W)',
        fast_charging_w: 45,
        reverse_charging: 'Wired reverse charging up to 5V/2A (needs USB-OTG and a C-to-C cable)',
      },
      camera: {
        rear_setup: 'Dual (50MP wide, 2MP monochrome)',
        main_camera: '50 MP wide, f/1.9, 79° FOV, 5P lens, autofocus',
        second_camera: '2 MP monochrome, f/2.4, 89° FOV, 3P lens',
        video_recording:
          'Rear: 1080p at 60/30fps, 720p at 60/30fps, 2.5K at 30fps (via OTA update), 720p slow-motion at 120fps, digital zoom up to 10x',
        front_camera:
          '50 MP ultra-wide, f/2.1, 100° FOV, 5P lens, autofocus; 1080p at 30fps, 2.5K at 30fps (via OTA update)',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Wi-Fi 5 (802.11ac), 802.11a/b/g/n, Wi-Fi Display, WLAN tethering',
        usb: 'USB Type-C, OTG',
        nfc: true,
        location:
          'BeiDou, GPS, GLONASS, Galileo, QZSS; A-GNSS, WLAN and mobile network positioning',
        sensors:
          'Proximity, ambient light, electronic compass, accelerometer, gyroscope, under-display optical fingerprint',
        other: 'Infrared port',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'n1/n2/n3/n5/n7/n8/n12/n20/n26/n28/n38/n40/n41/n48/n66/n71/n77/n78',
        bands_4g: 'FDD 1/2/3/4/5/7/8/12/13/17/18/19/20/26/28/66/71; TDD 38/39/40/41/42/48',
        bands_3g: 'WCDMA 1/2/4/5/6/8/19',
        bands_2g: 'GSM 850/900/1800/1900MHz',
        technology: 'GSM / WCDMA / LTE / 5G NR',
        sim_type: 'Dual SIM: Nano-SIM and Nano-USIM; eSIM not supported',
      },
      multimedia: {
        loudspeaker: 'Yes',
        headphone_jack_35mm: false,
        audio_features:
          'Bluetooth codecs SBC, AAC, LDAC, aptX, aptX HD; USB-C supports digital headphones only',
      },
      regulatory: {
        certifications:
          'Model number CPH2931 (OPPO Vietnam spec page); MIL-STD-810H drop and impact tested, SGS 16-procedure reliability certification',
      },
    },
    sources: {
      'availability.announced': OX_GSM_A7PRO,
      'availability.status': OX_GSM_A7PRO,
      design: OX_VN_A7PRO_SPEC,
      'design.materials': OX_GSM_A7PRO,
      'design.resistance': OX_VN_A7PRO,
      'design.colors': OX_VN_A7PRO,
      display: OX_VN_A7PRO_SPEC,
      hardware: OX_VN_A7PRO_SPEC,
      battery: OX_VN_A7PRO_SPEC,
      'battery.reverse_charging': OX_VN_A7PRO,
      camera: OX_VN_A7PRO_SPEC,
      connectivity: OX_VN_A7PRO_SPEC,
      'connectivity.other': OX_GSM_A7PRO,
      cellular: OX_VN_A7PRO_SPEC,
      multimedia: OX_VN_A7PRO_SPEC,
      'multimedia.loudspeaker': OX_GSM_A7PRO,
      'multimedia.headphone_jack_35mm': OX_GSM_A7PRO,
      regulatory: OX_VN_A7PRO_SPEC,
      'regulatory.certifications': OX_VN_A7PRO,
    },
    aliases: [
      'OPPO A7 Pro 5G 6GB/256GB',
      'Điện thoại OPPO A7 Pro 256GB',
      'OPPO A7 Pro 5G 8GB/256GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'OPPO',
    model: 'Reno16 F',
    variant_name: '256GB',
    model_key: 'oppo:reno16-f:256gb',
    name: 'OPPO Reno16 F 256GB',
    slug: 'oppo-reno16-f-256gb',
    description:
      'OPPO Reno16 F 5G (CPH2859) 8GB/256GB: màn hình AMOLED 6.57 inch FHD+ 120Hz, chip MediaTek Dimensity 7300-Energy, ba camera sau gồm chính 50MP, tele 50MP zoom quang 3.5x và siêu rộng 8MP, selfie 50MP, pin 7000 mAh, sạc 80W SUPERVOOC.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.57,
    battery_mah: 7000,
    has_5g: true,
    colors: ['Trắng', 'Tím nhạt', 'Tím đen'],
    images: [],
    key_specs: {
      screen: '6.57" AMOLED, 2372 x 1080, 120Hz, 1400 nit (HBM)',
      chip: 'MediaTek Dimensity 7300-Energy',
      ram: '8GB',
      storage: '256GB',
      camera: 'Sau 50MP chính + 50MP tele 3.5x + 8MP siêu rộng; trước 50MP',
      battery: '7000 mAh, sạc 80W SUPERVOOC',
    },
    specifications: {
      availability: {
        announced: '2026, June 25',
        status: 'Available. Released 2026, July 13',
      },
      design: {
        dimensions: '158.16 x 74.93 x 8.58 mm (Trắng); 8.44 mm thick (Tím đen, Tím nhạt)',
        weight_g: 197,
        materials:
          'Thiết kế nguyên khối điêu khắc lạnh, chế tác từ một tấm kính duy nhất từ mặt lưng đến cụm camera',
        build: 'Weight 197 g (Trắng), 195 g (Tím đen, Tím nhạt)',
        resistance: 'IP69K; OPPO Vietnam: lab-tested to IP69K, IP69, IP68 and IP66',
        biometrics: 'Under-display optical fingerprint sensor, face recognition',
        colors: ['Trắng', 'Tím nhạt', 'Tím đen'],
      },
      display: {
        size_inch: 6.57,
        type: 'AMOLED, up to 120Hz, 10-bit (1.07 billion colours), 600 nits typical, 1400 nits HBM',
        resolution: '2372 x 1080 pixels (FHD+), 397 PPI',
        refresh_rate_hz: 120,
        ppi: 397,
        protection: 'Crystal Guard glass',
        features:
          '100% DCI-P3 (standard and natural modes), touch sampling up to 240Hz (default 120Hz), 92.8% screen-to-body ratio',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 7300-Energy',
        cpu: '8-core',
        gpu: 'Arm Mali-G615 @ 1.047 GHz',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'microSD supported (LPDDR4X RAM, UFS 3.1 storage)',
        os: 'ColorOS 16.0',
      },
      battery: {
        capacity_mah: 7000,
        type: '7000 mAh / 27.44 Wh (tiêu chuẩn); 6850 mAh / 26.86 Wh (định mức)',
        charging:
          'Wired up to 80W SUPERVOOC (compatible with SUPERVOOC 67W and below, PPS 55W, PD 13.5W, QC 13.5W)',
        fast_charging_w: 80,
      },
      camera: {
        rear_setup: 'Triple (50MP wide, 50MP telephoto, 8MP ultra-wide)',
        main_camera: '50 MP wide, f/1.8, 79° FOV, 5P lens, autofocus, 2-axis OIS',
        second_camera: '50 MP telephoto, f/2.8, 26° FOV, 4P lens, autofocus, 2-axis OIS',
        third_camera: '8 MP ultra-wide, f/2.2, 116° FOV, 5P lens, autofocus',
        video_recording:
          'Rear: 4K at 30fps, 1080p at 60fps, 720p at 30fps, 4K EIS/OIS at 30fps, slow-motion 1080p at 120fps and 720p at 240fps, optical zoom up to 3.5x, digital up to 10x',
        front_camera:
          '50 MP ultra-wide, f/2.0, 100° FOV, 5P lens, autofocus; 4K at 30fps, 1080p at 30fps',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Wi-Fi 6 (802.11ax), Wi-Fi 5 (802.11ac), 802.11a/b/g/n, Wi-Fi Display, WLAN tethering',
        usb: 'USB Type-C, OTG',
        nfc: true,
        location:
          'BeiDou, GPS, GLONASS, Galileo, QZSS; A-GNSS, WLAN and mobile network positioning',
        sensors:
          'Proximity, ambient light, colour temperature, electronic compass, accelerometer, gyroscope, under-display optical fingerprint',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'n1/n2/n3/n5/n7/n8/n20/n26/n28/n38/n40/n41/n48/n66/n71/n77/n78',
        bands_4g: 'FDD 1/2/3/4/5/7/8/18/19/20/26/28/66/71; TDD 38/39/40/41/42/43/48',
        bands_3g: 'WCDMA 1/2/4/5/8/19',
        bands_2g: 'GSM 850/900/1800/1900MHz',
        technology: 'GSM / WCDMA / LTE / 5G NR',
        sim_type: 'Dual SIM: Nano-SIM and Nano-USIM; eSIM not supported',
      },
      multimedia: {
        loudspeaker: 'Yes',
        headphone_jack_35mm: false,
        audio_features:
          'Bluetooth codecs SBC, AAC, LDAC, aptX, aptX HD; USB-C supports digital headphones only',
      },
      regulatory: {
        certifications: 'Model number CPH2859 (OPPO Vietnam spec page)',
      },
    },
    sources: {
      'availability.announced': OX_GSM_RENO16F,
      'availability.status': OX_GSM_RENO16F,
      design: OX_VN_RENO16F_SPEC,
      'design.materials': OX_VN_RENO16F,
      'design.resistance': OX_VN_RENO16F,
      display: OX_VN_RENO16F_SPEC,
      hardware: OX_VN_RENO16F_SPEC,
      battery: OX_VN_RENO16F_SPEC,
      camera: OX_VN_RENO16F_SPEC,
      connectivity: OX_VN_RENO16F_SPEC,
      cellular: OX_VN_RENO16F_SPEC,
      multimedia: OX_VN_RENO16F_SPEC,
      'multimedia.loudspeaker': OX_GSM_RENO16F,
      'multimedia.headphone_jack_35mm': OX_GSM_RENO16F,
      regulatory: OX_VN_RENO16F_SPEC,
    },
    aliases: [
      'OPPO Reno16 F 5G 8GB/256GB',
      'Điện thoại OPPO Reno16 F 256GB',
      'OPPO Reno16 F (8GB/256GB)',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: 'Redmi A7',
    variant_name: '64GB',
    model_key: 'xiaomi:redmi-a7:64gb',
    name: 'Xiaomi Redmi A7 64GB',
    slug: 'xiaomi-redmi-a7-64gb',
    description:
      'Xiaomi REDMI A7 3GB/64GB (4G): màn hình LCD 6.88 inch 1640 x 720 120Hz, chip UNISOC T7250, camera sau 13MP, camera trước 8MP, pin 5200 mAh, Android 15 (Go Edition).',
    ram_gb: 3,
    storage_gb: 64,
    screen_size_inch: 6.88,
    battery_mah: 5200,
    has_5g: false,
    colors: ['Đen', 'Xanh Mây Trời', 'Tím Phong Lan'],
    images: [],
    key_specs: {
      screen: '6.88" LCD, 1640 x 720, 120Hz, 450 nit',
      chip: 'UNISOC T7250 (12 nm)',
      ram: '3GB',
      storage: '64GB',
      camera: 'Sau 13MP; trước 8MP',
      battery: '5200 mAh (typ)',
    },
    specifications: {
      availability: {
        announced: '2026, April 21',
        status: 'Available. Released 2026, April 24',
      },
      design: {
        dimensions: '171.79 x 77.8 x 8.26 mm',
        weight_g: 193,
        resistance: 'Dust and splash resistant',
        biometrics: 'Side-mounted fingerprint sensor, AI face unlock',
        colors: ['Đen', 'Xanh Mây Trời', 'Tím Phong Lan'],
      },
      display: {
        size_inch: 6.88,
        type: 'LCD, up to 120Hz (supported apps), 450 nits (typ), 8-bit, 1500:1 contrast, 70% NTSC',
        resolution: '1640 x 720 pixels, 260 PPI',
        refresh_rate_hz: 120,
        ppi: 260,
        features:
          'DC dimming; TÜV Rheinland low blue light (hardware solution) and flicker-free certifications',
      },
      hardware: {
        chipset: 'UNISOC T7250 (12 nm)',
        cpu: 'Octa-core: 2x Cortex-A75 @ 1.8GHz + 6x Cortex-A55 @ 1.6GHz',
        gpu: 'Mali-G57',
        ram_gb: 3,
        storage_gb: 64,
        storage_expansion:
          'microSD supported; RAM expandable from 3GB to 6GB using storage (LPDDR4X RAM, eMMC 5.1 storage)',
        os: 'Android 15 (Go Edition)',
      },
      battery: {
        capacity_mah: 5200,
        type: '5200 mAh (typical)',
        charging: '15W wired',
      },
      camera: {
        rear_setup: 'Single camera',
        main_camera: '13 MP, f/2.2, 1/3.06"',
        flash: 'LED flash',
        video_recording: '1080p at 30fps, 720p at 30fps',
        front_camera: '8 MP, f/2.0; 1080p at 30fps, 720p at 30fps',
      },
      connectivity: {
        bluetooth: '5.2',
        wlan: 'Wi-Fi 802.11a/b/g/n/ac, 2.4GHz / 5GHz',
        usb: 'USB Type-C 2.0, OTG',
        nfc: false,
        location: 'BeiDou B1C, GPS L1, Galileo E1, GLONASS G1, A-GPS',
        sensors: 'Virtual proximity, virtual ambient light, accelerometer, electronic compass',
        other: 'FM radio',
      },
      cellular: {
        has_5g: false,
        bands_4g: 'LTE FDD 1/3/5/7/8/20/28; LTE TDD 38/40/41',
        bands_3g: 'WCDMA 1/5/8',
        bands_2g: 'GSM 2/3/5/8',
        technology: 'GSM / WCDMA / LTE',
        data_speed: 'HSPA, LTE',
        sim_type: 'Dual SIM (Nano-SIM + Nano-SIM) with a dedicated microSD slot',
      },
      multimedia: {
        loudspeaker: 'Yes',
        headphone_jack_35mm: true,
      },
      regulatory: {
        certifications:
          'TÜV Rheinland (display): ánh sáng xanh thấp (giải pháp phần cứng), thân thiện với đặc điểm sinh học, không nhấp nháy',
      },
    },
    sources: {
      'availability.announced': OX_GSM_REDMI_A7,
      'availability.status': OX_GSM_REDMI_A7,
      design: OX_VN_REDMI_A7,
      'design.resistance': OX_GSM_REDMI_A7,
      display: OX_VN_REDMI_A7,
      hardware: OX_VN_REDMI_A7,
      battery: OX_VN_REDMI_A7,
      'battery.charging': OX_GSM_REDMI_A7,
      camera: OX_VN_REDMI_A7,
      'camera.flash': OX_GSM_REDMI_A7,
      connectivity: OX_VN_REDMI_A7,
      'connectivity.usb': OX_GSM_REDMI_A7,
      'connectivity.nfc': OX_GSM_REDMI_A7,
      'connectivity.other': OX_GSM_REDMI_A7,
      cellular: OX_VN_REDMI_A7,
      'cellular.data_speed': OX_GSM_REDMI_A7,
      multimedia: OX_VN_REDMI_A7,
      'multimedia.loudspeaker': OX_GSM_REDMI_A7,
      regulatory: OX_VN_REDMI_A7,
    },
    aliases: [
      'Xiaomi Redmi A7 3GB/64GB',
      'Điện thoại Xiaomi Redmi A7 64GB',
      'Xiaomi Redmi A7 (3GB/64GB)',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: 'Redmi Note 17 Pro',
    variant_name: '256GB',
    model_key: 'xiaomi:redmi-note-17-pro:256gb',
    name: 'Xiaomi Redmi Note 17 Pro 256GB',
    slug: 'xiaomi-redmi-note-17-pro-256gb',
    description:
      'Xiaomi REDMI Note 17 Pro 5G 256GB: màn hình AMOLED 6.83 inch 1.5K 120Hz, chip Snapdragon 6s Gen 4 (4 nm), camera chính 50MP OIS và siêu rộng 8MP, camera trước 16MP, pin silicon-carbon 8340 mAh, sạc nhanh HyperCharge 67W, kháng nước bụi IP66/IP68/IP69/IP69K.',
    ram_gb: null,
    storage_gb: 256,
    screen_size_inch: 6.83,
    battery_mah: 8340,
    has_5g: true,
    colors: ['Đen', 'Tím', 'Xanh Trời'],
    images: [],
    key_specs: {
      screen: '6.83" AMOLED, 2772 x 1280, 120Hz, 3500 nit (UHBM)',
      chip: 'Snapdragon 6s Gen 4 (4 nm)',
      storage: '256GB',
      camera: 'Sau 50MP OIS + 8MP siêu rộng; trước 16MP',
      battery: '8340 mAh (typ), sạc HyperCharge 67W',
    },
    specifications: {
      availability: {
        announced: '2026, August 27',
        status: 'Available. Released 2026, August 28',
      },
      design: {
        dimensions: '163.45 x 78.27 x 8.6 mm',
        weight_g: 223,
        resistance: 'IP66/IP68/IP69/IP69K',
        biometrics: 'Under-display fingerprint sensor, AI face unlock',
        colors: ['Đen', 'Tím', 'Xanh Trời'],
      },
      display: {
        size_inch: 6.83,
        type: 'AMOLED, 12-bit, 8000000:1 contrast, DCI-P3, PWM dimming 3840Hz, 1060 nits (typ), 3500 nits (UHBM)',
        resolution: '1.5K (2772 x 1280), 447 PPI',
        refresh_rate_hz: 120,
        ppi: 447,
        protection: 'Corning Gorilla Glass Victus 2',
        features:
          'Touch sampling 240Hz (3200Hz instant in Game Turbo), Wet Touch 2.0, DC dimming, 16000-level auto brightness, TÜV Rheinland low blue light and flicker-free certifications',
      },
      hardware: {
        chipset: 'Snapdragon 6s Gen 4 (4 nm)',
        cpu: 'Octa-core up to 2.4GHz',
        gpu: 'Adreno 710',
        storage_gb: 256,
        storage_expansion: 'No card slot (LPDDR4X RAM, UFS 3.1 storage)',
        os: 'Xiaomi HyperOS 3',
      },
      battery: {
        capacity_mah: 8340,
        type: 'Silicon-carbon 8340 mAh (typical)',
        charging: 'HyperCharge 67W wired, PD3.0 / PD2.0, USB-C, 67W charger in the box',
        fast_charging_w: 67,
        reverse_charging: '22.5W wired reverse charging',
      },
      camera: {
        rear_setup: 'Dual (50MP main with OIS, 8MP ultra-wide)',
        main_camera: '50 MP, f/1.8, 0.64µm, 5P lens, OIS',
        second_camera: '8 MP ultra-wide, f/2.2, 1.12µm',
        flash: 'LED flash',
        video_recording: 'Rear: 1080p at 30fps, 720p at 30fps',
        front_camera: '16 MP, f/2.4, 1µm, 5P lens; 1080p at 30fps, 720p at 30fps',
      },
      connectivity: {
        bluetooth: '5.1',
        wlan: 'Wi-Fi 802.11a/b/g/n/ac, 2.4GHz / 5GHz, Wi-Fi Direct',
        usb: 'USB Type-C 2.0, OTG',
        nfc: true,
        location:
          'GPS L1, GLONASS G1, BDS B1I+B1C, Galileo E1, QZSS L1, A-GPS, sensor-assisted positioning',
        sensors:
          'Ultrasonic proximity, ambient light, accelerometer, electronic compass, gyroscope, IR blaster',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'n1/2/3/5/7/8/12/20/26/28/38/40/41/48/66/77/78',
        bands_4g:
          'LTE FDD B1/B2/B3/B4/B5/B7/B8/B12/B17/B18/B19/B20/B26/B28/B32/B66; LTE TDD B38/B40/B41/B42/B48',
        bands_3g: 'WCDMA B1/B2/B4/B5/B8',
        bands_2g: 'GSM B2/B3/B5/B8',
        technology: 'GSM / WCDMA / LTE / 5G',
        sim_type: 'Dual SIM (nano SIM + nano SIM, or nano SIM + eSIM)',
      },
      multimedia: {
        loudspeaker: 'Dual speakers, 300% volume boost',
        headphone_jack_35mm: false,
        audio_features: 'Dolby Atmos, Hi-Res',
      },
      regulatory: {
        certifications:
          'TÜV Rheinland (display): ánh sáng xanh thấp (giải pháp phần cứng), thân thiện với đặc điểm sinh học, không nhấp nháy',
      },
    },
    sources: {
      'availability.announced': OX_GSM_NOTE_17_PRO,
      'availability.status': OX_GSM_NOTE_17_PRO,
      design: OX_VN_NOTE_17_PRO,
      display: OX_VN_NOTE_17_PRO,
      hardware: OX_VN_NOTE_17_PRO,
      'hardware.gpu': OX_GSM_NOTE_17_PRO,
      'hardware.storage_expansion': OX_GSM_NOTE_17_PRO,
      battery: OX_VN_NOTE_17_PRO,
      camera: OX_VN_NOTE_17_PRO,
      'camera.flash': OX_GSM_NOTE_17_PRO,
      connectivity: OX_VN_NOTE_17_PRO,
      'connectivity.usb': OX_GSM_NOTE_17_PRO,
      cellular: OX_VN_NOTE_17_PRO,
      multimedia: OX_VN_NOTE_17_PRO,
      'multimedia.headphone_jack_35mm': OX_GSM_NOTE_17_PRO,
      regulatory: OX_VN_NOTE_17_PRO,
    },
    aliases: [
      'Xiaomi Redmi Note 17 Pro 5G 8GB/256GB',
      'Điện thoại Xiaomi Redmi Note 17 Pro 5G 256GB',
      'Xiaomi Redmi Note 17 Pro 5G 6GB/256GB',
    ],
  },
];

/**
 * Wave 2 sourced smartphone seeds (DOS/Rate#2044): census models sold on at least 2 chains
 * that had no seed. Samsung, Honor, OPPO and Xiaomi seeds are the parts above (each part's
 * comment lists its sources, the RAM and 4G/5G decisions and the values left out); the six
 * Apple storage variants reuse the Wave 1 Apple builders, since Apple Vietnam's spec pages
 * (support.apple.com/vi-vn/125091 and 125090, apple.com/vn/iphone-17/specs and
 * apple.com/vn/iphone-air/specs, fetched 2026-11-30) list 256GB, 512GB, 1TB and 2TB for the
 * 17 Pro Max, 256GB, 512GB and 1TB for the 17 Pro and Air, and 256GB and 512GB for the 17,
 * and nothing in those seeds depends on the capacity.
 *
 * Sorted by model_key (the audit test's in-memory client pages by model_key).
 */
export const SOURCED_SEEDS_WAVE2_PHONES: FlagshipDeviceSeed[] = [
  ...SEEDS_SAMSUNG_S,
  ...SEEDS_SAMSUNG_FOLD,
  ...SEEDS_HONOR,
  ...SEEDS_OPPO_XIAOMI,
  iphone17ProMax(1024),
  iphone17ProMax(2048),
  iphone17Pro(512),
  iphone17Pro(1024),
  iphone17(512),
  iphoneAir(512),
].sort((a, b) => a.model_key.localeCompare(b.model_key));
