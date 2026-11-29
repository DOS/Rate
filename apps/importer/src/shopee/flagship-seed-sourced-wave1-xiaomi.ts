import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

const MI_VN_18_PRO = 'https://www.mi.com/vn/product/xiaomi-18-pro/specs/';
const MI_GLOBAL_18_PRO_LAUNCH = 'https://www.mi.com/global/launch/xiaomi-launch-november-2026/';
const NBC_18_PRO = 'https://www.notebookcheck.net/Xiaomi-18-Pro-Reviews-and-Specs.1411515.0.html';
const FPT_18_PRO_VN_EVENT =
  'https://fptshop.com.vn/tin-tuc/tin-moi/xiaomi-18-pro-series-chot-ngay-ra-mat-viet-nam-216380';

const MI_VN_NOTE_17_PRO_MAX = 'https://www.mi.com/vn/product/redmi-note-17-pro-max-5g/specs/';
const NBC_NOTE_17_PRO_MAX =
  'https://www.notebookcheck.net/Xiaomi-Redmi-Note-17-Pro-Max-5G-Reviews-and-Specs.1382341.0.html';

/**
 * Sourced seeds for two Xiaomi / Redmi phones sold in Vietnam (DOS/Rate#1993, wave 1),
 * researched on 2026-11-29 from the Vietnamese pages on mi.com/vn (no GSMArena or PhoneArena:
 * both refuse automated readers). Spec-only: no listing, price, merchant or review, and no
 * `images`.
 *
 * Seeded: Xiaomi 18 Pro 512GB (mi.com/vn lists only 12GB for 12GB+256GB and 12GB+512GB, so
 * 12GB RAM) and Redmi Note 17 Pro Max 5G 512GB (the only 512GB option on mi.com/vn is
 * 8GB+512GB). Every value is the Vietnamese page's, not the global or Chinese model's.
 *
 * NOT seeded (the census key is shared by two different phones, both on mi.com/vn, see the
 * report of #1993): xiaomi:redmi-note-17:128gb (Note 17 4G, Snapdragon 6s 4G Gen 2, and Note 17
 * 5G, Snapdragon 4 Gen 4), xiaomi:redmi-note-15:128gb (Note 15 4G, Helio G100-Ultra, and Note 15
 * 5G, Snapdragon 6 Gen 3), xiaomi:redmi-17:128gb and xiaomi:redmi-17:256gb (Redmi 17 4G, Helio
 * G91-Ultra, and Redmi 17 5G, Snapdragon 4 Gen 5), because the normalizer drops "5G" from titles.
 *
 * Left out because no fetched page states them: model numbers (the 18 Pro's global model number
 * is only a certification-database guess in the press, and the Vietnamese model number appears
 * on no fetched page), SAR, FCC ID, front-display PPI and the 18 Pro announcement date (the
 * global launch is 2026-11-17), flash, headphone jack, VoLTE/VoWiFi, the exact USB standard,
 * storage expansion, prices. `regulatory.certifications` therefore holds the TÜV Rheinland
 * certificates that mi.com/vn states for the display. Battery: mi.com/vn gives the typical
 * capacity (6000 mAh and 10000 mAh); Notebookcheck's spec table for the European Note 17 Pro Max
 * lists 9210 mAh and 256GB only, so its battery and storage figures are not used here.
 */
export const SOURCED_SEEDS_WAVE1_XIAOMI: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: '18 Pro',
    variant_name: '512GB',
    model_key: 'xiaomi:18-pro:512gb',
    name: 'Xiaomi 18 Pro 512GB',
    slug: 'xiaomi-18-pro-512gb',
    description:
      'Xiaomi 18 Pro 12GB/512GB: Xiaomi Privacy Display 6.4 inch LTPO 1-120Hz, chip Snapdragon 8 Elite Gen 6 (2 nm), camera Leica 200MP chính + 200MP telephoto + 50MP siêu rộng, màn hình phụ AMOLED 2.7 inch ở mặt lưng, pin 6000 mAh sạc 90W có dây và 50W không dây.',
    ram_gb: 12,
    storage_gb: 512,
    screen_size_inch: 6.4,
    battery_mah: 6000,
    has_5g: true,
    colors: ['Trắng', 'Đen', 'Xanh Thiên Hà', 'Đỏ Velvet'],
    images: [],
    key_specs: {
      screen: '6.4" Xiaomi Privacy Display LTPO 1-120Hz, 2436 x 1120, 4000 nit',
      chip: 'Snapdragon 8 Elite Gen 6 (2 nm), CPU 2 nhân Prime tối đa 5GHz + 6 nhân hiệu năng cao',
      ram: '12GB',
      storage: '512GB',
      camera:
        '3 camera sau Leica: 200MP chính, 200MP telephoto 75mm, 50MP siêu rộng; trước 50MP; màn hình phụ 2.7"',
      battery: '6000 mAh (typ), sạc có dây 90W, không dây 50W',
    },
    specifications: {
      availability: {
        status:
          'Global launch 2026, November 17 (Xiaomi Global); Vietnam launch event 2026, November 17, 20:00 (FPT Shop)',
      },
      design: {
        dimensions: '151.8 x 72 x 8.46 mm (Đỏ Velvet, Đen, Trắng); 8.56 mm (Xanh Thiên Hà, 203 g)',
        weight_g: 198,
        resistance: 'IP68 (IEC 60529: nước ngọt tĩnh tối đa 1.5 m trong tối đa 30 phút)',
        biometrics: 'Ultrasonic in-display fingerprint sensor, AI face unlock',
        colors: ['Trắng', 'Đen', 'Xanh Thiên Hà', 'Đỏ Velvet'],
      },
      display: {
        size_inch: 6.4,
        type: 'Xiaomi Privacy Display, LTPO 1-120Hz, Xiaomi HyperRGB 2.0, 12-bit colour, BT.2020, 4000 nits peak (many scenarios)',
        resolution: '2436 x 1120 pixels',
        refresh_rate_hz: 120,
        protection: 'Xiaomi Shield Glass 3.0',
        features:
          'Xiaomi Privacy Display (anti-peeping), HDR10+, Dolby Vision, Wet Touch, touch sampling up to 300Hz, DC dimming, Original Color PRO, Pro HDR; rear display AMOLED 2.7", 912 x 596, 400 PPI, 1-120Hz, Corning Gorilla Glass Victus 2, 4000 nits peak',
      },
      hardware: {
        chipset: 'Snapdragon 8 Elite Gen 6 (2 nm)',
        cpu: '2 Prime cores up to 5GHz + 6 performance cores',
        gpu: 'Adreno GPU; Qualcomm AI Engine; Xiaomi 3D IceLoop cooling',
        ram_gb: 12,
        storage_gb: 512,
        os: 'Xiaomi HyperOS 4',
      },
      battery: {
        capacity_mah: 6000,
        type: '6000 mAh (typical)',
        charging:
          'HyperCharge wired 90W, HyperCharge wireless 50W; QC3+ / QC3.0 / QC2.0 / PD3.0 / PD2.0 (Xiaomi recommends its 100W charger; wireless charger sold separately)',
        fast_charging_w: 90,
      },
      camera: {
        rear_setup: 'Triple Camera (Leica 200MP main, 200MP telephoto, 50MP ultra-wide)',
        main_camera:
          '200 MP Leica, Light Fusion 960 1/1.28", 16-in-1 2.24µm, f/1.67, OIS, 23mm equivalent; Leica Summilux VARIO-SUMMILUX 1:1.67-2.4/17-75 ASPH. optics',
        second_camera:
          '200 MP Leica telephoto, Samsung HP5 1/1.56", 2µm 16-in-1, f/2.4, OIS, 75mm equivalent',
        third_camera: '50 MP Leica ultra-wide, 1/2.87", 1.22µm 4-in-1, f/2.4, 102° FOV',
        video_recording:
          '8K 30fps; 4K Dolby Vision 30/60/120fps; 1080p Dolby Vision 30/60fps; 720p Dolby Vision 30fps; log video up to 4K 30/60/120fps; slow motion up to 1080p 120/240/960fps and 720p up to 1,920fps; ShootSteady up to 2.8K 60fps; 4-mic array',
        front_camera:
          '50 MP autofocus, 1/2.87", 1.22µm 4-in-1, f/2.2, 21mm equivalent, 90° FOV; 4K Dolby Vision 30/60fps, 1080p 30/60fps, 720p 30fps',
      },
      connectivity: {
        bluetooth: '6.0',
        wlan: 'Wi-Fi 6, 2x2 MIMO, 8x8 Sounding for MU-MIMO, Wi-Fi Direct, Miracast, dual-band concurrent',
        usb: 'USB Type-C',
        nfc: true,
        location: 'GPS L1+L5, Galileo E1+E5a, GLONASS G1, QZSS L1+L5, NavIC L5, AGNSS',
        sensors:
          'Proximity, ambient light, accelerometer, gyroscope, electronic compass, X-axis linear vibration motor, IR blaster, flicker sensor, laser focus sensor, barometer, Hall sensor',
        other:
          'Dual-Bluetooth; audio codecs SBC / AAC / AptX / AptX HD / AptX Adaptive / LDAC / LHDC 5.0 / LC3 / MIHC',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'n1/2/3/5/7/8/12/20/25/26/28/38/40/41/48/66/71/75/77/78/79/80/81/83/84/89',
        bands_4g:
          'FDD-LTE B1/2/3/4/5/7/8/12/13/17/18/19/20/25/26/28/32/66/71; TDD-LTE B34/38/39/40/41/42/48',
        bands_3g: 'WCDMA B1/2/4/5/6/8/19',
        bands_2g: 'GSM B2/3/5/8',
        technology: 'GSM / WCDMA / LTE / 5G',
        data_speed: '4x4 MIMO supported',
        sim_type: 'Dual SIM (nano SIM + nano SIM, nano SIM + eSIM or eSIM + eSIM)',
      },
      multimedia: {
        loudspeaker: 'Stereo speakers, 4-mic array',
        audio_features:
          'Hi-Res and Hi-Res Audio Wireless certification, Dolby Atmos; audio MP3, FLAC, APE, AAC, OGG, WAV, AMR, AWB; video MP4, MKV, WEBM, 3GP, TS; HDR10, HDR10+, Dolby Vision, HDR Vivid playback',
      },
      regulatory: {
        certifications:
          'TÜV Rheinland: Effective Screen Privacy Protection, Low Blue Light (Hardware Solution), Flicker Free, Circadian Friendly (display, per mi.com/vn)',
      },
    },
    sources: {
      'availability.status': MI_GLOBAL_18_PRO_LAUNCH,
      'availability.status.corroboration': NBC_18_PRO,
      'availability.status.vietnam': FPT_18_PRO_VN_EVENT,
      design: MI_VN_18_PRO,
      display: MI_VN_18_PRO,
      hardware: MI_VN_18_PRO,
      battery: MI_VN_18_PRO,
      camera: MI_VN_18_PRO,
      connectivity: MI_VN_18_PRO,
      cellular: MI_VN_18_PRO,
      multimedia: MI_VN_18_PRO,
      regulatory: MI_VN_18_PRO,
    },
    aliases: [
      'Xiaomi 18 Pro 12GB/512GB',
      'Điện thoại Xiaomi 18 Pro 5G 512GB',
      'Xiaomi 18 Pro 5G 12GB 512GB Chính hãng',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: 'Redmi Note 17 Pro Max',
    variant_name: '512GB',
    model_key: 'xiaomi:redmi-note-17-pro-max:512gb',
    name: 'Xiaomi Redmi Note 17 Pro Max 512GB',
    slug: 'xiaomi-redmi-note-17-pro-max-512gb',
    description:
      'Xiaomi REDMI Note 17 Pro Max 5G 8GB/512GB: màn hình AMOLED 6.83 inch 1.5K 120Hz, chip Snapdragon 6 Gen 5 (4 nm), camera sau 50MP OIS + 8MP siêu rộng, camera trước 32MP, pin silicon-carbon 10000 mAh sạc nhanh HyperCharge 100W, IP68/IP69K.',
    ram_gb: 8,
    storage_gb: 512,
    screen_size_inch: 6.83,
    battery_mah: 10000,
    has_5g: true,
    colors: ['Đen', 'Tím', 'Trắng Vân Mây'],
    images: [],
    key_specs: {
      screen: '6.83" AMOLED 1.5K (2772 x 1280), 120Hz, 3500 nit',
      chip: 'Snapdragon 6 Gen 5 (4 nm), CPU 8 nhân tối đa 2.6GHz',
      ram: '8GB',
      storage: '512GB',
      camera: 'Sau 50MP OIS + 8MP siêu rộng; trước 32MP',
      battery: 'Pin silicon-carbon 10000 mAh (typ), sạc nhanh HyperCharge 100W',
    },
    specifications: {
      availability: {
        status: 'Released 2026, August 27 (Notebookcheck spec table)',
      },
      design: {
        dimensions: '163.44 x 78.27 x 8.65 mm (Đen, Tím); 8.57 mm (Trắng Vân Mây)',
        weight_g: 229.5,
        resistance: 'IP66 / IP68 / IP69 / IP69K',
        biometrics: 'In-display fingerprint sensor, AI face unlock',
        colors: ['Đen', 'Tím', 'Trắng Vân Mây'],
      },
      display: {
        size_inch: 6.83,
        type: 'AMOLED, 12-bit colour, DCI-P3, 3500 nits (UHBM) / 2000 nits (HBM) / 1060 nits (typ), contrast 8,000,000:1',
        resolution: '1.5K (2772 x 1280 pixels)',
        refresh_rate_hz: 120,
        ppi: 447,
        protection: 'Corning Gorilla Glass Victus 2',
        features:
          'HDR10+, Dolby Vision, Wet Touch 2.0, DC dimming and PWM 3840Hz, 16,000-level auto brightness, touch sampling up to 240Hz (3200Hz instantaneous in Game Turbo)',
      },
      hardware: {
        chipset: 'Snapdragon 6 Gen 5 (4 nm)',
        cpu: '8-core CPU up to 2.6GHz',
        gpu: 'Adreno',
        ram_gb: 8,
        storage_gb: 512,
        os: 'Xiaomi HyperOS 3',
      },
      battery: {
        capacity_mah: 10000,
        type: 'Silicon-carbon 10000 mAh (typical)',
        charging:
          'HyperCharge 100W (with a PPS-compatible charger), 27W wired reverse charging, PD3.0 / PD2.0, USB-C; 100W charger listed in the box (confirm with the seller)',
        fast_charging_w: 100,
        reverse_charging: '27W wired reverse charging',
      },
      camera: {
        rear_setup: 'Dual Camera (50MP main with OIS, 8MP ultra-wide)',
        main_camera: '50 MP, f/1.5, 0.8µm, OIS, 6P lens',
        second_camera: '8 MP ultra-wide, f/2.2, 1.12µm',
        video_recording: '4K 30fps, 1080p 30/60fps, 720p 30fps',
        front_camera: '32 MP, f/2.2, 0.61µm, 4P lens; 4K 30fps, 1080p 30/60fps, 720p 30fps',
      },
      connectivity: {
        bluetooth: '6.0',
        wlan: 'Wi-Fi 6, Wi-Fi 5, Wi-Fi 4, 802.11a/b/g; 2.4GHz and 5GHz; Wi-Fi Direct',
        usb: 'USB Type-C',
        nfc: true,
        location: 'GPS L1, GLONASS G1, BDS B1I+B1C, Galileo E1, QZSS L1, A-GPS',
        sensors:
          'Proximity, ambient light, accelerometer, electronic compass, IR blaster, gyroscope',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'n1/2/3/5/7/8/12/20/26/28/38/40/41/48/66/77/78',
        bands_4g: 'FDD B1/2/3/4/5/7/8/12/13/17/18/19/20/26/28/32/66; TDD B38/40/41/42/48',
        bands_3g: 'WCDMA B1/2/4/5/8',
        bands_2g: 'GSM B2/3/5/8',
        technology: 'GSM / WCDMA / LTE / 5G',
        sim_type: 'Dual SIM (nano SIM + nano SIM, nano SIM + eSIM or eSIM + eSIM)',
      },
      multimedia: {
        loudspeaker: 'Dual speakers, volume boost 400%',
        audio_features: 'Dolby Atmos, Hi-Res',
      },
      regulatory: {
        certifications:
          'TÜV Rheinland: Low Blue Light (Hardware Solution), Circadian Friendly, Flicker Free (display, per mi.com/vn)',
      },
    },
    sources: {
      'availability.status': NBC_NOTE_17_PRO_MAX,
      design: MI_VN_NOTE_17_PRO_MAX,
      display: MI_VN_NOTE_17_PRO_MAX,
      hardware: MI_VN_NOTE_17_PRO_MAX,
      battery: MI_VN_NOTE_17_PRO_MAX,
      camera: MI_VN_NOTE_17_PRO_MAX,
      connectivity: MI_VN_NOTE_17_PRO_MAX,
      cellular: MI_VN_NOTE_17_PRO_MAX,
      multimedia: MI_VN_NOTE_17_PRO_MAX,
      regulatory: MI_VN_NOTE_17_PRO_MAX,
    },
    aliases: [
      'Xiaomi Redmi Note 17 Pro Max 5G 8GB/512GB',
      'Điện thoại Xiaomi Redmi Note 17 Pro Max 5G 512GB',
      'REDMI Note 17 Pro Max 5G 8GB 512GB Chính hãng',
    ],
  },
];
