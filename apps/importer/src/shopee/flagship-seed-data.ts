import { splitModelKey, type ProductSpecifications, type KeySpecs } from '@repo/shared-data';
import { SOURCED_SEEDS_2025 } from './flagship-seed-sourced-2025.js';
import { SOURCED_SEEDS_IPHONE_17E } from './flagship-seed-sourced-iphone-17e.js';
import { SOURCED_SEEDS_2026 } from './flagship-seed-sourced-2026.js';
import {
  SOURCED_SEEDS_WAVE1_LAPTOPS,
  SOURCED_SEEDS_WAVE1_TABLETS,
} from './flagship-seed-sourced-wave1-tablets-laptops.js';
import { SOURCED_SEEDS_WAVE1_APPLE } from './flagship-seed-sourced-wave1-apple.js';
import { SOURCED_SEEDS_WAVE1_SAMSUNG_A } from './flagship-seed-sourced-wave1-samsung-a.js';
import { SOURCED_SEEDS_WAVE1_SAMSUNG_FLAGSHIP } from './flagship-seed-sourced-wave1-samsung-flagship.js';
import { SOURCED_SEEDS_WAVE1_XIAOMI } from './flagship-seed-sourced-wave1-xiaomi.js';
import { SOURCED_SEEDS_WAVE1_OPPO } from './flagship-seed-sourced-wave1-oppo.js';
import { SOURCED_SEEDS_WAVE1_4G5G } from './flagship-seed-sourced-wave1-4g5g.js';
import { SOURCED_SEEDS_WATCH_EARBUDS_WAVE1 } from './flagship-seed-sourced-watch-earbuds-wave1.js';
import {
  SOURCED_SEEDS_WAVE2_LAPTOPS,
  SOURCED_SEEDS_WAVE2_TABLETS,
} from './flagship-seed-sourced-wave2-tablets-laptops.js';
import { SOURCED_SEEDS_WAVE2_WATCH_OTHER } from './flagship-seed-sourced-wave2-watch-other.js';
import { SOURCED_SEEDS_WAVE2_PHONES } from './flagship-seed-sourced-wave2-phones.js';
import { SOURCED_SEEDS_WAVE3_APPLIANCES } from './flagship-seed-sourced-wave3-appliances.js';
import { SOURCED_SEEDS_WAVE4 } from './flagship-seed-sourced-wave4-appliances-cameras.js';
import { SOURCED_SEEDS_WAVE4B } from './flagship-seed-sourced-wave4b-appliances.js';
import { SOURCED_SEEDS_WAVE5_TVS_MONITORS } from './flagship-seed-sourced-wave5-tvs-monitors.js';

/**
 * Spec-only device catalog entry. It deliberately carries no listings, prices, merchants,
 * reviews or expert scores: those must come from real crawls and real reviewers, never seed data.
 */
export interface FlagshipDeviceSeed {
  categorySlug:
    | 'smartphones'
    | 'tablets'
    | 'laptops'
    | 'smartwatches'
    | 'earbuds'
    | 'tvs'
    | 'refrigerators'
    | 'air-purifiers'
    | 'washing-machines'
    | 'air-conditioners'
    | 'monitors'
    | 'cameras';
  brand: string;
  model: string;
  variant_name: string;
  model_key: string;
  name: string;
  slug: string;
  description: string;
  ram_gb: number | null;
  storage_gb: number | null;
  screen_size_inch: number | null;
  battery_mah: number | null;
  has_5g: boolean | null;
  colors: string[];
  images: string[];
  specifications: ProductSpecifications;
  key_specs: KeySpecs;
  /** Where each spec value comes from: field path (or whole group) -> source URL. */
  sources?: Readonly<Record<string, string>>;
  /** Retail-style titles that must key exactly as `model_key` (checked by the tests). */
  aliases?: readonly string[];
  /**
   * Spec paths ("battery.fast_charging_w", "key_specs.ram") an earlier, unsourced version of
   * this seed wrote and the sources do not support. The backfill removes them from the
   * existing master and Item rather than keeping them through its field-by-field merge,
   * and rewrites the master's variant name.
   */
  retract_spec_fields?: readonly string[];
}

/**
 * Authoritative 10-Field-Group specifications (PhoneArena structure + GSMArena depth)
 * for existing & flagship devices across all 5 categories.
 */
export const CANONICAL_BACKFILL_SPECS_BY_MODEL_KEY: Record<
  string,
  {
    ram_gb: number | null;
    storage_gb: number | null;
    screen_size_inch: number | null;
    battery_mah: number | null;
    has_5g: boolean | null;
    colors: string[];
    specifications: ProductSpecifications;
    key_specs: KeySpecs;
    /**
     * Where a spec value comes from: field path -> source URL (DOS/Rate#1758). Not written
     * to the database; the backfill copies only the fields above.
     */
    sources?: Readonly<Record<string, string>>;
  }
> = {
  'apple:iphone-16:128gb': {
    ram_gb: 8,
    storage_gb: 128,
    screen_size_inch: 6.1,
    battery_mah: 3561,
    has_5g: true,
    colors: ['Xanh Lưu Ly', 'Xanh Mòng Két', 'Hồng', 'Trắng', 'Đen'],
    specifications: {
      availability: {
        announced: 'September 2024',
        status: 'Available',
        prices_msrp: '22.990.000₫ (VN/A)',
      },
      design: {
        dimensions: '147.6 x 71.6 x 7.8 mm',
        weight_g: 170,
        materials:
          'Ceramic Shield (2024) front, color-infused glass back, aerospace-grade aluminum frame',
        build: 'Khung nhôm hàng không, mặt lưng kính pha màu nhám',
        resistance: 'IP68 dust/water resistant (up to 6m for 30 min)',
        biometrics: '3D Face ID (TrueDepth camera)',
        keys: 'Action Button, Camera Control, Volume, Side Power button',
        colors: ['Xanh Lưu Ly', 'Xanh Mòng Két', 'Hồng', 'Trắng', 'Đen'],
      },
      display: {
        size_inch: 6.1,
        type: 'Super Retina XDR OLED, HDR10, Dolby Vision, 1000 nits (typ), 2000 nits (peak)',
        resolution: '1179 x 2556 pixels, 19.5:9 ratio (~460 ppi)',
        refresh_rate_hz: 60,
        ppi: 460,
        protection: 'Ceramic Shield glass (2024 generation)',
        features: 'Dynamic Island, True Tone, Wide color (P3), Haptic Touch',
      },
      hardware: {
        chipset: 'Apple A18 (3 nm)',
        cpu: 'Hexa-core (2x4.04 GHz performance + 4x2.20 GHz efficiency)',
        gpu: 'Apple GPU (5-core graphics with hardware ray tracing)',
        ram_gb: 8,
        storage_gb: 128,
        storage_expansion: 'Không hỗ trợ thẻ nhớ (NVMe)',
        os: 'iOS 18 (hỗ trợ Apple Intelligence)',
      },
      battery: {
        capacity_mah: 3561,
        type: 'Li-Ion 3561 mAh, non-removable',
        charging:
          '25W wired PD2.0 (50% in 30 min), 25W MagSafe wireless, 15W Qi2 wireless, 4.5W reverse wired',
        fast_charging_w: 25,
        reverse_charging: true,
      },
      camera: {
        rear_setup: 'Dual Camera',
        main_camera:
          '48 MP, f/1.6, 26mm (wide), 1/1.56", 1.0µm, dual pixel PDAF, sensor-shift OIS (2x optical-quality telephoto)',
        second_camera:
          '12 MP, f/2.2, 13mm, 120˚ (ultrawide), 0.7µm, dual pixel PDAF (hỗ trợ chụp Macro)',
        front_camera: '12 MP, f/1.9, 23mm (wide), 1/3.6", PDAF + SL 3D (depth/biometrics sensor)',
        flash: 'Dual-LED dual-tone flash, HDR (photo/panorama)',
        video_recording:
          '4K@24/25/30/60fps, 1080p@25/30/60/120/240fps, HDR, Dolby Vision HDR (up to 60fps), Spatial Video, Stereo sound rec.',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6/7, dual-band, hotspot',
        usb: 'USB Type-C 2.0 (480Mbps), DisplayPort',
        sensors: 'Face ID, accelerometer, gyro, proximity, compass, barometer',
        location: 'GPS, GLONASS, GALILEO, BDS, QZSS',
        nfc: true,
        other: 'Ultra Wideband (UWB) gen2 chip, Emergency SOS via satellite',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD-5G NR n1/n2/n3/n5/n7/n8/n12/n20/n25/n26/n28/n30/n66/n70/n75/n76; TDD-5G NR n38/n40/n41/n48/n53/n77/n78/n79',
        bands_4g: 'Gigabit LTE with 4x4 MIMO',
        technology: 'GSM / CDMA / HSPA / EVDO / LTE / 5G',
        data_speed: 'HSPA, LTE-A, 5G, EV-DO Rev.A 3.1 Mbps',
        sim_type: '1 Nano-SIM + eSIM (hỗ trợ Dual eSIM)',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Loa kép Stereo hỗ trợ Spatial Audio & Dolby Atmos',
        headphone_jack_35mm: false,
        audio_features: 'Spatial Audio playback, Audio Mix, Voice Isolation',
      },
      regulatory: {
        fcc_approval: 'FCC ID BCG-E8692A',
        sar_head: '1.08 W/kg',
        sar_body: '1.17 W/kg',
        certifications: 'Model A3287 (Vietnam and other countries and regions)',
      },
    },
    key_specs: {
      screen: '6.1" Super Retina XDR OLED',
      chip: 'Apple A18 (3 nm)',
      camera: '48MP Fusion + 12MP Ultrawide Macro',
      battery: '3561 mAh (25W MagSafe)',
      storage: '128GB',
      ram: '8GB',
    },
    sources: {
      'cellular.bands_5g': 'https://support.apple.com/vi-vn/121029',
      'connectivity.bluetooth': 'https://support.apple.com/en-us/121029',
      'regulatory.sar_head': 'https://www.apple.com/legal/rfexposure/iphone17,3/en/',
      'regulatory.sar_body': 'https://www.apple.com/legal/rfexposure/iphone17,3/en/',
      'regulatory.certifications': 'https://support.apple.com/vi-vn/121029',
    },
  },
  'apple:iphone-16-plus:256gb': {
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.7,
    battery_mah: 4674,
    has_5g: true,
    colors: ['Xanh Lưu Ly', 'Xanh Mòng Két', 'Hồng', 'Trắng', 'Đen'],
    specifications: {
      availability: {
        announced: 'September 2024',
        status: 'Available',
        prices_msrp: '28.990.000₫ (VN/A)',
      },
      design: {
        dimensions: '160.9 x 77.8 x 7.8 mm',
        weight_g: 199,
        materials:
          'Ceramic Shield (2024) front, color-infused glass back, aerospace-grade aluminum frame',
        build: 'Khung nhôm hàng không, mặt lưng kính pha màu nhám',
        resistance: 'IP68 dust/water resistant (up to 6m for 30 min)',
        biometrics: '3D Face ID (TrueDepth camera)',
        keys: 'Action Button, Camera Control, Volume, Side Power button',
        colors: ['Xanh Lưu Ly', 'Xanh Mòng Két', 'Hồng', 'Trắng', 'Đen'],
      },
      display: {
        size_inch: 6.7,
        type: 'Super Retina XDR OLED, HDR10, Dolby Vision, 1000 nits (typ), 2000 nits (peak)',
        resolution: '1290 x 2796 pixels, 19.5:9 ratio (~460 ppi)',
        refresh_rate_hz: 60,
        ppi: 460,
        protection: 'Ceramic Shield glass (2024 generation)',
        features: 'Dynamic Island, True Tone, Wide color (P3), Haptic Touch',
      },
      hardware: {
        chipset: 'Apple A18 (3 nm)',
        cpu: 'Hexa-core (2x4.04 GHz performance + 4x2.20 GHz efficiency)',
        gpu: 'Apple GPU (5-core graphics with hardware ray tracing)',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'Không hỗ trợ thẻ nhớ (NVMe)',
        os: 'iOS 18 (hỗ trợ Apple Intelligence)',
      },
      battery: {
        capacity_mah: 4674,
        type: 'Li-Ion 4674 mAh, non-removable',
        charging: '25W wired PD2.0, 25W MagSafe wireless, 15W Qi2 wireless, 4.5W reverse wired',
        fast_charging_w: 25,
        reverse_charging: true,
      },
      camera: {
        rear_setup: 'Dual Camera',
        main_camera: '48 MP, f/1.6, 26mm (wide), 1/1.56", 1.0µm, dual pixel PDAF, sensor-shift OIS',
        second_camera:
          '12 MP, f/2.2, 13mm, 120˚ (ultrawide), 0.7µm, dual pixel PDAF (hỗ trợ chụp Macro)',
        front_camera: '12 MP, f/1.9, 23mm (wide), 1/3.6", PDAF + SL 3D',
        flash: 'Dual-LED dual-tone flash, HDR (photo/panorama)',
        video_recording:
          '4K@24/25/30/60fps, 1080p@25/30/60/120/240fps, HDR, Dolby Vision HDR (up to 60fps), Spatial Video',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6/7, dual-band, hotspot',
        usb: 'USB Type-C 2.0 (480Mbps), DisplayPort',
        sensors: 'Face ID, accelerometer, gyro, proximity, compass, barometer',
        location: 'GPS, GLONASS, GALILEO, BDS, QZSS',
        nfc: true,
        other: 'Ultra Wideband (UWB) gen2 chip, Emergency SOS via satellite',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD-5G NR n1/n2/n3/n5/n7/n8/n12/n20/n25/n26/n28/n30/n66/n70/n75/n76; TDD-5G NR n38/n40/n41/n48/n53/n77/n78/n79',
        bands_4g: 'Gigabit LTE with 4x4 MIMO',
        technology: 'GSM / CDMA / HSPA / EVDO / LTE / 5G',
        data_speed: 'HSPA, LTE-A, 5G',
        sim_type: '1 Nano-SIM + eSIM (hỗ trợ Dual eSIM)',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Loa kép Stereo hỗ trợ Spatial Audio & Dolby Atmos',
        headphone_jack_35mm: false,
        audio_features: 'Spatial Audio playback, Audio Mix, Voice Isolation',
      },
      regulatory: {
        fcc_approval: 'FCC ID BCG-E8693A',
        sar_head: '1.12 W/kg',
        sar_body: '1.14 W/kg',
        certifications: 'Model A3290 (Vietnam and other countries and regions)',
      },
    },
    key_specs: {
      screen: '6.7" Super Retina XDR OLED',
      chip: 'Apple A18 (3 nm)',
      camera: '48MP Fusion + 12MP Ultrawide Macro',
      battery: '4674 mAh (25W MagSafe)',
      storage: '256GB',
      ram: '8GB',
    },
    sources: {
      'cellular.bands_5g': 'https://support.apple.com/vi-vn/121030',
      'connectivity.bluetooth': 'https://support.apple.com/en-us/121030',
      'regulatory.certifications': 'https://support.apple.com/vi-vn/121030',
    },
  },
  'apple:iphone-15:128gb': {
    ram_gb: 6,
    storage_gb: 128,
    screen_size_inch: 6.1,
    battery_mah: 3349,
    has_5g: true,
    colors: ['Hồng', 'Vàng', 'Xanh Lá', 'Xanh Dương', 'Đen'],
    specifications: {
      availability: {
        announced: 'September 2023',
        status: 'Available',
        prices_msrp: '19.990.000₫ (VN/A)',
      },
      design: {
        dimensions: '147.6 x 71.6 x 7.8 mm',
        weight_g: 171,
        materials: 'Ceramic Shield front, color-infused glass back, aluminum frame',
        build: 'Khung nhôm bo cong nhẹ, mặt lưng kính pha màu nhám',
        resistance: 'IP68 dust/water resistant (up to 6m for 30 min)',
        biometrics: '3D Face ID (TrueDepth camera)',
        keys: 'Silent Switch, Volume, Side Power button',
        colors: ['Hồng', 'Vàng', 'Xanh Lá', 'Xanh Dương', 'Đen'],
      },
      display: {
        size_inch: 6.1,
        type: 'Super Retina XDR OLED, HDR10, Dolby Vision, 1000 nits (HBM), 2000 nits (peak)',
        resolution: '1179 x 2556 pixels, 19.5:9 ratio (~460 ppi)',
        refresh_rate_hz: 60,
        ppi: 460,
        protection: 'Ceramic Shield glass',
        features: 'Dynamic Island, True Tone, Wide color (P3), Haptic Touch',
      },
      hardware: {
        chipset: 'Apple A16 Bionic (4 nm)',
        cpu: 'Hexa-core (2x3.46 GHz Everest + 4x2.02 GHz Sawtooth)',
        gpu: 'Apple GPU (5-core graphics)',
        ram_gb: 6,
        storage_gb: 128,
        storage_expansion: 'Không hỗ trợ thẻ nhớ (NVMe)',
        os: 'iOS 17 (nâng cấp lên iOS 18)',
      },
      battery: {
        capacity_mah: 3349,
        type: 'Li-Ion 3349 mAh, non-removable',
        charging: '20W wired PD2.0 (50% in 30 min), 15W MagSafe/Qi2 wireless, 4.5W reverse wired',
        fast_charging_w: 20,
        reverse_charging: true,
      },
      camera: {
        rear_setup: 'Dual Camera',
        main_camera: '48 MP, f/1.6, 26mm (wide), 1/1.56", 1.0µm, dual pixel PDAF, sensor-shift OIS',
        second_camera: '12 MP, f/2.4, 13mm, 120˚ (ultrawide)',
        front_camera: '12 MP, f/1.9, 23mm (wide), 1/3.6", PDAF + SL 3D',
        flash: 'Dual-LED dual-tone flash, HDR (photo/panorama)',
        video_recording:
          '4K@24/25/30/60fps, 1080p@25/30/60/120/240fps, HDR, Dolby Vision HDR (up to 60fps), Cinematic mode (4K@30fps)',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6, dual-band, hotspot',
        usb: 'USB Type-C 2.0, DisplayPort',
        sensors: 'Face ID, accelerometer, gyro, proximity, compass, barometer',
        location: 'GPS, GLONASS, GALILEO, BDS, QZSS',
        nfc: true,
        other: 'Ultra Wideband (UWB) gen2 chip, Emergency SOS via satellite',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          '5G NR n1/n2/n3/n5/n7/n8/n12/n20/n25/n26/n28/n30/n38/n40/n41/n48/n53/n66/n70/n75/n76/n77/n78/n79',
        bands_4g: 'Gigabit LTE with 4x4 MIMO',
        technology: 'GSM / CDMA / HSPA / EVDO / LTE / 5G',
        data_speed: 'HSPA, LTE-A, 5G',
        sim_type: '1 Nano-SIM + eSIM',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Loa kép Stereo hỗ trợ Dolby Atmos',
        headphone_jack_35mm: false,
        audio_features: 'Spatial Audio, Dolby Digital Plus',
      },
      regulatory: {
        fcc_approval: 'FCC ID BCG-E8431A',
        sar_head: '1.12 W/kg',
        sar_body: '1.14 W/kg',
        certifications: 'Model A3090 (Vietnam and other countries and regions)',
      },
    },
    key_specs: {
      screen: '6.1" Super Retina XDR OLED',
      chip: 'Apple A16 Bionic (4 nm)',
      camera: '48MP Main OIS + 12MP Ultrawide',
      battery: '3349 mAh (20W PD)',
      storage: '128GB',
      ram: '6GB',
    },
    sources: {
      'cellular.bands_5g': 'https://support.apple.com/vi-vn/111831',
      'connectivity.bluetooth': 'https://support.apple.com/en-us/111831',
      'regulatory.certifications': 'https://support.apple.com/vi-vn/111831',
    },
  },
};

export const FLAGSHIP_DEVICES_TO_SEED: FlagshipDeviceSeed[] = [
  // 1. Samsung Galaxy S24 Ultra 256GB (Quad Camera Flagship)
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy S24 Ultra',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-s24-ultra:256gb',
    name: 'Samsung Galaxy S24 Ultra 256GB',
    slug: 'samsung-galaxy-s24-ultra-256gb',
    description:
      'Flagship đỉnh cao Samsung Galaxy S24 Ultra 5G 12GB/256GB với khung Titanium, bút S Pen tích hợp, màn hình chống chói Corning Gorilla Armor và hệ thống Quad Camera 200MP zoom quang 5x/10x.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.8,
    battery_mah: 5000,
    has_5g: true,
    colors: ['Xám Titan', 'Đen Titan', 'Tím Titan', 'Vàng Titan'],
    images: [
      'https://images.samsung.com/is/image/samsung/p6pim/vn/2401/gallery/vn-galaxy-s24-s928-sm-s928bztcxxv-thumb-539291326',
    ],
    specifications: {
      availability: {
        announced: 'January 2024',
        status: 'Available',
        prices_msrp: '29.990.000₫ (Chính hãng SSVN)',
      },
      design: {
        dimensions: '162.3 x 79.0 x 8.6 mm',
        weight_g: 232,
        materials: 'Corning Gorilla Armor glass front/back, Grade 2 Titanium frame',
        build: 'Khung viền Titanium cấp độ 2, tích hợp khe cắm bút S Pen (độ trễ 2.8ms)',
        resistance: 'IP68 dust/water resistant (up to 1.5m for 30 min)',
        biometrics:
          'Ultrasonic under-display fingerprint (Qualcomm 3D Sonic Gen 2), Face Recognition',
        keys: 'Volume rocker, Side Power/AI key, S Pen ejector',
        colors: ['Xám Titan', 'Đen Titan', 'Tím Titan', 'Vàng Titan'],
      },
      display: {
        size_inch: 6.8,
        type: 'Dynamic LTPO AMOLED 2X, 120Hz (1-120Hz), HDR10+, 2600 nits (peak)',
        resolution: '1440 x 3120 pixels, 19.5:9 ratio (~505 ppi)',
        refresh_rate_hz: 120,
        ppi: 505,
        protection: 'Corning Gorilla Armor (giảm 75% phản xạ ánh sáng)',
        features: 'Always-on display, Vision Booster, DX anti-reflective coating',
      },
      hardware: {
        chipset: 'Qualcomm SM8650-AC Snapdragon 8 Gen 3 for Galaxy (4 nm)',
        cpu: 'Octa-core (1x3.39GHz Cortex-X4 & 3x3.1GHz Cortex-A720 & 2x2.9GHz Cortex-A720 & 2x2.2GHz Cortex-A520)',
        gpu: 'Adreno 750 (1 GHz)',
        ram_gb: 12,
        storage_gb: 256,
        storage_expansion: 'Không hỗ trợ thẻ nhớ (UFS 4.0)',
        os: 'Android 14, One UI 6.1.1 (cam kết 7 năm cập nhật OS)',
      },
      battery: {
        capacity_mah: 5000,
        type: 'Li-Ion 5000 mAh, non-removable',
        charging: '45W wired PD3.0 (65% in 30 min), 15W wireless (Qi/PMA), 4.5W reverse wireless',
        fast_charging_w: 45,
        reverse_charging: true,
      },
      camera: {
        rear_setup: 'Quad Camera',
        main_camera:
          '200 MP, f/1.7, 24mm (wide), 1/1.3", 0.6µm, multi-directional PDAF, Laser AF, OIS',
        second_camera:
          '50 MP, f/3.4, 111mm (periscope telephoto), 1/2.52", 0.7µm, PDAF, OIS, 5x optical zoom (10x optical quality)',
        third_camera:
          '10 MP, f/2.4, 67mm (telephoto), 1/3.52", 1.12µm, Dual Pixel PDAF, OIS, 3x optical zoom',
        fourth_camera:
          '12 MP, f/2.2, 13mm, 120˚ (ultrawide), 1/2.55", 1.4µm, Dual Pixel PDAF, Super Steady video',
        front_camera: '12 MP, f/2.2, 26mm (wide), 1/3.2", 1.12µm, Dual Pixel PDAF',
        flash: 'LED flash',
        video_recording:
          '8K@24/30fps, 4K@30/60/120fps, 1080p@30/60/240fps, HDR10+, stereo sound rec., gyro-EIS',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7, tri-band, Wi-Fi Direct',
        usb: 'USB Type-C 3.2 Gen 1, DisplayPort 1.2, OTG',
        sensors:
          'Fingerprint (under display, ultrasonic), accelerometer, gyro, proximity, compass, barometer',
        location: 'GPS, GLONASS, BDS, GALILEO, QZSS',
        nfc: true,
        other: 'Samsung DeX, Samsung Wireless DeX, Ultra Wideband (UWB)',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD Sub6 n1/n2/n3/n5/n7/n8/n12/n20/n25/n26/n28/n66; TDD Sub6 n38/n40/n41/n77/n78',
        bands_4g: 'LTE Cat20 (up to 2000 Mbps DL)',
        technology: 'GSM / CDMA / HSPA / EVDO / LTE / 5G',
        data_speed: 'HSPA, LTE-A (up to 7CA), 5G',
        sim_type: '2 Nano-SIM + eSIM (Dual stand-by)',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Loa kép Stereo tinh chỉnh bởi AKG',
        headphone_jack_35mm: false,
        audio_features: '32-bit/384kHz audio, Dolby Atmos',
      },
      regulatory: {
        fcc_approval: 'FCC ID A3LSMS928U',
        sar_head: '1.06 W/kg',
        sar_body: '0.66 W/kg',
      },
    },
    key_specs: {
      screen: '6.8" Dynamic LTPO AMOLED 2X 120Hz',
      chip: 'Snapdragon 8 Gen 3 for Galaxy',
      camera: '200MP + 50MP (5x) + 10MP (3x) + 12MP',
      battery: '5000 mAh (45W)',
      storage: '256GB',
      ram: '12GB',
    },
    sources: {
      'camera.flash': 'https://www.samsung.com/vn/smartphones/galaxy-s24-ultra/specs/',
      'cellular.bands_5g': 'https://www.samsung.com/vn/smartphones/galaxy-s24-ultra/specs/',
      'connectivity.bluetooth': 'https://www.samsung.com/vn/smartphones/galaxy-s24-ultra/specs/',
    },
    retract_spec_fields: ['regulatory.certifications'],
  },

  // 2. Apple iPhone 16 Pro Max 256GB (Triple Camera + LiDAR Flagship)
  {
    categorySlug: 'smartphones',
    brand: 'Apple',
    model: 'iPhone 16 Pro Max',
    variant_name: '256GB',
    model_key: 'apple:iphone-16-pro-max:256gb',
    name: 'Apple iPhone 16 Pro Max 256GB',
    slug: 'apple-iphone-16-pro-max-256gb',
    description:
      'Apple iPhone 16 Pro Max 256GB VN/A với màn hình 6.9 inch viền siêu mỏng, khung Titan cấp độ 5, chip A18 Pro 3nm, quay video 4K 120fps Dolby Vision và nút Camera Control chuyên nghiệp.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.9,
    battery_mah: 4685,
    has_5g: true,
    colors: ['Titan Sa Mạc', 'Titan Tự Nhiên', 'Titan Trắng', 'Titan Đen'],
    images: [
      'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/iphone-16-pro-finish-select-202409-6-9inch-deserttitanium?wid=800&hei=800&fmt=jpeg',
    ],
    specifications: {
      availability: {
        announced: 'September 2024',
        status: 'Available',
        prices_msrp: '34.990.000₫ (VN/A)',
      },
      design: {
        dimensions: '163.0 x 77.6 x 8.25 mm',
        weight_g: 227,
        materials: 'Ceramic Shield (2024) front, textured matte glass back, Grade 5 Titanium frame',
        build: 'Khung Titan cấp 5 siêu bền nhẹ, cấu trúc tản nhiệt nhôm tái chế 100%',
        resistance: 'IP68 dust/water resistant (up to 6m for 30 min)',
        biometrics: '3D Face ID (TrueDepth camera)',
        keys: 'Action Button, Camera Control (cảm ứng lực sapphire), Volume, Side Power button',
        colors: ['Titan Sa Mạc', 'Titan Tự Nhiên', 'Titan Trắng', 'Titan Đen'],
      },
      display: {
        size_inch: 6.9,
        type: 'LTPO Super Retina XDR OLED, ProMotion 120Hz, HDR10, Dolby Vision, 1-2000 nits',
        resolution: '1320 x 2868 pixels, 19.5:9 ratio (~460 ppi)',
        refresh_rate_hz: 120,
        ppi: 460,
        protection: 'Ceramic Shield glass (2024 generation, bền gấp 2 lần)',
        features:
          'Always-On display, Dynamic Island, ProMotion 1-120Hz, True Tone, Wide color (P3)',
      },
      hardware: {
        chipset: 'Apple A18 Pro (3 nm N3E)',
        cpu: 'Hexa-core (2x4.05 GHz performance + 4x2.42 GHz efficiency)',
        gpu: 'Apple GPU (6-core graphics with hardware-accelerated ray tracing)',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'Không hỗ trợ thẻ nhớ (NVMe)',
        os: 'iOS 18 (hỗ trợ Apple Intelligence)',
      },
      battery: {
        capacity_mah: 4685,
        type: 'Li-Ion 4685 mAh, non-removable',
        charging: '30W wired PD2.0, 25W MagSafe wireless (Qi2 15W), 4.5W reverse wired',
        fast_charging_w: 30,
        reverse_charging: true,
      },
      camera: {
        rear_setup: 'Triple Camera',
        main_camera:
          '48 MP, f/1.78, 24mm (wide), 1/1.28", 1.22µm, dual pixel PDAF, second-gen sensor-shift OIS',
        second_camera:
          '12 MP, f/2.8, 120mm (periscope telephoto), 1/3.06", 1.12µm, dual pixel PDAF, 3D sensor-shift OIS, 5x optical zoom',
        third_camera: '48 MP, f/2.2, 13mm, 120˚ (ultrawide), 0.7µm, PDAF + TOF 3D LiDAR scanner',
        front_camera: '12 MP, f/1.9, 23mm (wide), 1/3.6", PDAF, OIS + SL 3D',
        flash: 'Adaptive True Tone LED flash, HDR (photo/panorama)',
        video_recording:
          '4K@24/25/30/60/100/120fps (Dolby Vision), 1080p@25/30/60/120/240fps, 10-bit HDR, ProRes, Apple Log, Spatial Video, 4-mic studio array',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7 (802.11be), tri-band, hotspot',
        usb: 'USB Type-C 3.2 Gen 2 (10Gbps), DisplayPort',
        sensors:
          'Face ID, LiDAR scanner, accelerometer, high-g gyro, proximity, compass, barometer',
        location: 'Dual-frequency GPS (L1+L5), GLONASS, GALILEO, BDS, QZSS, NavIC',
        nfc: true,
        other: 'Ultra Wideband (UWB) gen2 chip, Emergency SOS via satellite',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD-5G NR n1/n2/n3/n5/n7/n8/n12/n14/n20/n25/n26/n28/n29/n30/n66/n70/n71/n75/n76; TDD-5G NR n38/n40/n41/n48/n53/n77/n78/n79',
        bands_4g: 'Gigabit LTE with 4x4 MIMO',
        technology: 'GSM / CDMA / HSPA / EVDO / LTE / 5G',
        data_speed: 'HSPA, LTE-A, 5G',
        sim_type: '1 Nano-SIM + eSIM (hỗ trợ Dual eSIM)',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Loa kép Stereo + Hệ thống 4 micro chuẩn phòng thu (Audio Mix)',
        headphone_jack_35mm: false,
        audio_features: 'Spatial Audio, Dolby Atmos, Lossless Audio via USB-C',
      },
      regulatory: {
        fcc_approval: 'FCC ID BCG-E8695A',
        sar_head: '1.16 W/kg',
        sar_body: '1.17 W/kg',
      },
    },
    key_specs: {
      screen: '6.9" LTPO Super Retina XDR 120Hz',
      chip: 'Apple A18 Pro (3 nm)',
      camera: '48MP Fusion + 48MP Ultrawide + 12MP 5x',
      battery: '4685 mAh (30W PD / 25W MagSafe)',
      storage: '256GB',
      ram: '8GB',
    },
    sources: {
      'cellular.bands_5g': 'https://support.apple.com/vi-vn/121032',
      'connectivity.bluetooth': 'https://support.apple.com/en-us/121032',
    },
    retract_spec_fields: ['regulatory.certifications'],
  },

  // 3. Samsung Galaxy A55 5G 256GB (Mid-range Champion - Triple Camera)
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy A55',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-a55:256gb',
    name: 'Samsung Galaxy A55 256GB',
    slug: 'samsung-galaxy-a55-256gb',
    description:
      'Samsung Galaxy A55 5G 8GB/256GB với khung viền kim loại Key Island, mặt lưng kính Gorilla Glass Victus+, kháng nước IP67 và hệ thống 3 camera 50MP chống rung OIS.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.6,
    battery_mah: 5000,
    has_5g: true,
    colors: ['Xanh Iceblue', 'Tím Lilac', 'Xanh đen Navy', 'Vàng Lemon'],
    images: [
      'https://images.samsung.com/is/image/samsung/p6pim/vn/sm-a556elbgxxv/gallery/vn-galaxy-a55-5g-sm-a556-sm-a556elbgxxv-thumb-540150082',
    ],
    specifications: {
      availability: {
        announced: 'March 2024',
        status: 'Available',
        prices_msrp: '10.990.000₫ (Chính hãng SSVN)',
      },
      design: {
        dimensions: '161.1 x 77.4 x 8.2 mm',
        weight_g: 213,
        materials:
          'Corning Gorilla Glass Victus+ front, Gorilla Glass back, brushed aluminum frame',
        build: 'Khung nhôm phay xước thiết kế nổi Key Island',
        resistance: 'IP67 dust/water resistant (up to 1m for 30 min)',
        biometrics: 'Optical under-display fingerprint, Face unlock',
        keys: 'Key Island (Volume rocker, Side Power key)',
        colors: ['Xanh Iceblue', 'Tím Lilac', 'Xanh đen Navy', 'Vàng Lemon'],
      },
      display: {
        size_inch: 6.6,
        type: 'Super AMOLED, 120Hz, HDR10+, 1000 nits (HBM)',
        resolution: '1080 x 2340 pixels, 19.5:9 ratio (~390 ppi)',
        refresh_rate_hz: 120,
        ppi: 390,
        protection: 'Corning Gorilla Glass Victus+',
        features: 'Always-on display, Vision Booster',
      },
      hardware: {
        chipset: 'Exynos 1480 (4 nm)',
        cpu: 'Octa-core (4x2.75 GHz Cortex-A78 & 4x2.0 GHz Cortex-A55)',
        gpu: 'Xclipse 530 (kiến trúc AMD RDNA 2)',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'Hỗ trợ thẻ nhớ microSDXC (dùng chung khe SIM 2, tối đa 1TB)',
        os: 'Android 14, One UI 6.1 (4 năm cập nhật OS)',
      },
      battery: {
        capacity_mah: 5000,
        type: 'Li-Ion 5000 mAh, non-removable',
        charging: '25W wired PD3.0',
        fast_charging_w: 25,
        reverse_charging: false,
      },
      camera: {
        rear_setup: 'Triple Camera',
        main_camera: '50 MP, f/1.8, (wide), 1/1.56", 1.0µm, PDAF, OIS',
        second_camera: '12 MP, f/2.2, 123˚ (ultrawide), 1/3.06", 1.12µm',
        third_camera: '5 MP, f/2.4 (macro)',
        front_camera: '32 MP, f/2.2, 26mm (wide), 1/2.74", 0.8µm',
        flash: 'LED flash, panorama, HDR',
        video_recording: '4K@30fps, 1080p@30/60fps, gyro-EIS',
      },
      connectivity: {
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6, dual-band, Wi-Fi Direct',
        usb: 'USB Type-C 2.0, OTG',
        sensors:
          'Fingerprint (under display, optical), accelerometer, gyro, compass, Virtual proximity sensing',
        location: 'GPS, GALILEO, GLONASS, BDS, QZSS',
        nfc: true,
        other: 'Samsung Knox Vault EAL5+ hardware security',
      },
      cellular: {
        has_5g: true,
        bands_4g: 'LTE Cat18',
        technology: 'GSM / HSPA / LTE / 5G',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Hybrid Dual SIM (Nano-SIM) + eSIM',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Loa kép Stereo hỗ trợ Dolby Atmos',
        headphone_jack_35mm: false,
        audio_features: 'Voice Focus, Dolby Atmos',
      },
      regulatory: {
        fcc_approval: 'FCC ID A3LSMA556E',
        sar_head: '0.68 W/kg',
        sar_body: '1.04 W/kg',
      },
    },
    key_specs: {
      screen: '6.6" Super AMOLED 120Hz',
      chip: 'Exynos 1480 (4 nm)',
      camera: '50MP OIS + 12MP Ultrawide + 5MP Macro',
      battery: '5000 mAh (25W)',
      storage: '256GB',
      ram: '8GB',
    },
    retract_spec_fields: [
      'cellular.bands_5g',
      'connectivity.bluetooth',
      'regulatory.certifications',
    ],
  },

  // 4. Xiaomi 14 Ultra 5G 16GB/512GB (Quad Camera Leica 1-inch Sensor Flagship)
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: '14 Ultra',
    variant_name: '512GB',
    model_key: 'xiaomi:14-ultra:512gb',
    name: 'Xiaomi 14 Ultra 512GB',
    slug: 'xiaomi-14-ultra-512gb',
    description:
      'Xiaomi 14 Ultra 5G 16GB/512GB chính hãng với hệ thống 4 camera Leica Summilux 50MP cảm biến chính 1-inch Sony LYT-900 khẩu độ biến thiên vô cấp f/1.63-f/4.0, Snapdragon 8 Gen 3 và sạc nhanh 90W.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 6.73,
    battery_mah: 5000,
    has_5g: true,
    colors: ['Đen Da Thuần Chay', 'Trắng Da Thuần Chay'],
    images: [
      'https://i02.appmifile.com/685_operator_sg/23/02/2024/c2b48fb43db8715808b90e440275996e.png',
    ],
    specifications: {
      availability: {
        announced: 'February 2024',
        status: 'Available',
        prices_msrp: '29.990.000₫ (Chính hãng DGW)',
      },
      design: {
        dimensions: '161.4 x 75.3 x 9.2 mm',
        weight_g: 219.8,
        materials:
          'Xiaomi Shield Glass front, nano-tech vegan leather back, high-strength 6M42 aluminum frame',
        build: 'Khung nhôm nguyên khối Xiaomi Guardian Structure, mặt lưng da nano chống bám bẩn',
        resistance: 'IP68 dust/water resistant (up to 1.5m for 30 min)',
        biometrics: 'Optical under-display fingerprint, AI Face unlock',
        keys: 'Volume rocker, Textured Power button',
        colors: ['Đen Da Thuần Chay', 'Trắng Da Thuần Chay'],
      },
      display: {
        size_inch: 6.73,
        type: 'LTPO AMOLED, 68B colors, 120Hz (1-120Hz), Dolby Vision, HDR10+, 3000 nits (peak)',
        resolution: '1440 x 3200 pixels, 20:9 ratio (~522 ppi)',
        refresh_rate_hz: 120,
        ppi: 522,
        protection: 'Xiaomi Shield Glass (bền gấp 10 lần khi rơi)',
        features: 'All Around Liquid Display, 1920Hz PWM dimming, Original Color PRO',
      },
      hardware: {
        chipset: 'Qualcomm SM8650-AB Snapdragon 8 Gen 3 (4 nm)',
        cpu: 'Octa-core (1x3.3 GHz Cortex-X4 & 3x3.2 GHz Cortex-A720 & 2x3.0 GHz Cortex-A720 & 2x2.3 GHz Cortex-A520)',
        gpu: 'Adreno 750',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: 'Không hỗ trợ thẻ nhớ (UFS 4.0)',
        os: 'Android 14, Xiaomi HyperOS',
      },
      battery: {
        capacity_mah: 5000,
        type: 'Li-Po 5000 mAh, non-removable',
        charging:
          '90W wired HyperCharge (100% in 33 min), 80W wireless HyperCharge, 10W reverse wireless',
        fast_charging_w: 90,
        reverse_charging: true,
      },
      camera: {
        rear_setup: 'Quad Camera (Leica Summilux)',
        main_camera:
          '50 MP, f/1.63-f/4.0 (stepless variable aperture), 23mm (wide), 1.0"-type (Sony LYT-900), 1.6µm, multi-directional PDAF, Laser AF, OIS',
        second_camera:
          '50 MP, f/1.8, 75mm (floating telephoto), 1/2.51" (IMX858), Dual-Pixel PDAF (10cm telemacro), OIS, 3.2x optical zoom',
        third_camera:
          '50 MP, f/2.5, 120mm (periscope telephoto), 1/2.51" (IMX858), Dual-Pixel PDAF (30cm macro), OIS, 5x optical zoom',
        fourth_camera:
          '50 MP, f/1.8, 12mm, 122˚ (ultrawide), 1/2.51" (IMX858), Dual-Pixel PDAF (5cm macro)',
        front_camera: '32 MP, f/2.0, 22mm (wide), 0.7µm',
        flash: 'Dual-LED flash, HDR, Leica Authentic & Vibrant styles',
        video_recording:
          '8K@24/30fps, 4K@24/30/60/120fps, 1080p@30/60/120/240/480/960/1920fps, gyro-EIS, Dolby Vision HDR 10-bit rec., 4-mic array',
      },
      connectivity: {
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7, tri-band, Wi-Fi Direct',
        usb: 'USB Type-C 3.2 Gen 2 (10Gbps), DisplayPort, OTG',
        sensors:
          'Fingerprint (under display), accelerometer, proximity, gyro, compass, barometer, color spectrum',
        location: 'GPS (L1+L5), GLONASS (G1), BDS (B1I+B1c+B2a), GALILEO (E1+E5a), QZSS (L1+L5)',
        nfc: true,
        other: 'Infrared blaster (hồng ngoại điều khiển thiết bị), Two-way satellite communication',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          '5G NR n1/n2/n3/n5/n7/n8/n20/n28/n38/n40/n41/n48/n66/n77/n78/n79 (n66 varies by region)',
        bands_4g: 'LTE-A Cat20',
        technology: 'GSM / CDMA / HSPA / EVDO / LTE / 5G',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Dual SIM (Nano-SIM, dual stand-by)',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Loa kép Stereo chuẩn Hi-Res & Dolby Atmos',
        headphone_jack_35mm: false,
        audio_features: '24-bit/192kHz Hi-Res & Hi-Res Wireless audio, Snapdragon Sound',
      },
      regulatory: {
        fcc_approval: 'FCC ID 2AFZZPN82G',
        sar_head: '0.99 W/kg',
        sar_body: '1.19 W/kg',
      },
    },
    key_specs: {
      screen: '6.73" LTPO AMOLED 120Hz (3000 nits)',
      chip: 'Snapdragon 8 Gen 3',
      camera: 'Quad 50MP Leica Summilux (1-inch LYT-900)',
      battery: '5000 mAh (90W Wired / 80W Wireless)',
      storage: '512GB',
      ram: '16GB',
    },
    sources: {
      'cellular.bands_5g': 'https://www.mi.com/global/product/xiaomi-14-ultra/specs/',
    },
    retract_spec_fields: ['connectivity.bluetooth', 'regulatory.certifications'],
  },

  // 5. OPPO Find X8 5G 16GB/256GB (Hasselblad Triple Periscope Flagship)
  {
    categorySlug: 'smartphones',
    brand: 'OPPO',
    model: 'Find X8',
    variant_name: '256GB',
    model_key: 'oppo:find-x8:256gb',
    name: 'OPPO Find X8 256GB',
    slug: 'oppo-find-x8-256gb',
    description:
      'OPPO Find X8 5G 16GB/256GB trang bị vi xử lý MediaTek Dimensity 9400 (3nm), hệ thống 3 camera 50MP Hasselblad với tiềm vọng W-prism 3x siêu mỏng và viên pin Silicon-Carbon 5630mAh.',
    ram_gb: 16,
    storage_gb: 256,
    screen_size_inch: 6.59,
    battery_mah: 5630,
    has_5g: true,
    colors: ['Xám Tinh Tú', 'Đen Không Gian', 'Hồng Vỏ Sò'],
    images: [
      'https://image.oppo.com/content/dam/oppo/common/mkt/v2-2/find-x8-series/navigation/find-x8-grey-440-440.png',
    ],
    specifications: {
      availability: {
        announced: 'October 2024',
        status: 'Available',
        prices_msrp: '22.990.000₫ (Chính hãng OPPO VN)',
      },
      design: {
        dimensions: '157.4 x 74.3 x 7.85 mm',
        weight_g: 193,
        materials: 'Corning Gorilla Glass 7i front/back, aerospace aluminum frame',
        build: 'Thiết kế phẳng siêu mỏng 7.85mm, cụm camera Cosmos Ring cân đối',
        resistance: 'IP68 / IP69 dust/water resistant (chịu tia nước áp lực cao 80°C)',
        biometrics: 'Optical under-display fingerprint, Face unlock',
        keys: 'Alert Slider 3 chế độ, Volume rocker, Power key',
        colors: ['Xám Tinh Tú', 'Đen Không Gian', 'Hồng Vỏ Sò'],
      },
      display: {
        size_inch: 6.59,
        type: 'LTPO AMOLED, 1B colors, 120Hz, Dolby Vision, HDR10+, 1600 nits (HBM), 4500 nits (peak)',
        resolution: '1256 x 2760 pixels, 19.8:9 ratio (~460 ppi)',
        refresh_rate_hz: 120,
        ppi: 460,
        protection: 'Corning Gorilla Glass 7i',
        features: 'Viền đối xứng 1.45mm, 3840Hz PWM dimming bảo vệ mắt',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 9400 (3 nm)',
        cpu: 'Octa-core (1x3.63 GHz Cortex-X925 & 3x3.3 GHz Cortex-X4 & 4x2.4 GHz Cortex-A720)',
        gpu: 'Immortalis-G925 MC12',
        ram_gb: 16,
        storage_gb: 256,
        storage_expansion: 'Không hỗ trợ thẻ nhớ (UFS 4.0)',
        os: 'Android 15, ColorOS 15',
      },
      battery: {
        capacity_mah: 5630,
        type: 'Silicon-Carbon (Si/C) 5630 mAh, non-removable',
        charging: '80W wired SUPERVOOC, 50W wireless AIRVOOC, 10W reverse wireless',
        fast_charging_w: 80,
        reverse_charging: true,
      },
      camera: {
        rear_setup: 'Triple Camera (Hasselblad Master)',
        main_camera:
          '50 MP, f/1.8, 24mm (wide), 1/1.56" (Sony LYT-700), multi-directional PDAF, OIS',
        second_camera:
          '50 MP, f/2.6, 73mm (periscope telephoto W-prism), 1/1.95" (Sony LYT-600), multi-directional PDAF, OIS, 3x optical zoom',
        third_camera: '50 MP, f/2.0, 15mm, 120˚ (ultrawide), 1/2.75" (Samsung JN5), PDAF',
        front_camera: '32 MP, f/2.4, 21mm (wide), 1/2.74"',
        flash: 'LED flash, Hasselblad Color Calibration, panorama',
        video_recording: '4K@30/60fps (Dolby Vision 10-bit), 1080p@30/60/240fps, gyro-EIS',
      },
      connectivity: {
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6/7, tri-band',
        usb: 'USB Type-C 3.0, OTG',
        sensors:
          'Fingerprint (under display), accelerometer, gyro, proximity, compass, color spectrum',
        location: 'Dual-band GPS (L1+L5), BDS, GALILEO, QZSS, GLONASS',
        nfc: true,
        other: 'Infrared port, O+ Connect chia sẻ nhanh với iPhone/Mac',
      },
      cellular: {
        has_5g: true,
        bands_5g: '5G NR n1/n2/n3/n5/n7/n8/n12/n20/n28/n38/n40/n41/n66/n77/n78',
        bands_4g: 'LTE-A',
        technology: 'GSM / HSPA / LTE / 5G',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Nano-SIM + eSIM (dual SIM)',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Loa kép Stereo',
        headphone_jack_35mm: false,
        audio_features: 'Hi-Res Audio, OReality Audio',
      },
      regulatory: {
        fcc_approval: 'CPH2651',
        sar_head: '0.98 W/kg',
        sar_body: '1.12 W/kg',
      },
    },
    key_specs: {
      screen: '6.59" LTPO AMOLED 120Hz (4500 nits)',
      chip: 'MediaTek Dimensity 9400 (3 nm)',
      camera: 'Triple 50MP Hasselblad (3x W-Prism)',
      battery: '5630 mAh Si/C (80W SUPERVOOC)',
      storage: '256GB',
      ram: '16GB',
    },
    sources: {
      'cellular.bands_5g': 'https://www.oppo.com/vn/smartphones/series-find-x/find-x8/specs/',
      'cellular.sim_type': 'https://www.oppo.com/vn/smartphones/series-find-x/find-x8/specs/',
    },
    retract_spec_fields: ['connectivity.bluetooth', 'regulatory.certifications'],
  },

  // 6. Apple iPad Pro M4 11 inch Wi-Fi 256GB (Tablets Flagship)
  {
    categorySlug: 'tablets',
    brand: 'Apple',
    model: 'iPad Pro M4 11 inch',
    variant_name: '256GB',
    model_key: 'apple:ipad-pro-m4-11:256gb',
    name: 'Apple iPad Pro M4 11 inch 256GB',
    slug: 'apple-ipad-pro-m4-11-inch-256gb',
    description:
      'Máy tính bảng Apple iPad Pro M4 11 inch Wi-Fi 256GB với màn hình Ultra Retina XDR Tandem OLED 120Hz, thiết kế siêu mỏng 5.3mm và chip Apple M4 mạnh mẽ.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 11.0,
    battery_mah: 8160,
    has_5g: false,
    colors: ['Đen Không Gian', 'Bạc'],
    images: [
      'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/ipad-pro-finish-select-202405-11inch-spaceblack-wifi?wid=800&hei=800&fmt=jpeg',
    ],
    specifications: {
      availability: {
        announced: 'May 2024',
        status: 'Available',
        prices_msrp: '28.990.000₫ (VN/A)',
      },
      design: {
        dimensions: '249.7 x 177.5 x 5.3 mm',
        weight_g: 444,
        materials: 'Scratch-resistant glass front, 100% recycled aluminum unibody',
        build: 'Thân nhôm nguyên khối siêu mỏng 5.3mm, hỗ trợ Apple Pencil Pro & Magic Keyboard',
        resistance: 'Oleophobic anti-fingerprint coating',
        biometrics: '3D Face ID (đặt ở cạnh ngang Landscape)',
        keys: 'Top button, Volume buttons, Smart Connector, Magnetic connector',
        colors: ['Đen Không Gian', 'Bạc'],
      },
      display: {
        size_inch: 11.0,
        type: 'Ultra Retina XDR Tandem OLED, ProMotion 10-120Hz, HDR10, Dolby Vision, 1000 nits (SDR), 1600 nits (HDR)',
        resolution: '1668 x 2420 pixels, 3:2 ratio (~264 ppi)',
        refresh_rate_hz: 120,
        ppi: 264,
        protection: 'Scratch-resistant glass, oleophobic coating',
        features: 'ProMotion 120Hz, Wide color (P3), True Tone, Reference Mode',
      },
      hardware: {
        chipset: 'Apple M4 (3 nm)',
        cpu: '9-core CPU (3 performance cores + 6 efficiency cores)',
        gpu: 'Apple M4 10-core GPU with Hardware Ray Tracing',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'Không hỗ trợ thẻ nhớ',
        os: 'iPadOS 18',
      },
      battery: {
        capacity_mah: 8160,
        type: 'Li-Po 31.29 Wh (8160 mAh), non-removable',
        charging: '30W wired USB-C PD',
        fast_charging_w: 30,
        reverse_charging: true,
      },
      camera: {
        rear_setup: 'Single Camera + LiDAR',
        main_camera: '12 MP, f/1.8, (wide), dual pixel PDAF',
        second_camera: 'TOF 3D LiDAR scanner (depth & AR)',
        front_camera: '12 MP, f/2.0, 122˚ (ultrawide Landscape Center Stage) + Face ID',
        flash: 'Adaptive True Tone flash',
        video_recording: '4K@24/25/30/60fps, ProRes 4K@30fps, 1080p@25/30/60/120/240fps, gyro-EIS',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e, dual-band (2.4GHz & 5GHz & 6GHz), MIMO',
        usb: 'Thunderbolt 3 / USB4 (40Gbps), DisplayPort, magnetic Smart Connector',
        sensors:
          'Face ID, LiDAR scanner, accelerometer, 3-axis gyro, barometer, dual ambient light sensors',
        location: 'Digital compass, Wi-Fi, iBeacon microlocation',
        nfc: false,
        other: 'Hỗ trợ Apple Pencil Pro (bóp & xoay thân bút)',
      },
      cellular: {
        has_5g: false,
      },
      multimedia: {
        loudspeaker: 'Hệ thống 4 loa Four-speaker audio chuẩn phòng thu',
        headphone_jack_35mm: false,
        audio_features: '4 studio-quality microphones, Spatial Audio, Dolby Atmos',
      },
      regulatory: {
        fcc_approval: 'FCC ID BCG-A2836',
        sar_body: '0.95 W/kg',
      },
    },
    key_specs: {
      screen: '11.0" Ultra Retina XDR Tandem OLED 120Hz',
      chip: 'Apple M4 (9-core CPU / 10-core GPU)',
      camera: '12MP Wide + LiDAR + 12MP Center Stage',
      battery: '31.29 Wh / 8160 mAh (10h)',
      storage: '256GB',
      ram: '8GB',
    },
    sources: {
      'connectivity.bluetooth': 'https://support.apple.com/en-us/119892',
    },
    retract_spec_fields: [
      'cellular.technology',
      'cellular.sim_type',
      'cellular.volte',
      'cellular.vowifi',
      'regulatory.certifications',
    ],
  },

  // 7. Apple MacBook Air 13 inch M3 16GB/256GB (Laptops Flagship)
  {
    categorySlug: 'laptops',
    brand: 'Apple',
    model: 'MacBook Air M3 13 inch',
    variant_name: '256GB',
    model_key: 'apple:macbook-air-m3-13:256gb',
    name: 'Apple MacBook Air M3 13 inch 256GB',
    slug: 'apple-macbook-air-m3-13-inch-256gb',
    description:
      'Laptop Apple MacBook Air 13.6 inch chip M3 (8-core CPU, 8-core GPU), phiên bản nâng cấp 16GB Unified Memory chuẩn mới của Apple, 256GB SSD, thời lượng pin 18 giờ.',
    ram_gb: 16,
    storage_gb: 256,
    screen_size_inch: 13.6,
    battery_mah: 5260,
    has_5g: false,
    colors: ['Xanh Đêm Midnight', 'Ánh Sao Starlight', 'Xám Space Gray', 'Bạc Silver'],
    images: [
      'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/mba13-midnight-select-202402?wid=800&hei=800&fmt=jpeg',
    ],
    specifications: {
      availability: {
        announced: 'March 2024 (16GB Standard Update Oct 2024)',
        status: 'Available',
        prices_msrp: '27.990.000₫ (VN/A)',
      },
      design: {
        dimensions: '304.1 x 215.0 x 11.3 mm',
        weight_g: 1240,
        materials: '100% recycled aluminum unibody with anodization seal (giảm bám vân tay)',
        build: 'Vỏ nhôm nguyên khối mỏng 11.3mm, bàn phím Magic Keyboard có đèn nền',
        resistance: 'Anodization seal chống bám dấu vân tay',
        biometrics: 'Touch ID trên nút nguồn',
        keys: '78-key Magic Keyboard + Force Touch trackpad + Touch ID',
        colors: ['Xanh Đêm Midnight', 'Ánh Sao Starlight', 'Xám Space Gray', 'Bạc Silver'],
      },
      display: {
        size_inch: 13.6,
        type: 'Liquid Retina IPS LED-backlit display, 1B colors, 500 nits, Wide color (P3), True Tone',
        resolution: '2560 x 1664 pixels (~224 ppi)',
        refresh_rate_hz: 60,
        ppi: 224,
        protection: 'Hard-coated anti-reflective glass',
        features: 'True Tone, P3 Wide Color, hỗ trợ xuất 2 màn hình rời 6K/5K khi gập máy',
      },
      hardware: {
        chipset: 'Apple M3 (3 nm)',
        cpu: '8-core CPU (4 performance cores + 4 efficiency cores), 16-core Neural Engine',
        gpu: 'Apple M3 8-core GPU (Hardware-accelerated ray tracing & mesh shading)',
        ram_gb: 16,
        storage_gb: 256,
        storage_expansion: 'Không hỗ trợ nâng cấp (Unified Memory & NVMe SSD)',
        os: 'macOS Sequoia',
      },
      battery: {
        capacity_mah: 5260,
        type: 'Li-Po 52.6 Wh, built-in (lên tới 18 giờ xem video)',
        charging: '70W fast charge qua cổng MagSafe 3 hoặc USB-C PD (kèm sạc 30W/35W)',
        fast_charging_w: 70,
        reverse_charging: true,
      },
      camera: {
        front_camera: '1080p FaceTime HD (f/2.0)',
        video_recording: '1080p@30fps HD video recording',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 6E (802.11ax)',
        usb: '2x Thunderbolt / USB 4 (up to 40Gb/s, DisplayPort, Charging) + MagSafe 3',
        sensors: 'Touch ID sensor, Ambient light sensor, Hall sensor',
        location: 'Wi-Fi positioning',
        nfc: false,
        other: 'Hỗ trợ tai nghe trở kháng cao qua cổng 3.5mm',
      },
      cellular: {
        has_5g: false,
      },
      multimedia: {
        loudspeaker: 'Hệ thống 4 loa Four-speaker sound system',
        headphone_jack_35mm: true,
        audio_features:
          'Spatial Audio with Dolby Atmos, 3.5mm headphone jack with high-impedance support',
      },
      regulatory: {
        fcc_approval: 'FCC ID BCGA3113',
      },
    },
    key_specs: {
      screen: '13.6" Liquid Retina (2560x1664, 500 nits)',
      chip: 'Apple M3 (8-core CPU / 8-core GPU)',
      camera: '1080p FaceTime HD',
      battery: '52.6 Wh (Lên tới 18 giờ, MagSafe 3)',
      storage: '256GB',
      ram: '16GB',
    },
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'cellular.technology',
      'cellular.sim_type',
      'cellular.volte',
      'cellular.vowifi',
      'regulatory.certifications',
    ],
  },

  // 8. Apple iPhone 16 Pro 256GB (Compact Flagship - Triple Camera 5x)
  {
    categorySlug: 'smartphones',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    variant_name: '256GB',
    model_key: 'apple:iphone-16-pro:256gb',
    name: 'Apple iPhone 16 Pro 256GB',
    slug: 'apple-iphone-16-pro-256gb',
    description:
      'Apple iPhone 16 Pro 256GB VN/A với màn hình 6.3 inch ProMotion 120Hz, khung Titan cấp 5, chip A18 Pro 3nm và ống kính tiềm vọng Tetraprism zoom quang 5x tương đương bản Pro Max.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.3,
    battery_mah: 3582,
    has_5g: true,
    colors: ['Titan Sa Mạc', 'Titan Tự Nhiên', 'Titan Trắng', 'Titan Đen'],
    images: [
      'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/iphone-16-pro-finish-select-202409-6-3inch-naturaltitanium?wid=800&hei=800&fmt=jpeg',
    ],
    specifications: {
      availability: {
        announced: 'September 2024',
        status: 'Available',
        prices_msrp: '31.990.000₫ (VN/A)',
      },
      design: {
        dimensions: '149.6 x 71.5 x 8.25 mm',
        weight_g: 199,
        materials: 'Ceramic Shield (2024) front, textured matte glass back, Grade 5 Titanium frame',
        build: 'Khung Titan cấp 5 nhỏ gọn vừa tay, tản nhiệt graphite & nhôm tái chế',
        resistance: 'IP68 dust/water resistant (up to 6m for 30 min)',
        biometrics: '3D Face ID (TrueDepth camera)',
        keys: 'Action Button, Camera Control, Volume, Side Power button',
        colors: ['Titan Sa Mạc', 'Titan Tự Nhiên', 'Titan Trắng', 'Titan Đen'],
      },
      display: {
        size_inch: 6.3,
        type: 'LTPO Super Retina XDR OLED, ProMotion 120Hz, HDR10, Dolby Vision, 2000 nits (peak)',
        resolution: '1206 x 2622 pixels, 19.5:9 ratio (~460 ppi)',
        refresh_rate_hz: 120,
        ppi: 460,
        protection: 'Ceramic Shield glass (2024 generation)',
        features: 'Always-On display, Dynamic Island, ProMotion 1-120Hz, True Tone',
      },
      hardware: {
        chipset: 'Apple A18 Pro (3 nm N3E)',
        cpu: 'Hexa-core (2x4.05 GHz performance + 4x2.42 GHz efficiency)',
        gpu: 'Apple GPU (6-core graphics with hardware ray tracing)',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'Không hỗ trợ thẻ nhớ (NVMe)',
        os: 'iOS 18 (hỗ trợ Apple Intelligence)',
      },
      battery: {
        capacity_mah: 3582,
        type: 'Li-Ion 3582 mAh, non-removable',
        charging: '30W wired PD2.0, 25W MagSafe wireless, 15W Qi2 wireless',
        fast_charging_w: 30,
        reverse_charging: true,
      },
      camera: {
        rear_setup: 'Triple Camera',
        main_camera:
          '48 MP, f/1.78, 24mm (wide), 1/1.28", dual pixel PDAF, second-gen sensor-shift OIS',
        second_camera:
          '12 MP, f/2.8, 120mm (periscope telephoto), 3D sensor-shift OIS, 5x optical zoom',
        third_camera: '48 MP, f/2.2, 13mm, 120˚ (ultrawide), PDAF + TOF 3D LiDAR scanner',
        front_camera: '12 MP, f/1.9, 23mm (wide), PDAF, OIS + SL 3D',
        flash: 'Adaptive True Tone LED flash, HDR',
        video_recording:
          '4K@24/25/30/60/100/120fps (Dolby Vision), ProRes, Apple Log, Spatial Video',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7, tri-band',
        usb: 'USB Type-C 3.2 Gen 2 (10Gbps), DisplayPort',
        sensors: 'Face ID, LiDAR scanner, accelerometer, gyro, proximity, compass, barometer',
        location: 'Dual-frequency GPS (L1+L5), GLONASS, GALILEO, BDS, QZSS',
        nfc: true,
        other: 'Ultra Wideband (UWB) gen2 chip, Emergency SOS via satellite',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD-5G NR n1/n2/n3/n5/n7/n8/n12/n14/n20/n25/n26/n28/n29/n30/n66/n70/n71/n75/n76; TDD-5G NR n38/n40/n41/n48/n53/n77/n78/n79',
        bands_4g: 'Gigabit LTE with 4x4 MIMO',
        technology: 'GSM / CDMA / HSPA / EVDO / LTE / 5G',
        data_speed: 'HSPA, LTE-A, 5G',
        sim_type: '1 Nano-SIM + eSIM',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Loa kép Stereo + 4 micro chuẩn phòng thu',
        headphone_jack_35mm: false,
        audio_features: 'Spatial Audio, Audio Mix, Dolby Atmos',
      },
      regulatory: {
        fcc_approval: 'FCC ID BCG-E8694A',
        sar_head: '1.09 W/kg',
        sar_body: '1.19 W/kg',
      },
    },
    key_specs: {
      screen: '6.3" LTPO Super Retina XDR 120Hz',
      chip: 'Apple A18 Pro (3 nm)',
      camera: '48MP Fusion + 48MP Ultrawide + 12MP 5x',
      battery: '3582 mAh (30W PD / 25W MagSafe)',
      storage: '256GB',
      ram: '8GB',
    },
    sources: {
      'cellular.bands_5g': 'https://support.apple.com/vi-vn/121031',
      'connectivity.bluetooth': 'https://support.apple.com/en-us/121031',
      'regulatory.sar_head': 'https://www.apple.com/legal/rfexposure/iphone17,1/en/',
      'regulatory.sar_body': 'https://www.apple.com/legal/rfexposure/iphone17,1/en/',
    },
    retract_spec_fields: ['regulatory.certifications'],
  },

  // 9. Apple Watch Series 10 42mm GPS Viền Nhôm (Smartwatches Flagship)
  {
    categorySlug: 'smartwatches',
    brand: 'Apple',
    model: 'Watch Series 10 42mm GPS',
    variant_name: '64GB',
    model_key: 'apple:watch-series-10-42mm:64gb',
    name: 'Apple Watch Series 10 42mm GPS 64GB',
    slug: 'apple-watch-series-10-42mm-gps-64gb',
    description:
      'Đồng hồ thông minh Apple Watch Series 10 42mm GPS viền nhôm thiết kế mỏng nhất lịch sử (9.7mm), màn hình OLED góc rộng sáng hơn 40%, chip S10 SiP và sạc nhanh 80% trong 30 phút.',
    ram_gb: 2,
    storage_gb: 64,
    screen_size_inch: 1.77,
    battery_mah: 327,
    has_5g: false,
    colors: ['Đen Bóng Jet Black', 'Vàng Hồng Rose Gold', 'Bạc Silver'],
    images: [
      'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/s10-case-unselect-gallery-1-202409?wid=800&hei=800&fmt=jpeg',
    ],
    specifications: {
      availability: {
        announced: 'September 2024',
        status: 'Available',
        prices_msrp: '10.990.000₫ (VN/A)',
      },
      design: {
        dimensions: '42.0 x 36.0 x 9.7 mm',
        weight_g: 30,
        materials: 'Ion-X strengthened glass front, aerospace aluminum case, metal back',
        build: 'Vỏ nhôm hoàn thiện bóng Jet Black hoặc nhám, mỏng chỉ 9.7mm',
        resistance: 'WR50 water resistant (50m) + IP6X dust resistant + Depth gauge (6m)',
        biometrics: 'Wrist Detection & Passcode, Optical Heart Sensor Gen 3',
        keys: 'Digital Crown with haptic feedback, Side button',
        colors: ['Đen Bóng Jet Black', 'Vàng Hồng Rose Gold', 'Bạc Silver'],
      },
      display: {
        size_inch: 1.77,
        type: 'Wide-angle LTPO3 OLED Always-On Retina display, 1-60Hz, 2000 nits (peak)',
        resolution: '374 x 446 pixels (~326 ppi)',
        refresh_rate_hz: 60,
        ppi: 326,
        protection: 'Ion-X front crystal glass',
        features: 'Always-On display (cập nhật kim giây mỗi 1Hz), sáng hơn 40% khi nhìn nghiêng',
      },
      hardware: {
        chipset: 'Apple S10 SiP (64-bit dual-core processor)',
        cpu: 'Dual-core S10 with 4-core Neural Engine',
        gpu: 'Apple Watch integrated GPU',
        ram_gb: 2,
        storage_gb: 64,
        storage_expansion: 'Không hỗ trợ thẻ nhớ (64GB onboard)',
        os: 'watchOS 11',
      },
      battery: {
        capacity_mah: 327,
        type: 'Li-Ion 327 mAh, non-removable (18h normal / 36h Low Power Mode)',
        charging: 'Fast wireless magnetic charging (0-80% in 30 min)',
        fast_charging_w: 15,
        reverse_charging: false,
      },
      // A watch has no camera, and its heart, ECG, depth and gesture sensors are not one. The group
      // stays as {}, as the spec audit expects of a master with no category_slug in its specs
      // (DOS/Rate#1796).
      camera: {},
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 b/g/n (2.4GHz & 5GHz)',
        usb: 'Magnetic Fast Charger to USB-C Cable',
        sensors:
          'Electrical heart sensor (ECG), Optical heart sensor Gen 3, Temperature sensor, Depth gauge, Water temperature sensor, Compass, Altimeter',
        location: 'L1 GPS, GLONASS, GALILEO, QZSS, BeiDou',
        nfc: true,
        other: 'Second-generation Ultra Wideband (UWB) Precision Finding, Double Tap gesture',
      },
      cellular: {
        has_5g: false,
      },
      multimedia: {
        loudspeaker: 'Loa tích hợp phát nhạc trực tiếp (Media playback speaker)',
        headphone_jack_35mm: false,
        audio_features: 'Voice Isolation microphone, phát nhạc/podcast trực tiếp qua loa đồng hồ',
      },
      regulatory: {
        fcc_approval: 'FCC ID BCG-A2997',
        sar_head: '0.28 W/kg',
        sar_body: '0.35 W/kg',
      },
    },
    key_specs: {
      screen: '1.77" Wide-Angle LTPO3 OLED (2000 nits)',
      chip: 'Apple S10 SiP (4-core Neural Engine)',
      battery: '327 mAh (Sạc 80% trong 30 phút)',
      storage: '64GB',
      ram: '2GB',
    },
    sources: {
      'connectivity.bluetooth': 'https://support.apple.com/en-us/121202',
    },
    // Health sensors as cameras, and Wi-Fi, Bluetooth and GPS as network values on a GPS model
    // (DOS/Rate#1796).
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'camera.video_recording',
      'key_specs.camera',
      'cellular.technology',
      'cellular.sim_type',
      'cellular.volte',
      'cellular.vowifi',
      'regulatory.certifications',
    ],
  },

  // 10. Apple AirPods Pro 2 USB-C MagSafe (Earbuds Flagship)
  {
    categorySlug: 'earbuds',
    brand: 'Apple',
    model: 'AirPods Pro 2 USB-C',
    variant_name: 'Tiêu chuẩn',
    model_key: 'apple:airpods-pro-2-usbc:64gb',
    name: 'Apple AirPods Pro 2 USB-C',
    slug: 'apple-airpods-pro-2-usb-c',
    description:
      'Tai nghe chống ồn chủ động Apple AirPods Pro 2 cổng sạc MagSafe USB-C trang bị chip H2, khử tiếng ồn ANC gấp 2 lần, Adaptive Audio, chuẩn kháng bụi nước IP54 và hỗ trợ Lossless với Vision Pro.',
    ram_gb: null,
    storage_gb: null,
    screen_size_inch: null,
    battery_mah: 523,
    has_5g: false,
    colors: ['Trắng'],
    images: [
      'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/MTJV3?wid=800&hei=800&fmt=jpeg',
    ],
    specifications: {
      availability: {
        announced: 'September 2023',
        status: 'Available',
        prices_msrp: '6.190.000₫ (VN/A)',
      },
      design: {
        dimensions: '45.2 x 60.6 x 21.7 mm (Charging Case)',
        weight_g: 50.8,
        materials: 'Polycarbonate acoustic housing, silicone ear tips (XS, S, M, L)',
        build:
          'Tai nghe In-ear có đuôi cảm ứng vuốt chỉnh âm lượng, hộp sạc tích hợp móc dây đeo & loa',
        resistance: 'IP54 dust, sweat, and water resistant (cả tai nghe và hộp sạc)',
        keys: 'Touch Control stem (nhấn & vuốt tăng giảm âm lượng)',
        colors: ['Trắng'],
      },
      // Earbuds have no display, cameras or cellular network. The groups stay as {}, as the
      // spec audit expects of a master with no category_slug in its specs (DOS/Rate#1793).
      display: {},
      hardware: {
        chipset: 'Apple H2 headphone chip + Apple U1 chip (trong hộp sạc MagSafe)',
      },
      battery: {
        capacity_mah: 523,
        type: 'Li-Ion 523 mAh (Case) + 2x 49.7 mAh (Buds) - 6h nghe liên tục / 30h kèm hộp sạc',
        charging: 'USB-C, MagSafe, Apple Watch charger, hoặc chuẩn Qi (5 phút sạc nghe được 1 giờ)',
        fast_charging_w: 5,
        reverse_charging: false,
      },
      camera: {},
      connectivity: {
        bluetooth: '5.3',
        usb: 'USB Type-C charging port',
        sensors:
          'Skin-detect sensor, motion-detecting accelerometer, speech-detecting accelerometer, touch control',
        other:
          'Conversation Awareness (tự giảm nhạc khi người dùng bắt đầu nói chuyện), Hearing Aid & Hearing Test',
      },
      cellular: {},
      multimedia: {
        loudspeaker: 'Custom high-excursion Apple driver + Custom high dynamic range amplifier',
        audio_features:
          'Active Noise Cancellation (2x), Adaptive Transparency, Personalized Spatial Audio with dynamic head tracking',
      },
      regulatory: {
        fcc_approval: 'FCC ID BCG-A3047 / A3048',
        sar_head: '0.09 W/kg',
      },
    },
    key_specs: {
      chip: 'Apple H2 + Apple U1 Ultra Wideband',
      battery: '6h tai nghe / 30h hộp sạc (523 mAh)',
    },
    sources: {
      'connectivity.bluetooth': 'https://support.apple.com/en-us/111836',
    },
    // Template text an earlier version of this seed wrote: a display, cameras, a cellular
    // network and phone hardware earbuds do not have (DOS/Rate#1793).
    retract_spec_fields: [
      'design.biometrics',
      'display.size_inch',
      'display.type',
      'display.resolution',
      'display.refresh_rate_hz',
      'display.ppi',
      'display.protection',
      'display.features',
      'hardware.cpu',
      'hardware.gpu',
      'hardware.ram_gb',
      'hardware.storage_gb',
      'hardware.storage_expansion',
      'hardware.os',
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'camera.video_recording',
      'connectivity.wlan',
      'connectivity.location',
      'connectivity.nfc',
      'cellular.has_5g',
      'cellular.technology',
      'cellular.sim_type',
      'cellular.volte',
      'cellular.vowifi',
      'multimedia.headphone_jack_35mm',
      'regulatory.certifications',
      'key_specs.screen',
      'key_specs.camera',
      'key_specs.storage',
      'key_specs.ram',
    ],
  },

  // 11. Samsung Galaxy Tab S10 Ultra 5G 256GB (Tablet Flagship)
  {
    categorySlug: 'tablets',
    brand: 'Samsung',
    model: 'Galaxy Tab S10 Ultra',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-tab-s10-ultra:256gb',
    name: 'Samsung Galaxy Tab S10 Ultra 5G 256GB',
    slug: 'samsung-galaxy-tab-s10-ultra-5g-256gb',
    description:
      'Máy tính bảng Samsung Galaxy Tab S10 Ultra 5G màn hình Dynamic AMOLED 2X 14.6 inch phủ chống chói Anti-Reflection, chip Dimensity 9300+ tối ưu Galaxy AI, kèm bút S Pen chuẩn kháng nước IP68.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 14.6,
    battery_mah: 11200,
    has_5g: true,
    colors: ['Xám Moonstone', 'Bạc Platinum'],
    images: [
      'https://images.samsung.com/is/image/samsung/p6pim/vn/sm-x926bzaaxxv/gallery/vn-galaxy-tab-s10-ultra-sm-x926-sm-x926bzaaxxv-543681122?$650_519_PNG$',
    ],
    specifications: {
      availability: {
        announced: 'September 2024',
        status: 'Available',
        prices_msrp: '33.990.000₫ (12GB/256GB 5G)',
      },
      design: {
        dimensions: '326.4 x 208.6 x 5.4 mm',
        weight_g: 718,
        materials: 'Corning Gorilla Glass front, Enhanced Armor Aluminum unibody',
        build: 'Khung nhôm nguyên khối siêu mỏng 5.4mm kèm rãnh sạc từ tính cho bút S Pen',
        resistance: 'IP68 dust/water resistant (up to 1.5m for 30 min, cả máy và bút S Pen)',
        biometrics: 'Fingerprint (under display, optical), Face recognition',
        keys: 'Power, Volume, Galaxy AI Key trên Book Cover Keyboard',
        colors: ['Xám Moonstone', 'Bạc Platinum'],
      },
      display: {
        size_inch: 14.6,
        type: 'Dynamic AMOLED 2X, 120Hz, HDR10+, Anti-Reflection coating',
        resolution: '1848 x 2960 pixels (~239 ppi)',
        refresh_rate_hz: 120,
        ppi: 239,
        protection: 'Corning Gorilla Glass + Anti-Reflection',
        features: 'Vision Booster, S Pen low-latency 2.8ms, Multi-Window DeX Mode',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 9300+ (4 nm)',
        cpu: 'Octa-core (1x3.4 GHz Cortex-X4 & 3x2.8 GHz Cortex-X4 & 4x2.0 GHz Cortex-A720)',
        gpu: 'Immortalis-G720 MC12',
        ram_gb: 12,
        storage_gb: 256,
        storage_expansion: 'microSDXC (dedicated slot up to 1.5TB)',
        os: 'Android 14, One UI 6.1.1 (7 năm cập nhật bảo mật & OS)',
      },
      battery: {
        capacity_mah: 11200,
        type: 'Li-Po 11200 mAh, non-removable',
        charging: '45W wired Super Fast Charging 2.0 (QC2.0 / PD3.0)',
        fast_charging_w: 45,
        reverse_charging: true,
      },
      camera: {
        rear_setup: 'Dual Camera',
        main_camera: '13 MP, f/2.0, 26mm (wide), AF',
        second_camera: '8 MP, f/2.2 (ultrawide)',
        front_camera: '12 MP, f/2.2, 26mm (wide) + 12 MP, f/2.4, 120˚ (ultrawide, Auto Framing)',
        flash: 'LED flash, HDR, panorama',
        video_recording: '4K@30fps, 1080p@30fps',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7, tri-band, Wi-Fi Direct',
        usb: 'USB Type-C 3.2, magnetic POGO connector',
        sensors: 'Fingerprint (under display, optical), accelerometer, gyro, proximity, compass',
        location: 'GPS, GLONASS, BDS, GALILEO',
        nfc: false,
        other: 'Samsung DeX (Wireless & Wired), S Pen Bluetooth Air Actions',
      },
      cellular: {
        has_5g: true,
        bands_5g: '5G (Sub-6)',
        bands_4g: 'LTE Cat20',
        technology: 'GSM / HSPA / LTE / 5G',
        sim_type: 'Nano-SIM and eSIM',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Quad stereo speakers tuned by AKG',
        headphone_jack_35mm: false,
        audio_features: 'Dolby Atmos, 24-bit/192kHz Hi-Res audio',
      },
      regulatory: {
        fcc_approval: 'FCC ID A3LSMX926B',
        sar_body: '0.88 W/kg',
      },
    },
    key_specs: {
      screen: '14.6" Dynamic AMOLED 2X 120Hz Chống chói',
      chip: 'MediaTek Dimensity 9300+ (4 nm)',
      camera: '13MP + 8MP / Kép 12MP Trước',
      battery: '11200 mAh (Sạc nhanh 45W)',
      storage: '256GB (+ microSD 1.5TB)',
      ram: '12GB',
    },
    sources: {
      'cellular.bands_5g':
        'https://samsungmobilepress.com/media-assets/galaxy-tab-s10-ultra?tab=specs',
      'connectivity.bluetooth':
        'https://samsungmobilepress.com/media-assets/galaxy-tab-s10-ultra?tab=specs',
    },
    retract_spec_fields: ['regulatory.certifications'],
  },

  // 12. Xiaomi Pad 6S Pro 12.4 256GB (Tablet High-Value Flagship)
  {
    categorySlug: 'tablets',
    brand: 'Xiaomi',
    model: 'Pad 6S Pro',
    variant_name: '256GB',
    model_key: 'xiaomi:pad-6s-pro:256gb',
    name: 'Xiaomi Pad 6S Pro 12.4 256GB',
    slug: 'xiaomi-pad-6s-pro-256gb',
    description:
      'Máy tính bảng Xiaomi Pad 6S Pro màn hình 12.4 inch 3K tỉ lệ 3:2 tần số quét 144Hz, vi xử lý Snapdragon 8 Gen 2, hệ thống 6 loa Dolby Atmos và pin 10.000mAh sạc siêu nhanh HyperCharge 120W.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 12.4,
    battery_mah: 10000,
    has_5g: false,
    colors: ['Xám Graphite'],
    images: [
      'https://i02.appmifile.com/693_operator_sg/22/02/2024/e26b49788b7960986d6d28e97f0f9d49.png',
    ],
    specifications: {
      availability: {
        announced: 'February 2024',
        status: 'Available',
        prices_msrp: '14.990.000₫ (8GB/256GB Wi-Fi)',
      },
      design: {
        dimensions: '278.7 x 191.6 x 6.3 mm',
        weight_g: 590,
        materials: 'Corning Gorilla Glass 5 front, aluminum frame, aluminum back',
        build: 'Khung nhôm nguyên khối unibody dày 6.3mm, chân kết nối từ tính POGO',
        resistance: 'All-metal unibody + Gorilla Glass 5',
        biometrics: 'Side-mounted fingerprint sensor, AI Face unlock',
        keys: 'Power (tích hợp vân tay), Volume',
        colors: ['Xám Graphite'],
      },
      display: {
        size_inch: 12.4,
        type: 'IPS LCD, 68B colors, 144Hz, HDR10, Dolby Vision, 900 nits (HBM)',
        resolution: '2032 x 3048 pixels, 3:2 ratio (~295 ppi)',
        refresh_rate_hz: 144,
        ppi: 295,
        protection: 'Corning Gorilla Glass 5',
        features: 'Tỉ lệ 3:2 tối ưu đọc tài liệu, TÜV Rheinland Low Blue Light, AdaptiveSync 7 mức',
      },
      hardware: {
        chipset: 'Qualcomm SM8550-AB Snapdragon 8 Gen 2 (4 nm)',
        cpu: 'Octa-core (1x3.2 GHz Cortex-X3 & 2x2.8 GHz Cortex-A715 & 2x2.8 GHz Cortex-A710 & 3x2.0 GHz Cortex-A510)',
        gpu: 'Adreno 740',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'Không hỗ trợ thẻ nhớ (chuẩn UFS 4.0)',
        os: 'Android 14, Xiaomi HyperOS',
      },
      battery: {
        capacity_mah: 10000,
        type: 'Li-Po 10000 mAh, non-removable',
        charging: '120W wired HyperCharge, PD3.0, QC4 (100% trong 35 phút)',
        fast_charging_w: 120,
        reverse_charging: false,
      },
      camera: {
        rear_setup: 'Dual Camera',
        main_camera: '50 MP, f/1.8, (wide), 1/2.76", PDAF',
        second_camera: '2 MP, f/2.4, (depth)',
        front_camera: '32 MP, f/2.2, (wide), FocusFrame tự động căn giữa khung hình họp trực tuyến',
        flash: 'LED flash, HDR, panorama',
        video_recording: '4K@30/60fps, 1080p@30/60fps',
      },
      connectivity: {
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6/7, dual-band, Wi-Fi Direct',
        usb: 'USB Type-C 3.2 Gen 1, DisplayPort, accessory connector',
        sensors: 'Fingerprint (side-mounted), accelerometer, gyro, proximity, compass',
        location: 'Wi-Fi & Network positioning',
        nfc: true,
        other: 'NFC một chạm truyền file Xiaomi Interconnectivity, 6-speaker array',
      },
      cellular: {
        has_5g: false,
      },
      multimedia: {
        loudspeaker: '6 loa Stereo (4 woofer + 2 tweeter)',
        headphone_jack_35mm: false,
        audio_features: 'Dolby Atmos, 24-bit/192kHz Hi-Res & Hi-Res Wireless audio',
      },
      regulatory: {
        fcc_approval: 'CE / CMIIT ID 2024AP1092',
        sar_body: '0.72 W/kg',
      },
    },
    key_specs: {
      screen: '12.4" 3K 144Hz (Tỉ lệ 3:2, 900 nits)',
      chip: 'Snapdragon 8 Gen 2 (4 nm)',
      camera: '50MP Sau / 32MP FocusFrame Trước',
      battery: '10000 mAh (HyperCharge 120W)',
      storage: '256GB UFS 4.0',
      ram: '8GB LPDDR5X',
    },
    retract_spec_fields: [
      'connectivity.bluetooth',
      'cellular.technology',
      'cellular.sim_type',
      'cellular.volte',
      'cellular.vowifi',
      'regulatory.certifications',
    ],
  },

  // 13. ASUS Zenbook S 14 OLED UX5406 32GB/1TB (Ultrabook Copilot+ PC Flagship)
  {
    categorySlug: 'laptops',
    brand: 'Asus',
    model: 'Zenbook S 14',
    variant_name: '1TB',
    model_key: 'asus:zenbook-s-14:1024gb',
    name: 'Asus Zenbook S 14 1TB',
    slug: 'asus-zenbook-s-14-1tb',
    description:
      'Laptop siêu mỏng nhẹ ASUS Zenbook S 14 OLED (UX5406) vỏ gốm nhôm Ceraluminum nặng 1.2kg, trang bị vi xử lý Intel Core Ultra 7 258V (Lunar Lake 47 TOPS NPU), màn hình 14 inch 3K 120Hz Lumina OLED.',
    ram_gb: 32,
    storage_gb: 1024,
    screen_size_inch: 14.0,
    battery_mah: 6200,
    has_5g: false,
    colors: ['Trắng Scandinavia', 'Xám Zumaia'],
    images: ['/img/devices/apple-flagship-store-shopee.jpg'],
    specifications: {
      availability: {
        announced: 'September 2024',
        status: 'Available',
        prices_msrp: '44.990.000₫ (Core Ultra 7 258V / 32GB / 1TB)',
      },
      design: {
        dimensions: '310.3 x 214.7 x 11.9 mm',
        weight_g: 1200,
        materials: 'Ceraluminum (High-tech Ceramic + Aluminum) lid, CNC aluminum chassis',
        build: 'Khung CNC nguyên khối tích hợp lưới tản nhiệt 2.715 lỗ cắt CNC siêu mảnh 1.1cm',
        resistance: 'US MIL-STD 810H military-grade standard',
        biometrics: 'Windows Hello FHD IR Camera với nhận diện hiện diện người dùng',
        keys: 'ErgoSense backlit keyboard (1.1mm travel), Dedicated Copilot key, Smart Gesture touchpad',
        colors: ['Trắng Scandinavia', 'Xám Zumaia'],
      },
      display: {
        size_inch: 14.0,
        type: 'ASUS Lumina OLED, 120Hz, HDR True Black 500, 100% DCI-P3, Pantone Validated',
        resolution: '2880 x 1800 pixels, 16:10 ratio (3K)',
        refresh_rate_hz: 120,
        ppi: 243,
        protection: 'Corning Gorilla Glass NBT',
        features: '0.2ms response time, 70% less harmful blue light (TÜV Rheinland)',
      },
      hardware: {
        chipset: 'Intel Core Ultra 7 Processor 258V (Lunar Lake, 47 TOPS Intel AI Boost NPU)',
        cpu: '8-core (4 Performance-cores + 4 Low-Power Efficient-cores, up to 4.8 GHz, 12MB Cache)',
        gpu: 'Intel Arc 140V GPU (8 Xe2 cores)',
        ram_gb: 32,
        storage_gb: 1024,
        storage_expansion: '1TB M.2 NVMe PCIe 4.0 SSD (có thể nâng cấp)',
        os: 'Windows 11 Home Copilot+ PC bản quyền',
      },
      battery: {
        capacity_mah: 6200,
        type: '72Wh, 4-cell Li-ion (~6200 mAh)',
        charging: '65W USB-C Ultra-Miniature Adapter (Sạc nhanh 60% trong 49 phút)',
        fast_charging_w: 65,
        reverse_charging: true,
      },
      camera: {
        front_camera: '1080p FHD IR Webcam supporting Windows Studio Effects',
        video_recording: '1080p@30fps với AI Noise-Canceling 3D array microphone',
      },
      connectivity: {
        bluetooth: '5.4 Wireless Card',
        wlan: 'Wi-Fi 7 (802.11be) Tri-band 2x2',
        usb: '2x Thunderbolt 4 (DisplayPort / Power Delivery), 1x USB 3.2 Gen 2 Type-A, 1x HDMI 2.1 TMDS',
        sensors: 'AdaptiveLock presence sensor, ambient light & color sensor, Hall sensor',
        location: 'Wi-Fi positioning',
        nfc: false,
        other: '40Gbps Thunderbolt 4 dual external 4K display support',
      },
      cellular: {
        has_5g: false,
      },
      multimedia: {
        loudspeaker: 'Hệ thống 4 loa Harman Kardon (2 tweeter + 2 woofer) Smart Amp',
        headphone_jack_35mm: true,
        audio_features: 'Dolby Atmos, Cirrus Logic Smart Amplifier',
      },
      regulatory: {
        fcc_approval: 'FCC ID MSQ-BE201NG',
        certifications: 'ENERGY STAR 8.0, EPEAT Gold, RoHS, MIL-STD 810H',
      },
    },
    key_specs: {
      screen: '14.0" 3K (2880x1800) Lumina OLED 120Hz',
      chip: 'Intel Core Ultra 7 258V (47 TOPS NPU)',
      camera: '1080p FHD AiSense IR Windows Hello',
      battery: '72Wh / 6200 mAh (Sạc 65W USB-C)',
      storage: '1TB PCIe 4.0 NVMe SSD',
      ram: '32GB LPDDR5X-8533',
    },
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'cellular.technology',
      'cellular.sim_type',
      'cellular.volte',
      'cellular.vowifi',
    ],
  },

  // 14. Lenovo ThinkPad X1 Carbon Gen 12 32GB/512GB (Enterprise Ultrabook Flagship)
  {
    categorySlug: 'laptops',
    brand: 'Lenovo',
    model: 'ThinkPad X1 Carbon Gen 12',
    variant_name: '512GB',
    model_key: 'lenovo:thinkpad-x1-carbon-gen-12:512gb',
    name: 'Lenovo ThinkPad X1 Carbon Gen 12 512GB',
    slug: 'lenovo-thinkpad-x1-carbon-gen-12-512gb',
    description:
      'Laptop doanh nhân cao cấp Lenovo ThinkPad X1 Carbon Gen 12 khung sợi Carbon siêu nhẹ 1.09kg, vi xử lý Intel Core Ultra 7, màn hình 14 inch 2.8K OLED 120Hz chống chói và bàn phím TrackPoint huyền thoại.',
    ram_gb: 32,
    storage_gb: 512,
    screen_size_inch: 14.0,
    battery_mah: 4900,
    has_5g: false,
    colors: ['Đen Carbon Weave'],
    images: [
      'https://p1-ofp.static.pub/fes/cms/2023/12/13/1d45h8m10c9c6b6y5f8e1a2z3x4v5b6n7m892512.png',
    ],
    specifications: {
      availability: {
        announced: 'March 2024',
        status: 'Available',
        prices_msrp: '51.990.000₫ (Core Ultra 7 / 32GB / 512GB)',
      },
      design: {
        dimensions: '312.8 x 214.75 x 14.96 mm',
        weight_g: 1090,
        materials: 'Carbon Fiber (top), Recycled Magnesium-Aluminum (bottom)',
        build: 'Khung sợi Carbon hàng không vũ trụ mở phẳng 180 độ, bản lề thép gia cường',
        resistance: 'MIL-STD-810H military test passed (12 methods, 26 procedures)',
        biometrics: 'Match-on-Chip Fingerprint Reader on keyboard + IR Facial Recognition',
        keys: 'Spill-resistant ThinkPad backlit keyboard with TrackPoint & tactile markings',
        colors: ['Đen Carbon Weave'],
      },
      display: {
        size_inch: 14.0,
        type: '2.8K OLED, 120Hz, Anti-Glare / Anti-Reflection, 400 nits, 100% DCI-P3, Dolby Vision',
        resolution: '2880 x 1800 pixels, 16:10 ratio',
        refresh_rate_hz: 120,
        ppi: 243,
        protection: 'Anti-Glare / Anti-Reflection / Anti-Smudge coating',
        features: 'Eyesafe Certified 2.0, DisplayHDR True Black 500',
      },
      hardware: {
        chipset: 'Intel Core Ultra 7 155U (Intel AI Boost NPU)',
        cpu: '12-core (2 P-cores + 8 E-cores + 2 LPE-cores, up to 4.8 GHz, 12MB cache)',
        gpu: 'Intel Integrated Graphics',
        ram_gb: 32,
        storage_gb: 512,
        storage_expansion: 'M.2 2280 PCIe 4.0x4 NVMe SSD (hỗ trợ nâng cấp lên 2TB)',
        os: 'Windows 11 Pro 64-bit',
      },
      battery: {
        capacity_mah: 4900,
        type: '57Wh Integrated Li-Polymer (~4900 mAh)',
        charging: '65W USB-C Slim GaN Adapter (Rapid Charge 80% trong 60 phút)',
        fast_charging_w: 65,
        reverse_charging: true,
      },
      camera: {
        front_camera: '1080p FHD + IR Camera with Computer Vision Presence Detection',
        video_recording: '1080p@30fps với 2 micro 360 độ tầm xa Dolby Voice',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Intel Wi-Fi 6E AX211 / Wi-Fi 7 BE200, 2x2',
        usb: '2x Thunderbolt 4 / USB4 40Gbps, 2x USB-A 3.2 Gen 1, 1x HDMI 2.1',
        sensors: 'Ultrasonic human presence sensor, accelerometer, hall sensor',
        location: 'Wi-Fi Positioning',
        nfc: true,
        other: 'Discrete TPM 2.0, Kensington Nano Security Slot',
      },
      cellular: {
        has_5g: false,
      },
      multimedia: {
        loudspeaker: 'Stereo speakers (2W x2) hidden under keyboard',
        headphone_jack_35mm: true,
        audio_features: 'Dolby Atmos, Dolby Voice 360-degree dual-array microphones',
      },
      regulatory: {
        fcc_approval: 'FCC ID PD9AX211NG',
        certifications: 'ENERGY STAR 8.0, EPEAT Gold, TCO Certified 9.0, RoHS, MIL-STD-810H',
      },
    },
    key_specs: {
      screen: '14.0" 2.8K OLED 120Hz Chống chói (1.09 kg)',
      chip: 'Intel Core Ultra 7 155U + AI Boost NPU',
      camera: '1080p FHD + IR + Cảm biến hiện diện',
      battery: '57Wh / 4900 mAh (Rapid Charge 65W GaN)',
      storage: '512GB PCIe 4.0x4 NVMe SSD',
      ram: '32GB LPDDR5X',
    },
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'cellular.technology',
      'cellular.sim_type',
      'cellular.volte',
      'cellular.vowifi',
    ],
  },

  // 15. Apple Watch Ultra 2 49mm GPS + Cellular 64GB (Smartwatch Rugged Flagship)
  {
    categorySlug: 'smartwatches',
    brand: 'Apple',
    model: 'Watch Ultra 2',
    variant_name: '64GB',
    model_key: 'apple:watch-ultra-2:64gb',
    name: 'Apple Watch Ultra 2 49mm 64GB',
    slug: 'apple-watch-ultra-2-64gb',
    description:
      'Đồng hồ thông minh chuyên nghiệp Apple Watch Ultra 2 49mm GPS + Cellular vỏ Titan cấp độ 5, màn hình phẳng Sapphire độ sáng 3000 nits, GPS tần số kép L1+L5 và thời lượng pin lên đến 72 giờ ở chế độ nguồn điện thấp.',
    ram_gb: 2,
    storage_gb: 64,
    screen_size_inch: 1.92,
    battery_mah: 564,
    has_5g: false,
    colors: ['Titan Tự Nhiên', 'Titan Đen'],
    images: [
      'https://store.storeimages.cdn-apple.com/8756/as-images.apple.com/is/watch-ultra2-digitalmat-gallery-1-202409?wid=800&hei=800&fmt=png-alpha',
    ],
    specifications: {
      availability: {
        announced: 'September 2023 (Black Titanium September 2024)',
        status: 'Available',
        prices_msrp: '21.990.000₫ (49mm GPS + Cellular)',
      },
      design: {
        dimensions: '49 x 44 x 14.4 mm',
        weight_g: 61.4,
        materials: 'Sapphire crystal front, Ceramic/sapphire crystal back, Grade 5 Titanium frame',
        build:
          'Khung Titan cấp hàng không vũ trụ có gờ bảo vệ Digital Crown và nút Tác Vụ Action Button cam',
        resistance:
          '100m water resistant (swimproof & recreational scuba diving to 40m EN13319), IP6X, MIL-STD 810H',
        biometrics:
          '3rd-gen Optical Heart Sensor, Electrical Heart Sensor (ECG), Blood Oxygen, Wrist Temperature',
        keys: 'Action Button, Digital Crown with haptic feedback, Side button, 86dB Siren',
        colors: ['Titan Tự Nhiên', 'Titan Đen'],
      },
      display: {
        size_inch: 1.92,
        type: 'Retina LTPO2 OLED Always-On Display, 3000 nits (peak), 1 nit minimum',
        resolution: '502 x 410 pixels (~338 ppi)',
        refresh_rate_hz: 60,
        ppi: 338,
        protection: 'Flat Sapphire crystal glass',
        features: 'Night Mode tự động nhờ cảm biến ánh sáng, mặt đồng hồ Modular Ultra',
      },
      hardware: {
        chipset: 'Apple S9 SiP (64-bit dual-core processor, 5.6B transistors)',
        cpu: 'Dual-core Apple Silicon + 4-core Neural Engine',
        gpu: 'PowerVR GPU',
        ram_gb: 2,
        storage_gb: 64,
        os: 'watchOS 11',
      },
      battery: {
        capacity_mah: 564,
        type: 'Li-Ion 564 mAh, non-removable (36h sử dụng thông thường / 72h chế độ nguồn thấp)',
        charging: 'Wireless magnetic fast charging (80% trong ~60 phút)',
        fast_charging_w: 15,
        reverse_charging: false,
      },
      // A watch has no camera, and its heart, ECG, depth and gesture sensors are not one. The group
      // stays as {}, as the spec audit expects of a master with no category_slug in its specs
      // (DOS/Rate#1796).
      camera: {},
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 b/g/n, dual-band (2.4GHz & 5GHz)',
        usb: 'Magnetic Fast Charger to USB-C',
        sensors:
          'Accelerometer (up to 256 G-forces), high-dynamic-range gyroscope, barometer, altimeter, compass',
        location: 'Precision dual-frequency GPS (L1 and L5), GLONASS, GALILEO, QZSS, BDS',
        nfc: true,
        other:
          '2nd-gen Ultra Wideband (UWB) chip, Crash Detection, Fall Detection, 86dB Emergency Siren',
      },
      cellular: {
        has_5g: false,
        bands_4g: 'LTE and UMTS built-in',
        technology: 'LTE / UMTS Multi-band eSIM',
        sim_type: 'eSIM (Viettel / VinaPhone / MobiFone)',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Dual speakers (âm lượng lớn hơn 40% so với dòng Series)',
        headphone_jack_35mm: false,
        audio_features: '3-microphone array with beamforming and wind noise mitigation',
      },
      regulatory: {
        fcc_approval: 'FCC ID BCG-E8411A',
        sar_head: '0.48 W/kg',
        sar_body: '0.35 W/kg',
      },
    },
    key_specs: {
      screen: '1.92" LTPO2 OLED Sapphire Phẳng (3000 nits)',
      chip: 'Apple S9 SiP + UWB Gen 2',
      battery: '564 mAh (36h chuẩn / 72h tiết kiệm pin)',
      storage: '64GB',
      ram: '2GB',
    },
    sources: {
      'connectivity.bluetooth': 'https://support.apple.com/en-us/111832',
      // Apple Tech Specs, Connectivity: "LTE and UMTS". The Ultra 2 has no 5G (DOS/Rate#1798).
      'cellular.has_5g': 'https://support.apple.com/en-us/111832',
    },
    // Health sensors as cameras, and the internal storage as storage expansion (DOS/Rate#1796).
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'camera.video_recording',
      'key_specs.camera',
      'hardware.storage_expansion',
      'regulatory.certifications',
    ],
  },

  // 16. Samsung Galaxy Watch Ultra 47mm LTE 32GB (Smartwatch Android Flagship)
  {
    categorySlug: 'smartwatches',
    brand: 'Samsung',
    model: 'Galaxy Watch Ultra',
    variant_name: '32GB',
    model_key: 'samsung:galaxy-watch-ultra:32gb',
    name: 'Samsung Galaxy Watch Ultra 47mm 32GB',
    slug: 'samsung-galaxy-watch-ultra-32gb',
    description:
      'Đồng hồ thông minh thể thao mạo hiểm Samsung Galaxy Watch Ultra 47mm LTE khung Titanium Grade 4 chuẩn kháng nước 10ATM + IP68, vi xử lý Exynos W1000 3nm và pin 590mAh.',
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
      availability: {
        announced: 'July 2024',
        status: 'Available',
        prices_msrp: '16.990.000₫ (47mm LTE Titanium)',
      },
      design: {
        dimensions: '47.4 x 47.4 x 12.1 mm',
        weight_g: 60.5,
        materials: 'Sapphire crystal front, Titanium Grade 4 Cushion frame',
        build:
          'Thiết kế Cushion Design chống va đập kèm nút Quick Button màu cam và hệ thống ngàm dây Dynamic Lug',
        resistance:
          'IP68 + 10ATM water resistant (100m), MIL-STD-810H (hoạt động từ -20°C đến 55°C, độ cao 9000m)',
        biometrics:
          'Samsung BioActive Sensor Gen 2 (13 đèn LED): Nhịp tim, ECG, Huyết áp, BIA phân tích cơ-mỡ, AGEs Index',
        keys: 'Quick Button, Home Button, Back Button',
        colors: ['Xám Titan', 'Trắng Titan', 'Bạc Titan'],
      },
      display: {
        size_inch: 1.5,
        type: 'Super AMOLED Always-On Display, 3000 nits (peak)',
        resolution: '480 x 480 pixels (~327 ppi)',
        refresh_rate_hz: 60,
        ppi: 327,
        protection: 'Sapphire crystal glass',
        features: 'Chế độ ban đêm Night Mode tự động chuyển giao diện đỏ trong bóng tối',
      },
      hardware: {
        chipset: 'Samsung Exynos W1000 (3 nm GAA)',
        cpu: 'Penta-core (1x1.6 GHz Cortex-A78 & 4x1.5 GHz Cortex-A55)',
        gpu: 'Mali-G68 MP2',
        ram_gb: 2,
        storage_gb: 32,
        os: 'Wear OS 5, One UI Watch 6',
      },
      battery: {
        capacity_mah: 590,
        type: 'Li-Ion 590 mAh, non-removable (lên đến 100h ở chế độ Power Saving)',
        charging: '10W WPC Wireless Charging',
        fast_charging_w: 10,
        reverse_charging: false,
      },
      // A watch has no camera, and its heart, ECG, depth and gesture sensors are not one. The group
      // stays as {}, as the spec audit expects of a master with no category_slug in its specs
      // (DOS/Rate#1796).
      camera: {},
      connectivity: {
        wlan: 'Wi-Fi 802.11 a/b/g/n, dual-band (2.4GHz + 5GHz)',
        usb: 'Magnetic Wireless Charging Puck',
        sensors:
          'Accelerometer, barometer, BioActive sensor, electrical heart sensor, geomagnetic sensor, gyroscope, infrared temperature',
        location: 'Dual-Frequency GPS (L1+L5), GLONASS, GALILEO, BDS',
        nfc: true,
        other: '86dB Emergency Siren (vang xa 180m), Fall Detection, GPX Route Import',
      },
      cellular: {
        has_5g: false,
        bands_4g: 'LTE Band 1/3/5/7/8/20/28/40',
        sim_type: 'eSIM',
        volte: true,
        vowifi: true,
      },
      multimedia: {
        loudspeaker: 'Loa tích hợp công suất cao + Còi cứu hộ 86dB',
        headphone_jack_35mm: false,
        audio_features: 'Ghi âm giọng nói, phát nhạc độc lập qua tai nghe Bluetooth',
      },
      regulatory: {
        fcc_approval: 'FCC ID A3LSML705U',
        sar_head: '0.32 W/kg',
        sar_body: '0.68 W/kg',
      },
    },
    key_specs: {
      screen: '1.5" Super AMOLED Sapphire (3000 nits)',
      chip: 'Exynos W1000 (3 nm Penta-core)',
      battery: '590 mAh (Lên đến 100h tiết kiệm pin)',
      storage: '32GB',
      ram: '2GB',
    },
    // Health sensors as cameras, and the internal storage as storage expansion (DOS/Rate#1796).
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'camera.video_recording',
      'key_specs.camera',
      'hardware.storage_expansion',
      // Stray CJK text, and no Samsung spec page value for it (DOS/Rate#1798).
      'cellular.technology',
      'connectivity.bluetooth',
      'regulatory.certifications',
    ],
  },

  // 17. Garmin Forerunner 265 Music 46mm 8GB (Running Smartwatch Benchmark)
  {
    categorySlug: 'smartwatches',
    brand: 'Garmin',
    model: 'Forerunner 265',
    variant_name: '8GB',
    model_key: 'garmin:forerunner-265:8gb',
    name: 'Garmin Forerunner 265 8GB',
    slug: 'garmin-forerunner-265-8gb',
    description:
      'Đồng hồ chạy bộ chuyên nghiệp Garmin Forerunner 265 màn hình cảm ứng AMOLED rực rỡ, định vị vệ tinh đa băng tần SatIQ GNSS, chỉ số Sẵn sàng luyện tập Training Readiness và thời lượng pin lên đến 13 ngày.',
    ram_gb: 1,
    storage_gb: 8,
    screen_size_inch: 1.3,
    battery_mah: 410,
    has_5g: false,
    colors: ['Đen Xám', 'Xanh Aqua', 'Trắng Whitestone'],
    images: ['/img/devices/lenovo-thinkpad-x1-carbon-gen-12-512gb.jpg'],
    specifications: {
      availability: {
        announced: 'March 2023',
        status: 'Available',
        prices_msrp: '11.690.000₫ (Chính hãng FPT / Garmin VN)',
      },
      design: {
        dimensions: '46.1 x 46.1 x 12.9 mm',
        weight_g: 47,
        materials: 'Corning Gorilla Glass 3 lens, Fiber-reinforced polymer bezel & case',
        build:
          'Thiết kế siêu nhẹ 47g tối ưu cho marathon, kết hợp màn cảm ứng và hệ thống 5 nút vật lý',
        resistance: '5 ATM water resistant (bơi hồ và bơi biển Open-water 50m)',
        biometrics: 'Garmin Elevate Gen 4 Optical Heart Rate, Pulse Ox Blood Oxygen, HRV Status',
        keys: '5 Physical Buttons (Light, Up, Down, Start/Stop Run, Back/Lap)',
        colors: ['Đen Xám', 'Xanh Aqua', 'Trắng Whitestone'],
      },
      display: {
        size_inch: 1.3,
        type: 'AMOLED Touchscreen, Always-On Display option',
        resolution: '416 x 416 pixels',
        refresh_rate_hz: 60,
        ppi: 320,
        protection: 'Corning Gorilla Glass 3',
        features: 'Hiển thị rõ dưới nắng gắt giữa trưa, tự động khóa cảm ứng khi chạy mưa',
      },
      hardware: {
        chipset: 'Garmin Ultra-Low-Power Sports SoC + SatIQ Multi-Band GNSS',
        cpu: 'Garmin Dual-Core RTOS + Firstbeat Sports Analytics Engine',
        gpu: 'AMOLED Graphics Accelerator',
        ram_gb: 1,
        storage_gb: 8,
        os: 'Garmin OS (Hỗ trợ cả iOS & Android qua Garmin Connect)',
      },
      battery: {
        capacity_mah: 410,
        type: 'Li-Ion 410 mAh (13 ngày chế độ Smartwatch / 20 giờ GPS liên tục)',
        charging: 'Garmin proprietary 4-pin USB-C clip charger',
        fast_charging_w: 5,
        reverse_charging: false,
      },
      // A watch has no camera, and its heart, ECG, depth and gesture sensors are not one. The group
      // stays as {}, as the spec audit expects of a master with no category_slug in its specs
      // (DOS/Rate#1796).
      camera: {},
      connectivity: {
        bluetooth: 'Bluetooth Smart (BLE) & ANT+',
        wlan: 'Wi-Fi 802.11 b/g/n (Đồng bộ nhạc Spotify & cập nhật phần mềm)',
        usb: 'Garmin 4-pin Data & Charging Port',
        sensors:
          'Elevate v4 HR, Pulse Ox, Barometric Altimeter, Compass, Gyroscope, Accelerometer, Thermometer',
        location: 'Multi-band GNSS with SatIQ (GPS, GLONASS, GALILEO)',
        nfc: true,
        other: 'Garmin Pay (thanh toán một chạm), LiveTrack, Incident Detection',
      },
      cellular: {
        has_5g: false,
      },
      multimedia: {
        loudspeaker: 'Beeper cảnh báo Pace / Nhịp tim + Phát nhạc qua tai nghe Bluetooth',
        headphone_jack_35mm: false,
        audio_features: 'Lưu nhạc Offline từ Spotify, Deezer, Amazon Music (8GB)',
      },
      regulatory: {
        fcc_approval: 'FCC ID IPH-04428',
      },
    },
    key_specs: {
      screen: '1.3" AMOLED Cảm ứng + 5 Nút vật lý (47g)',
      chip: 'Garmin SatIQ Multi-Band GNSS + Firstbeat',
      battery: '13 ngày Smartwatch / 20 giờ GPS',
      storage: '8GB (Lưu nhạc Spotify Offline)',
      ram: '1GB',
    },
    // Health sensors as cameras, Bluetooth, ANT+ and Wi-Fi as network values on a model with no
    // SIM, and the internal storage as storage expansion (DOS/Rate#1796).
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'camera.video_recording',
      'key_specs.camera',
      'cellular.technology',
      'cellular.sim_type',
      'cellular.volte',
      'cellular.vowifi',
      'hardware.storage_expansion',
      'regulatory.certifications',
    ],
  },

  // 18. Sony WF-1000XM5 (True Wireless ANC Earbuds Flagship)
  {
    categorySlug: 'earbuds',
    brand: 'Sony',
    model: 'WF-1000XM5',
    variant_name: 'Tiêu chuẩn',
    model_key: 'sony:wf-1000xm5:64gb',
    name: 'Sony WF-1000XM5',
    slug: 'sony-wf-1000xm5',
    description:
      'Tai nghe chống ồn chủ động đầu bảng Sony WF-1000XM5 trang bị bộ đôi chip xử lý V2 + QN2e, màng loa Dynamic Driver X 8.4mm, chuẩn âm thanh Hi-Res Wireless LDAC và cảm biến dẫn truyền xương thu giọng nói.',
    ram_gb: null,
    storage_gb: null,
    screen_size_inch: null,
    battery_mah: 500,
    has_5g: false,
    colors: ['Đen', 'Bạc Platinum'],
    images: [
      'https://www.sony.com.vn/image/6145c1d32e6ac8e63a46c912dc33c5bb?fmt=pjpeg&wid=800&hei=800',
    ],
    specifications: {
      availability: {
        announced: 'July 2023',
        status: 'Available',
        prices_msrp: '6.990.000₫ (Chính hãng Sony Việt Nam)',
      },
      design: {
        dimensions: '64.6 x 40.0 x 26.5 mm (Charging Case)',
        weight_g: 49,
        materials: 'Recycled ABS matte case, Noise Isolation Polyurethane foam ear tips',
        build: 'Nhỏ hơn 25% và nhẹ hơn 20% so với thế hệ XM4 (5.9g mỗi bên tai nghe)',
        resistance: 'IPX4 water and sweat resistant',
        keys: 'Capacitive Touch Sensor panels on both earbuds + Pairing button on case',
        colors: ['Đen', 'Bạc Platinum'],
      },
      // Earbuds have no display, cameras or cellular network. The groups stay as {}, as the
      // spec audit expects of a master with no category_slug in its specs (DOS/Rate#1793).
      display: {},
      hardware: {
        chipset: 'Sony Integrated Processor V2 + HD Noise Cancelling Processor QN2e',
      },
      battery: {
        capacity_mah: 500,
        type: 'Li-Ion 500 mAh (Case) - 8h nghe bật ANC (12h tắt ANC) / Tổng 24h-36h kèm hộp sạc',
        charging: 'USB-C & Sạc không dây chuẩn Qi (Sạc nhanh 3 phút nghe được 60 phút)',
        fast_charging_w: 5,
        reverse_charging: false,
      },
      camera: {},
      connectivity: {
        usb: 'USB Type-C port',
        sensors: 'Bone conduction sensor, IR proximity sensor, gyro head-tracking sensor',
        other:
          'Multipoint Connection (kết nối 2 thiết bị đồng thời), Speak-to-Chat, LE Audio Ready',
      },
      cellular: {},
      multimedia: {
        loudspeaker:
          '8.4 mm Dynamic Driver X (Tần số đáp ứng 20Hz - 40,000Hz với LDAC 96kHz/24-bit)',
        audio_features:
          'Hi-Res Audio Wireless, LDAC, DSEE Extreme, 360 Reality Audio with Head Tracking',
      },
      regulatory: {
        fcc_approval: 'FCC ID AK8YY2963',
      },
    },
    key_specs: {
      chip: 'Chip kép Sony V2 + HD ANC QN2e',
      battery: '8h bật ANC / 24h kèm hộp sạc Qi',
    },
    // Template text an earlier version of this seed wrote: a display, cameras, a cellular
    // network and phone hardware earbuds do not have (DOS/Rate#1793).
    retract_spec_fields: [
      'design.biometrics',
      'display.size_inch',
      'display.type',
      'display.resolution',
      'display.refresh_rate_hz',
      'display.ppi',
      'display.protection',
      'display.features',
      'hardware.cpu',
      'hardware.gpu',
      'hardware.ram_gb',
      'hardware.storage_gb',
      'hardware.storage_expansion',
      'hardware.os',
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'camera.video_recording',
      'connectivity.bluetooth',
      'connectivity.wlan',
      'connectivity.location',
      'connectivity.nfc',
      'cellular.has_5g',
      'cellular.technology',
      'cellular.sim_type',
      'cellular.volte',
      'cellular.vowifi',
      'multimedia.headphone_jack_35mm',
      'regulatory.certifications',
      'key_specs.screen',
      'key_specs.camera',
      'key_specs.storage',
      'key_specs.ram',
    ],
  },

  // 19. Samsung Galaxy Buds3 Pro (True Wireless Planar Dual-Amp Flagship)
  {
    categorySlug: 'earbuds',
    brand: 'Samsung',
    model: 'Galaxy Buds3 Pro',
    variant_name: 'Tiêu chuẩn',
    model_key: 'samsung:galaxy-buds3-pro:64gb',
    name: 'Samsung Galaxy Buds3 Pro',
    slug: 'samsung-galaxy-buds3-pro',
    description:
      'Tai nghe không dây chống ồn Samsung Galaxy Buds3 Pro thiết kế Blade Lights hiện đại, hệ thống loa 2 đường tiếng (Dynamic 10.5mm + Planar Tweeter 6.1mm) với Amply kép, chuẩn kháng nước IP57 và phiên dịch trực tiếp Galaxy AI.',
    ram_gb: null,
    storage_gb: null,
    screen_size_inch: null,
    battery_mah: 515,
    has_5g: false,
    colors: ['Bạc Silver', 'Trắng White'],
    images: [
      'https://images.samsung.com/is/image/samsung/p6pim/vn/2407/gallery/vn-galaxy-buds3-pro-r630-sm-r630nzaaxxv-542134812?$650_519_PNG$',
    ],
    specifications: {
      availability: {
        announced: 'July 2024',
        status: 'Available',
        prices_msrp: '5.490.000₫ (Chính hãng Samsung VN)',
      },
      design: {
        dimensions: '48.7 x 58.9 x 24.4 mm (Case)',
        weight_g: 57.4,
        materials: 'Polycarbonate stem with Blade Lights LED, transparent lid cradle',
        build:
          'Thiết kế đuôi góc cạnh Blade hỗ trợ bóp và vuốt chỉnh âm lượng kèm dải đèn LED Blade Lights',
        resistance: 'IP57 dust and water resistant (ngâm nước 1m trong 30 phút cho tai nghe)',
        keys: 'Pinch & Swipe Blade Control + Voice Command không cần từ khóa đánh thức',
        colors: ['Bạc Silver', 'Trắng White'],
      },
      // Earbuds have no display, cameras or cellular network. The groups stay as {}, as the
      // spec audit expects of a master with no category_slug in its specs (DOS/Rate#1793).
      display: {},
      hardware: {
        chipset: 'Samsung Proprietary Bluetooth 5.4 SoC + Dual Amplifier Architecture',
      },
      battery: {
        capacity_mah: 515,
        type: 'Li-Ion 515 mAh (Case) + 2x 53 mAh (Buds) - 6h bật ANC (7h tắt ANC) / Tổng 26h-30h kèm hộp sạc',
        charging: 'USB-C & Qi Wireless Charging',
        fast_charging_w: 5,
        reverse_charging: false,
      },
      camera: {},
      connectivity: {
        usb: 'USB Type-C port',
        sensors:
          'Accelerometer, Gyro Sensor, Hall Sensor, Pressure Sensor, Proximity Sensor, Touch Sensor, VPU',
        other:
          'Galaxy AI Live Interpreter (Phiên dịch trực tiếp), Siren Detect (Tự mở xuyên âm khi nghe còi cứu hỏa/cấp cứu)',
      },
      cellular: {},
      multimedia: {
        loudspeaker: 'Loa 2 đường tiếng (10.5mm Dynamic + 6.1mm Planar) với Dual Amp độc lập',
        audio_features:
          '24-bit/96kHz Ultra High Quality (UHQ) Audio, Adaptive EQ, Adaptive ANC, 360 Audio',
      },
      regulatory: {
        fcc_approval: 'FCC ID A3LSMR630',
      },
    },
    key_specs: {
      chip: 'Dual Amplifier + Galaxy AI ANC DSP',
      battery: '6h bật ANC / 26h-30h kèm hộp sạc (515 mAh)',
    },
    // Template text an earlier version of this seed wrote: a display, cameras, a cellular
    // network and phone hardware earbuds do not have (DOS/Rate#1793).
    retract_spec_fields: [
      'design.biometrics',
      'display.size_inch',
      'display.type',
      'display.resolution',
      'display.refresh_rate_hz',
      'display.ppi',
      'display.protection',
      'display.features',
      'hardware.cpu',
      'hardware.gpu',
      'hardware.ram_gb',
      'hardware.storage_gb',
      'hardware.storage_expansion',
      'hardware.os',
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'camera.video_recording',
      'connectivity.bluetooth',
      'connectivity.wlan',
      'connectivity.location',
      'connectivity.nfc',
      'cellular.has_5g',
      'cellular.technology',
      'cellular.sim_type',
      'cellular.volte',
      'cellular.vowifi',
      'multimedia.headphone_jack_35mm',
      'regulatory.certifications',
      'key_specs.screen',
      'key_specs.camera',
      'key_specs.storage',
      'key_specs.ram',
    ],
  },
  // ============================================================================
  // 2026 UPSTREAM FLAGSHIP LINEUP (GSMArena & PhoneArena Synced)
  // ============================================================================
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: '18 Pro Max',
    variant_name: '16GB/512GB',
    model_key: 'xiaomi:18-pro-max:512gb',
    name: 'Xiaomi 18 Pro Max 512GB',
    slug: 'xiaomi-18-pro-max-512gb',
    description:
      'Siêu phẩm đầu bảng Xiaomi 18 Pro Max ra mắt tháng 9/2026 trên GSMArena/PhoneArena với vi xử lý Snapdragon 8 Elite Extreme Gen 6 (2nm), pin Silicon-Carbon 8500mAh sạc nhanh 100W, màn hình kép LTPO AMOLED 6.9 inch 3500 nits kèm màn hình phụ mặt lưng và hệ thống camera kép 200MP Leica Summilux.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 6.9,
    battery_mah: 8500,
    has_5g: true,
    colors: ['Đen Huyền Vũ', 'Trắng Gốm Leica', 'Xanh Ngọc Lục Bảo'],
    images: ['/img/devices/xiaomi-18-pro-max-512gb.jpg'],
    key_specs: {
      screen: '6.9" LTPO AMOLED 2K 120Hz (3500 nits) + Màn phụ 2.1" AMOLED',
      chip: 'Snapdragon 8 Elite Extreme Gen 6 (2 nm)',
      ram: '16GB LPDDR5T',
      storage: '512GB UFS 4.1',
      camera: '200MP Leica OIS + 200MP Periscope 3.2x + 50MP Ultrawide',
      battery: '8500 mAh Si/C, Sạc 100W HyperCharge & 50W không dây',
    },
    specifications: {
      display: {
        size_inch: 6.9,
        type: 'LTPO AMOLED, 68B colors, 120Hz, Dolby Vision, HDR10+, 3500 nits (peak) + Secondary 2.1" rear AMOLED display',
        resolution: '1440 x 3200 pixels, 20:9 ratio (~510 ppi)',
        refresh_rate_hz: 120,
        ppi: 510,
        protection: 'Xiaomi Dragon Crystal Glass 2',
        features:
          'Dolby Vision, HDR10+, 3840Hz PWM dimming, Wet Touch 2.0, Secondary rear notification/selfie display',
      },
      hardware: {
        chipset: 'Qualcomm Snapdragon 8 Elite Extreme Gen 6 (2 nm)',
        cpu: 'Octa-core (2x4.75 GHz Oryon V3 Phoenix L + 6x3.80 GHz Oryon V3 Phoenix M)',
        gpu: 'Adreno 850 (Hardware Ray Tracing Gen 3)',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: 'No (UFS 4.1 Ultra)',
        os: 'Android 17, HyperOS 4',
      },
      camera: {
        rear_setup: 'Triple Camera (3 ống kính Leica Summilux)',
        main_camera:
          '200 MP, f/1.6, 23mm (wide), 1/1.28", 1.22µm, multi-directional PDAF, OIS (Leica Summilux)',
        second_camera: '50 MP, f/2.0, 14mm, 115˚ (ultrawide), 1/2.76", 0.64µm, Dual Pixel PDAF',
        third_camera:
          '200 MP, f/2.5, 75mm (periscope telephoto), 1/1.4", 3.2x optical zoom, 10x lossless zoom, OIS, telemacro 10cm',
        video_recording:
          '8K@30fps, 4K@24/30/60/120fps, 10-bit Dolby Vision HDR, 10-bit LOG, gyro-EIS',
        front_camera: '32 MP, f/2.0, 22mm (wide), 4K@60fps, HDR10+',
        flash: 'Dual-LED dual-tone flash, Leica Authentic & Vibrant color profiles',
      },
      battery: {
        capacity_mah: 8500,
        type: 'Si/C Li-Ion 8500 mAh, non-removable (High-density Silicon-Carbon Gen 3)',
        charging:
          '100W wired HyperCharge, PD3.0, QC4 (100% in 34 min), 50W wireless HyperCharge, 27W reverse wireless',
        fast_charging_w: 100,
        reverse_charging: true,
      },
      design: {
        dimensions: '162.8 x 77.6 x 8.5 mm',
        weight_g: 228,
        materials:
          'Glass front (Dragon Crystal Glass 2), ceramic or micro-quad glass back, aluminum alloy frame',
        resistance:
          'IP69 / IP68 dust tight and water resistant (high pressure water jets; immersible up to 2m for 30 min)',
        biometrics: 'Under-display 3D ultrasonic fingerprint, 2D Face Unlock',
        colors: ['Đen Huyền Vũ', 'Trắng Gốm Leica', 'Xanh Ngọc Lục Bảo'],
      },
      cellular: {
        has_5g: true,
        bands_5g: '1, 2, 3, 5, 7, 8, 20, 28, 38, 40, 41, 66, 77, 78, 79 SA/NSA/Sub6',
        sim_type: 'Dual SIM (Nano-SIM + Nano-SIM or eSIM)',
        data_speed: 'HSPA, LTE-A, 5G-Advanced (5.5G)',
        technology: 'GSM / HSPA / LTE / 5G',
      },
      connectivity: {
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7, tri-band, Wi-Fi Direct',
        usb: 'USB Type-C 3.2 Gen 2, DisplayPort, OTG',
        nfc: true,
        location: 'GPS (L1+L5), GLONASS (G1), BDS (B1I+B1c+B2a), GALILEO (E1+E5a), QZSS (L1+L5)',
        sensors:
          'Fingerprint (under display, ultrasonic), accelerometer, proximity, gyro, compass, barometer, color spectrum, Infrared port',
      },
      multimedia: {
        loudspeaker: 'Yes, with stereo speakers (Dolby Atmos)',
        headphone_jack_35mm: false,
        audio_features: '24-bit/192kHz Hi-Res & Hi-Res Wireless audio, Snapdragon Sound',
      },
      availability: {
        announced: '2026, September 23',
        status: 'Available. Released 2026, September',
        prices_msrp: '31.990.000 ₫ (16GB/512GB)',
      },
      regulatory: {
        sar_head: '0.98 W/kg',
        sar_body: '1.05 W/kg',
      },
    },
    retract_spec_fields: ['connectivity.bluetooth', 'regulatory.certifications'],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: '17 Pro Max',
    variant_name: '16GB/512GB',
    model_key: 'xiaomi:17-pro-max:512gb',
    name: 'Xiaomi 17 Pro Max 512GB',
    slug: 'xiaomi-17-pro-max-512gb',
    description:
      'Flagship Xiaomi 17 Pro Max 512GB với vi xử lý Snapdragon 8 Elite Gen 5 (3nm), màn hình LTPO AMOLED 6.9 inch kèm màn hình phụ thông minh mặt lưng, cụm 3 camera 50MP Leica Summilux và pin Silicon-Carbon 7500mAh sạc nhanh 100W.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 6.9,
    battery_mah: 7500,
    has_5g: true,
    colors: ['Đen Titan', 'Trắng Sứ', 'Xanh Rêu Leica'],
    images: ['/img/devices/xiaomi-17-pro-max-512gb.jpg'],
    key_specs: {
      screen: '6.9" LTPO AMOLED 120Hz (3500 nits) + Màn phụ mặt lưng',
      chip: 'Snapdragon 8 Elite Gen 5 (3 nm)',
      ram: '16GB LPDDR5X',
      storage: '512GB UFS 4.1',
      camera: '3x 50MP Leica Summilux (Chính Light Fusion 900 + Periscope 5x + Ultrawide)',
      battery: '7500 mAh Si/C, Sạc 100W HyperCharge & 50W không dây',
    },
    specifications: {
      display: {
        size_inch: 6.9,
        type: 'LTPO AMOLED, 68B colors, 120Hz, Dolby Vision, HDR10+, 3500 nits (peak) + Rear secondary display',
        resolution: '1200 x 2608 pixels (~416 ppi)',
        refresh_rate_hz: 120,
        ppi: 416,
        protection: 'Xiaomi Shield Glass 2.0',
        features: 'Dolby Vision, HDR10+, DC/PWM dimming, Rear interactive secondary display',
      },
      hardware: {
        chipset: 'Qualcomm SM8850-AC Snapdragon 8 Elite Gen 5 (3 nm)',
        cpu: 'Octa-core (2x4.60 GHz Oryon V2 Phoenix L + 6x3.62 GHz Oryon V2 Phoenix M)',
        gpu: 'Adreno 840',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: 'No (UFS 4.1)',
        os: 'Android 16, HyperOS 3',
      },
      camera: {
        rear_setup: 'Triple Camera (3 ống kính 50MP Leica Summilux)',
        main_camera:
          '50 MP, f/1.6, 23mm (wide), 1/1.31" Light Fusion 900, 1.2µm, Dual Pixel PDAF, OIS',
        second_camera: '50 MP, f/2.2, 14mm, 115˚ (ultrawide), PDAF',
        third_camera:
          '50 MP, f/2.6, 115mm (periscope telephoto), 5x optical zoom, PDAF, OIS, telemacro',
        video_recording: '8K@24/30fps, 4K@24/30/60fps, Dolby Vision HDR 10-bit, gyro-EIS',
        front_camera: '32 MP, f/2.0, 22mm (wide), 4K@60fps',
        flash: 'LED flash, HDR, panorama, Leica lens',
      },
      battery: {
        capacity_mah: 7500,
        type: 'Si/C Li-Ion 7500 mAh, non-removable',
        charging: '100W wired HyperCharge, 50W wireless HyperCharge, 18W reverse wireless',
        fast_charging_w: 100,
        reverse_charging: true,
      },
      design: {
        dimensions: '162.5 x 77.2 x 8.4 mm',
        weight_g: 221,
        materials: 'Glass front (Xiaomi Shield Glass 2.0), glass back, aluminum frame',
        resistance: 'IP68 dust tight and water resistant (immersible up to 1.5m for 30 min)',
        biometrics: 'Under-display ultrasonic fingerprint, Face Unlock',
        colors: ['Đen Titan', 'Trắng Sứ', 'Xanh Rêu Leica'],
      },
      cellular: {
        has_5g: true,
        bands_5g: '1, 3, 5, 7, 8, 20, 28, 38, 40, 41, 66, 77, 78 SA/NSA/Sub6',
        data_speed: 'HSPA, LTE-A, 5G',
        technology: 'GSM / HSPA / LTE / 5G',
      },
      connectivity: {
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7, dual-band or tri-band',
        usb: 'USB Type-C 3.2 Gen 2, DisplayPort, OTG',
        nfc: true,
        location: 'GPS (L1+L5), GLONASS, BDS, GALILEO, QZSS',
        sensors:
          'Fingerprint (under display, ultrasonic), accelerometer, proximity, gyro, compass, barometer, Infrared port',
      },
      multimedia: {
        loudspeaker: 'Yes, with stereo speakers (Dolby Atmos)',
        headphone_jack_35mm: false,
      },
      availability: {
        announced: '2025, September 25',
        status: 'Available. Released 2025, October',
        prices_msrp: '26.990.000 ₫ (16GB/512GB)',
      },
      regulatory: {
        sar_head: '0.99 W/kg',
        sar_body: '1.08 W/kg',
      },
    },
    retract_spec_fields: [
      'cellular.sim_type',
      'connectivity.bluetooth',
      'multimedia.audio_features',
      'regulatory.certifications',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'OPPO',
    model: 'Find X9 Pro',
    variant_name: '16GB/512GB',
    model_key: 'oppo:find-x9-pro:512gb',
    name: 'OPPO Find X9 Pro 512GB',
    slug: 'oppo-find-x9-pro-512gb',
    description:
      'Flagship nhiếp ảnh OPPO Find X9 Pro 512GB (16GB RAM) trang bị chip MediaTek Dimensity 9500 (3nm), hệ thống camera Hasselblad Master với ống kính tiềm vọng 200MP, màn hình LTPO AMOLED 4500 nits và pin Silicon-Carbon 6500mAh sạc nhanh 100W SuperVOOC.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 6.82,
    battery_mah: 6500,
    has_5g: true,
    colors: ['Trắng Ngọc Trai', 'Đen Vũ Trụ', 'Xanh Titan'],
    images: ['/img/devices/oppo-find-x9-pro-512gb.jpg'],
    key_specs: {
      screen: '6.82" LTPO AMOLED 120Hz (4500 nits, Dolby Vision)',
      chip: 'MediaTek Dimensity 9500 (3 nm)',
      ram: '16GB LPDDR5X',
      storage: '512GB UFS 4.0',
      camera: '50MP Sony LYT-818 OIS + 200MP Hasselblad Periscope 3.7x + 50MP Ultrawide',
      battery: '6500 mAh Si/C Glacier, Sạc 100W SuperVOOC & 50W AirVOOC',
    },
    specifications: {
      display: {
        size_inch: 6.82,
        type: 'LTPO AMOLED, 1B colors, 120Hz, Dolby Vision, HDR Vivid, 4500 nits (peak)',
        resolution: '1264 x 2780 pixels (~450 ppi)',
        refresh_rate_hz: 120,
        ppi: 450,
        protection: 'Corning Gorilla Glass Victus 2',
        features: 'Dolby Vision, Ultra HDR image support, 2160Hz PWM dimming',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 9500 (3 nm)',
        cpu: 'Octa-core (1x4.0 GHz Cortex-X930 + 3x3.5 GHz Cortex-X4 + 4x2.4 GHz Cortex-A725)',
        gpu: 'Immortalis-G935 MC12',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: 'No (UFS 4.0)',
        os: 'Android 16, ColorOS 16',
      },
      camera: {
        rear_setup: 'Triple Camera (3 ống kính Hasselblad Master + 200MP Periscope)',
        main_camera:
          '50 MP, f/1.6, 23mm (wide), 1/1.28" Sony LYT-818, 1.22µm, multi-directional PDAF, OIS',
        second_camera: '50 MP, f/2.0, 15mm, 120˚ (ultrawide), 1/2.75", PDAF',
        third_camera:
          '200 MP, f/2.6, 85mm (periscope telephoto), 1/1.4", 3.7x optical zoom, multi-directional PDAF, OIS, Hasselblad Portrait',
        video_recording: '4K@30/60fps, 10-bit Dolby Vision HDR, gyro-EIS',
        front_camera: '32 MP, f/2.4, 21mm (wide), PDAF, 4K@60fps',
        flash: 'LED flash, Hasselblad Color Calibration, HDR, panorama',
      },
      battery: {
        capacity_mah: 6500,
        type: 'Si/C Li-Ion 6500 mAh, non-removable (OPPO Glacier Battery)',
        charging: '100W wired SuperVOOC, 50W wireless AirVOOC, 10W reverse wireless',
        fast_charging_w: 100,
        reverse_charging: true,
      },
      design: {
        dimensions: '162.3 x 76.7 x 8.2 mm',
        weight_g: 215,
        materials: 'Glass front (Gorilla Glass Victus 2), glass back, aluminum frame',
        resistance: 'IP69 / IP68 dust tight and water resistant',
        biometrics: 'Under-display optical/ultrasonic fingerprint, Face Unlock',
        colors: ['Trắng Ngọc Trai', 'Đen Vũ Trụ', 'Xanh Titan'],
      },
      cellular: {
        has_5g: true,
        bands_5g: '1, 3, 5, 7, 8, 20, 28, 38, 40, 41, 66, 77, 78 SA/NSA/Sub6',
        sim_type: 'Nano-SIM + Nano-SIM + eSIM',
        data_speed: 'HSPA, LTE-A, 5G',
        technology: 'GSM / HSPA / LTE / 5G',
      },
      connectivity: {
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7, tri-band',
        usb: 'USB Type-C 3.2, OTG',
        nfc: true,
        location: 'GPS (L1+L5), BDS (B1I+B1c+B2a), GALILEO (E1+E5a), QZSS, GLONASS',
        sensors:
          'Fingerprint (under display), accelerometer, gyro, proximity, compass, color spectrum, Infrared port',
      },
      multimedia: {
        loudspeaker: 'Yes, with stereo speakers (Dolby Atmos)',
        headphone_jack_35mm: false,
        audio_features: '24-bit/192kHz Hi-Res audio',
      },
      availability: {
        announced: '2025, October 24',
        status: 'Available. Released 2025, November',
        prices_msrp: '26.990.000 ₫ (16GB/512GB)',
      },
      regulatory: {
        sar_head: '0.97 W/kg',
        sar_body: '1.11 W/kg',
      },
    },
    sources: {
      'cellular.sim_type': 'https://www.oppo.com/vn/smartphones/series-find-x/find-x9-pro/specs/',
    },
    retract_spec_fields: ['connectivity.bluetooth', 'regulatory.certifications'],
  },
  // 29. Apple iPad Pro M5 11 inch 256GB (2025/2026 Flagship Tablet)
  {
    model_key: 'apple:ipad-pro-m5-11:256gb',
    categorySlug: 'tablets',
    brand: 'Apple',
    model: 'iPad Pro M5 11 inch',
    variant_name: '256GB',
    storage_gb: 256,
    name: 'Apple iPad Pro M5 11 inch 256GB',
    slug: 'apple-ipad-pro-m5-11-inch-256gb',
    ram_gb: 16,
    screen_size_inch: 11.1,
    battery_mah: 8300,
    has_5g: true,
    colors: ['Đen Không Gian (Space Black)', 'Bạc (Silver)'],
    images: ['/img/devices/apple-ipad-pro-m5-11-inch-256gb.jpg'],
    description:
      'Apple iPad Pro M5 11 inch (2025/2026) trang bị chip Apple M5 3nm (N3P) với 16GB RAM tiêu chuẩn, màn hình Ultra Retina XDR Tandem OLED 120Hz ProMotion siêu mỏng 5.3mm, hỗ trợ Apple Pencil Pro và Wi-Fi 7.',
    key_specs: {
      screen: '11.1" Ultra Retina XDR Tandem OLED 120Hz',
      chip: 'Apple M5 (10-core CPU, 10-core GPU)',
      ram: '16GB',
      storage: '256GB',
      camera: '12MP Wide + LiDAR Scanner | 12MP Landscape Ultra-Wide',
      battery: '8300mAh (31.29Wh) USB-C Thunderbolt 4',
    },
    specifications: {
      display: {
        size_inch: 11.1,
        type: 'Ultra Retina XDR Tandem OLED, 120Hz ProMotion, HDR10, Dolby Vision',
        resolution: '2420 x 1668 pixels (~264 ppi)',
        refresh_rate_hz: 120,
        ppi: 264,
        protection: 'Scratch-resistant glass, oleophobic coating',
        features: '1000 nits (HBM), 1600 nits (HDR peak), True Tone, P3 Wide Color',
      },
      hardware: {
        chipset: 'Apple M5 (3 nm TSMC N3P)',
        cpu: '10-core (4 performance + 6 efficiency cores)',
        gpu: 'Apple M5 10-core GPU with Hardware Ray Tracing',
        ram_gb: 16,
        storage_gb: 256,
        storage_expansion: 'No',
        os: 'iPadOS 19',
      },
      camera: {
        rear_setup: 'Single Camera + TOF 3D LiDAR Scanner',
        main_camera: '12 MP, f/1.8, (wide), dual pixel PDAF',
        second_camera: 'TOF 3D LiDAR scanner (depth)',
        video_recording: '4K@24/25/30/60fps, ProRes, Cinematic mode',
        front_camera: '12 MP, f/2.0, 122˚ (Landscape Center Stage Ultra-Wide) + Face ID',
        flash: 'Adaptive True Tone Quad-LED flash',
      },
      battery: {
        capacity_mah: 8300,
        type: 'Li-Po 31.29 Wh, non-removable',
        charging: '35W wired USB-C PD',
        fast_charging_w: 35,
        reverse_charging: true,
      },
      design: {
        dimensions: '249.7 x 177.5 x 5.3 mm',
        weight_g: 442,
        materials: 'Glass front, 100% recycled aluminum back and frame',
        resistance: 'Ultra-thin 5.3mm structural aluminum unibody',
        biometrics: 'Face ID (TrueDepth camera)',
        keys: 'Top button, Volume buttons, Magnetic Pencil Pro connector, Smart Connector',
        colors: ['Space Black', 'Silver'],
      },
      cellular: {
        has_5g: true,
        bands_5g:
          '5G NR n1/n2/n3/n5/n7/n8/n12/n14/n20/n25/n26/n28/n29/n30/n38/n40/n41/n48/n66/n70/n71/n75/n77/n78/n79',
        bands_4g: 'Gigabit LTE',
        sim_type: 'eSIM',
        data_speed: '5G (sub-6 GHz) with 4x4 MIMO, Gigabit LTE with 4x4 MIMO',
        technology: 'GSM / HSPA / LTE / 5G',
      },
      connectivity: {
        bluetooth: '6',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7, dual-band',
        usb: 'USB Type-C 4 (Thunderbolt 4 / DisplayPort, up to 40Gb/s)',
        nfc: false,
        location: 'GPS, GLONASS, Galileo, QZSS',
        sensors: 'Face ID, LiDAR, accelerometer, gyro, barometer, dual ambient light sensors',
      },
      multimedia: {
        loudspeaker: 'Four-speaker audio system (Dolby Atmos)',
        headphone_jack_35mm: false,
        audio_features: 'Studio-quality 4-mic array, Spatial Audio',
      },
      availability: {
        announced: '2025, October 30',
        status: 'Available. Released 2025, November',
        prices_msrp: '28.990.000₫',
      },
      regulatory: {
        sar_head: '0.98 W/kg',
        sar_body: '1.12 W/kg',
      },
    },
    sources: {
      'cellular.bands_5g': 'https://www.apple.com/ipad-pro/specs/',
      'cellular.data_speed': 'https://www.apple.com/ipad-pro/specs/',
      'connectivity.bluetooth': 'https://www.apple.com/ipad-pro/specs/',
    },
    retract_spec_fields: ['regulatory.certifications'],
  },
  // 30. Xiaomi Pad 7 Pro 256GB (2025/2026 Flagship Android Tablet)
  {
    model_key: 'xiaomi:pad-7-pro:256gb',
    categorySlug: 'tablets',
    brand: 'Xiaomi',
    model: 'Pad 7 Pro',
    variant_name: '8GB/256GB',
    storage_gb: 256,
    name: 'Xiaomi Pad 7 Pro 256GB',
    slug: 'xiaomi-pad-7-pro-256gb',
    ram_gb: 8,
    screen_size_inch: 11.2,
    battery_mah: 8850,
    has_5g: false,
    colors: ['Xám (Gray)', 'Xanh Lục (Green)', 'Xanh Dương (Blue)'],
    images: ['/img/devices/xiaomi-pad-7-pro-256gb.jpg'],
    description:
      'Xiaomi Pad 7 Pro sở hữu màn hình 11.2 inch 3.2K (3200x2136) tỷ lệ 3:2 tần số quét 144Hz, vi xử lý Snapdragon 8s Gen 3 4nm, 4 loa Dolby Atmos và sạc nhanh 67W HyperCharge với viên pin 8850mAh.',
    key_specs: {
      screen: '11.2" 3.2K IPS LCD 144Hz (3:2)',
      chip: 'Snapdragon 8s Gen 3 (4 nm)',
      ram: '8GB',
      storage: '256GB',
      camera: '50MP f/1.8 + 2MP | 32MP FocusFrame',
      battery: '8850mAh 67W HyperCharge',
    },
    specifications: {
      display: {
        size_inch: 11.2,
        type: 'IPS LCD, 68B colors, 144Hz, HDR10, Dolby Vision, 800 nits (peak)',
        resolution: '3200 x 2136 pixels, 3:2 ratio (~345 ppi)',
        refresh_rate_hz: 144,
        ppi: 345,
        protection: 'Corning Gorilla Glass 3',
        features: 'TÜV Rheinland Triple Eye Protection, DC Dimming, Wet Touch',
      },
      hardware: {
        chipset: 'Qualcomm Snapdragon 8s Gen 3 (4 nm)',
        cpu: 'Octa-core (1x3.0 GHz Cortex-X4 & 4x2.8 GHz Cortex-A720 & 3x2.0 GHz Cortex-A520)',
        gpu: 'Adreno 735',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'No (UFS 4.0)',
        os: 'Android 15, HyperOS 2',
      },
      camera: {
        rear_setup: 'Dual Camera',
        main_camera: '50 MP, f/1.8, (wide), 1/2.76", 0.64µm, PDAF',
        second_camera: '2 MP, f/2.4, (depth)',
        video_recording: '4K@30/60fps, 1080p@30/60fps',
        front_camera: '32 MP, f/2.2, 19mm (ultrawide FocusFrame), 1080p@30/60fps',
        flash: 'LED flash, HDR',
      },
      battery: {
        capacity_mah: 8850,
        type: 'Li-Po 8850 mAh, non-removable',
        charging: '67W wired HyperCharge, PD3.0, QC4 (100% in 79 min)',
        fast_charging_w: 67,
        reverse_charging: false,
      },
      design: {
        dimensions: '251.2 x 173.4 x 6.2 mm',
        weight_g: 500,
        materials: 'Glass front, aluminum unibody frame and back',
        resistance: 'All-metal unibody 6.18mm slim design',
        biometrics: 'Fingerprint (side-mounted), AI Face Unlock',
        keys: 'Power/Fingerprint button, Volume rocker, Magnetic Stylus charger, Pogo pins',
        colors: ['Gray', 'Blue', 'Green'],
      },
      cellular: {
        has_5g: false,
      },
      connectivity: {
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7, dual-band, Wi-Fi Direct',
        usb: 'USB Type-C 3.2 Gen 1, magnetic accessory connector',
        nfc: true,
        other: 'Infrared port (IR Blaster)',
        sensors: 'Fingerprint (side-mounted), accelerometer, gyro, proximity, compass',
      },
      multimedia: {
        loudspeaker: 'Yes, with stereo speakers (4 speakers, Dolby Atmos)',
        headphone_jack_35mm: false,
      },
      availability: {
        announced: '2024, October 29',
        status: 'Available. Released 2025, Q1 Global',
        prices_msrp: '13.990.000₫',
      },
      regulatory: {
        sar_body: '0.89 W/kg',
      },
    },
    sources: {
      'hardware.ram_gb': 'https://www.mi.com/global/product/xiaomi-pad-7-pro/specs/',
      'hardware.storage_gb': 'https://www.mi.com/global/product/xiaomi-pad-7-pro/specs/',
    },
    retract_spec_fields: [
      'cellular.sim_type',
      'cellular.technology',
      'connectivity.bluetooth',
      'multimedia.audio_features',
      'regulatory.certifications',
    ],
  },
  // 31. Apple MacBook Air M4 13 inch 256GB (2025/2026 Flagship Ultrabook)
  {
    model_key: 'apple:macbook-air-m4-13:256gb',
    categorySlug: 'laptops',
    brand: 'Apple',
    model: 'MacBook Air M4 13 inch',
    variant_name: '16GB/256GB',
    storage_gb: 256,
    name: 'Apple MacBook Air M4 13 inch 256GB',
    slug: 'apple-macbook-air-m4-13-inch-256gb',
    ram_gb: 16,
    screen_size_inch: 13.6,
    battery_mah: 5260,
    has_5g: false,
    colors: [
      'Xanh Da Trời (Sky Blue)',
      'Đêm Xanh Thẫm (Midnight)',
      'Ánh Sao (Starlight)',
      'Bạc (Silver)',
    ],
    images: ['/img/devices/apple-macbook-air-m4-13-inch-256gb.jpg'],
    description:
      'Apple MacBook Air 13 inch M4 (2025/2026) trang bị chip Apple M4 10 nhân CPU, 16GB RAM thống nhất mặc định, camera 12MP Center Stage hỗ trợ Desk View, xuất đồng thời 2 màn hình rời 6K ngay cả khi mở nắp máy và thời lượng pin 18 giờ.',
    key_specs: {
      screen: '13.6" Liquid Retina IPS (2560x1664) 500 nits',
      chip: 'Apple M4 (10-core CPU, 10-core GPU)',
      ram: '16GB',
      storage: '256GB',
      camera: '12MP Center Stage Camera with Desk View',
      battery: '52.6Wh (18h) MagSafe 3',
    },
    specifications: {
      display: {
        size_inch: 13.6,
        type: 'Liquid Retina IPS LED-backlit, 500 nits, Wide color (P3), True Tone',
        resolution: '2560 x 1664 pixels (~224 ppi)',
        refresh_rate_hz: 60,
        ppi: 224,
        features: 'Supports up to two external 6K displays at 60Hz with lid open',
      },
      hardware: {
        chipset: 'Apple M4 (3 nm)',
        cpu: '10-core CPU (4 performance cores and 6 efficiency cores) + 16-core Neural Engine',
        gpu: 'Apple M4 10-core GPU with Hardware Ray Tracing (120GB/s memory bandwidth)',
        ram_gb: 16,
        storage_gb: 256,
        storage_expansion: 'No',
        os: 'macOS Sequoia',
      },
      camera: {
        video_recording: '1080p HD video recording with Advanced ISP',
        front_camera: '12MP Center Stage 1080p FaceTime HD camera',
      },
      battery: {
        capacity_mah: 5260,
        type: 'Li-Po 52.6 Wh (up to 18 hours Apple TV movie playback)',
        charging: 'MagSafe 3 charging port, Fast-charge capable with 70W USB-C Power Adapter',
        fast_charging_w: 70,
        reverse_charging: false,
      },
      design: {
        dimensions: '304.1 x 215.0 x 11.3 mm',
        weight_g: 1240,
        materials: '100% recycled aluminum unibody enclosure (fanless silent thermal design)',
        resistance: 'Precision CNC aluminum unibody',
        biometrics: 'Touch ID integrated in Magic Keyboard',
        keys: 'Backlit Magic Keyboard (78/79 keys) + Force Touch trackpad',
        colors: ['Sky Blue', 'Midnight', 'Starlight', 'Silver'],
      },
      cellular: {
        has_5g: false,
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 6E (802.11ax)',
        usb: '2x Thunderbolt 4 (USB-C up to 40Gb/s), MagSafe 3',
        nfc: false,
        sensors: 'Touch ID sensor, ambient light sensor, hall sensor',
      },
      multimedia: {
        loudspeaker: 'Four-speaker sound system with Spatial Audio & Dolby Atmos',
        headphone_jack_35mm: true,
        audio_features:
          '3.5mm headphone jack with advanced support for high-impedance headphones, 3-mic array',
      },
      availability: {
        announced: '2025, March 05',
        status: 'Available. Released 2025, March 12',
        prices_msrp: '26.990.000₫',
      },
      regulatory: {},
    },
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'cellular.sim_type',
      'cellular.technology',
      'regulatory.certifications',
    ],
  },
  // 32. Apple MacBook Pro M4 Pro 14 inch 512GB (2025/2026 Flagship Workstation Laptop)
  {
    model_key: 'apple:macbook-pro-m4-pro-14:512gb',
    categorySlug: 'laptops',
    brand: 'Apple',
    model: 'MacBook Pro M4 Pro 14 inch',
    variant_name: '24GB/512GB',
    storage_gb: 512,
    name: 'Apple MacBook Pro M4 Pro 14 inch 512GB',
    slug: 'apple-macbook-pro-m4-pro-14-inch-512gb',
    ram_gb: 24,
    screen_size_inch: 14.2,
    battery_mah: 7240,
    has_5g: false,
    colors: ['Đen Không Gian (Space Black)', 'Bạc (Silver)'],
    images: ['/img/devices/apple-macbook-pro-m4-pro-14-inch-512gb.jpg'],
    description:
      'Apple MacBook Pro 14 inch M4 Pro trang bị chip Apple M4 Pro (12 nhân CPU, 16 nhân GPU), bộ nhớ thống nhất 24GB băng thông 273GB/s, 3 cổng Thunderbolt 5 (120Gb/s), màn hình Liquid Retina XDR mini-LED 120Hz độ sáng SDR ngoài trời 1000 nits và pin 22 giờ.',
    key_specs: {
      screen: '14.2" Liquid Retina XDR mini-LED 120Hz (1600 nits)',
      chip: 'Apple M4 Pro (12-core CPU, 16-core GPU)',
      ram: '24GB',
      storage: '512GB',
      camera: '12MP Center Stage Camera with Desk View',
      battery: '72.4Wh (22h) 96W MagSafe 3',
    },
    specifications: {
      display: {
        size_inch: 14.2,
        type: 'Liquid Retina XDR mini-LED, 120Hz ProMotion, Extreme Dynamic Range',
        resolution: '3024 x 1964 pixels (~254 ppi)',
        refresh_rate_hz: 120,
        ppi: 254,
        features:
          '1000 nits sustained XDR, 1600 nits peak HDR, 1000 nits SDR outdoor, Nano-texture option',
      },
      hardware: {
        chipset: 'Apple M4 Pro (3 nm)',
        cpu: '12-core CPU (8 performance cores and 4 efficiency cores) + 16-core Neural Engine',
        gpu: 'Apple M4 Pro 16-core GPU (273GB/s unified memory bandwidth)',
        ram_gb: 24,
        storage_gb: 512,
        storage_expansion: 'SDXC card slot (UHS-II)',
        os: 'macOS Sequoia',
      },
      camera: {
        video_recording: '1080p HD video recording with computational video ISP',
        front_camera: '12MP Center Stage 1080p FaceTime HD camera',
      },
      battery: {
        capacity_mah: 7240,
        type: 'Li-Po 72.4 Wh (up to 22 hours battery life)',
        charging: '96W USB-C Power Adapter via MagSafe 3 or Thunderbolt 5 (50% in 30 min)',
        fast_charging_w: 96,
        reverse_charging: false,
      },
      design: {
        dimensions: '312.6 x 221.2 x 15.5 mm',
        weight_g: 1600,
        materials: '100% recycled aluminum enclosure with anodization seal on Space Black',
        resistance: 'Active dual-fan pro thermal architecture',
        biometrics: 'Touch ID on full-height function row',
        keys: 'Backlit Magic Keyboard + Force Touch trackpad',
        colors: ['Space Black', 'Silver'],
      },
      cellular: {
        has_5g: false,
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 6E (802.11ax)',
        usb: '3x Thunderbolt 5 (USB-C up to 120Gb/s), HDMI 2.1, SDXC slot, MagSafe 3',
        nfc: false,
        sensors: 'Touch ID, ambient light sensor, True Tone sensor',
      },
      multimedia: {
        loudspeaker: 'High-fidelity six-speaker sound system with force-cancelling woofers',
        headphone_jack_35mm: true,
        audio_features: 'Studio-quality 3-mic array with high SNR, Dolby Atmos Spatial Audio',
      },
      availability: {
        announced: '2024, October 30',
        status: 'Available. Released 2024, November 08',
        prices_msrp: '49.990.000₫',
      },
      regulatory: {},
    },
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'cellular.sim_type',
      'cellular.technology',
      'regulatory.certifications',
    ],
  },
  // 33. Apple Watch Series 11 46mm GPS 64GB (2025/2026 Flagship Smartwatch)
  {
    model_key: 'apple:watch-series-11-46mm:64gb',
    categorySlug: 'smartwatches',
    brand: 'Apple',
    model: 'Watch Series 11',
    variant_name: '46mm GPS 64GB',
    storage_gb: 64,
    name: 'Apple Watch Series 11 46mm GPS 64GB',
    slug: 'apple-watch-series-11-46mm-gps-64gb',
    ram_gb: 2,
    screen_size_inch: 1.96,
    battery_mah: 345,
    has_5g: false,
    colors: ['Đen Bóng (Jet Black)', 'Vàng Hồng (Rose Gold)', 'Bạc (Silver)'],
    images: ['/img/devices/apple-watch-series-11-46mm-gps-64gb.jpg'],
    description:
      'Apple Watch Series 11 46mm sở hữu màn hình LTPO3 OLED góc rộng độ sáng 2200 nits, vi xử lý S11 SiP tiết kiệm điện, cảm biến cảnh báo xu hướng huyết áp & ngưng thở khi ngủ, cùng sạc siêu nhanh 80% trong 30 phút.',
    key_specs: {
      screen: '1.96" Wide-Angle LTPO3 OLED (2200 nits)',
      chip: 'Apple S11 SiP (64-bit Dual-core + 4-core Neural Engine)',
      ram: '2GB',
      storage: '64GB',
      battery: '345mAh (36h Low Power) Sạc nhanh 80% / 30p',
    },
    specifications: {
      display: {
        size_inch: 1.96,
        type: 'Wide-angle LTPO3 OLED Always-On Retina display, 2200 nits (peak)',
        resolution: '496 x 416 pixels (~326 ppi)',
        refresh_rate_hz: 60,
        ppi: 326,
        protection: 'Ion-X strengthened glass / Sapphire crystal',
        features: '1Hz Always-On ticking seconds hand, 40% brighter off-angle viewing',
      },
      hardware: {
        chipset: 'Apple S11 SiP',
        cpu: 'Dual-core 64-bit processor + 4-core Neural Engine',
        gpu: 'Apple Watch GPU',
        ram_gb: 2,
        storage_gb: 64,
        storage_expansion: 'No',
        os: 'watchOS 12',
      },
      // A watch has no camera, and its heart, ECG, depth and gesture sensors are not one. The group
      // stays as {}, as the spec audit expects of a master with no category_slug in its specs
      // (DOS/Rate#1796).
      camera: {},
      battery: {
        capacity_mah: 345,
        type: 'Li-Ion 345 mAh, non-removable',
        charging: 'Wireless fast charging (0-80% in 30 min)',
        fast_charging_w: 15,
        reverse_charging: false,
      },
      design: {
        dimensions: '46 x 39 x 9.5 mm',
        weight_g: 35.8,
        materials: 'Glass front, ceramic/sapphire crystal back, aluminum or titanium frame',
        resistance: 'IP6X dust resistant, 50m water resistant (WR50 swimproof)',
        biometrics: 'Wrist Detection + Passcode + Optical Heart ID',
        keys: 'Digital Crown, Side button',
        colors: ['Jet Black', 'Rose Gold', 'Silver'],
      },
      // The GPS model: no cellular network (DOS/Rate#1793).
      cellular: {
        has_5g: false,
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 b/g/n, dual-band',
        usb: 'Magnetic fast charging puck (USB-C)',
        nfc: true,
        location: 'GPS, GLONASS, GALILEO, QZSS, BDS',
        other: '2nd-gen Ultra Wideband (UWB) Precision Finding',
        sensors:
          'Accelerometer, gyro, heart rate, barometer, always-on altimeter, compass, SpO2, VO2max, temperature (body & water), depth gauge',
      },
      multimedia: {
        loudspeaker: 'Yes (supports direct media playback & Voice Isolation calls)',
        headphone_jack_35mm: false,
        audio_features:
          'Built-in speaker for music/podcasts, directional mic with wind noise reduction',
      },
      availability: {
        announced: '2025, September 09',
        status: 'Available. Released 2025, September 19',
        prices_msrp: '11.990.000₫',
      },
      regulatory: {
        sar_head: '0.32 W/kg',
        sar_body: '0.45 W/kg',
      },
    },
    sources: {
      'connectivity.bluetooth': 'https://support.apple.com/en-us/125093',
    },
    // Health sensors as cameras, and Wi-Fi, Bluetooth and UWB and an eSIM note stored as network
    // values (DOS/Rate#1796).
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'camera.video_recording',
      'key_specs.camera',
      'cellular.technology',
      'cellular.sim_type',
      'regulatory.certifications',
    ],
  },
  // 34. Apple Watch Ultra 3 49mm 64GB (2025/2026 Flagship Adventure Smartwatch)
  {
    model_key: 'apple:watch-ultra-3-49mm:64gb',
    categorySlug: 'smartwatches',
    brand: 'Apple',
    model: 'Watch Ultra 3',
    variant_name: '49mm GPS+Cellular 64GB',
    storage_gb: 64,
    name: 'Apple Watch Ultra 3 49mm 64GB',
    slug: 'apple-watch-ultra-3-49mm-64gb',
    ram_gb: 2,
    screen_size_inch: 1.98,
    battery_mah: 580,
    has_5g: true,
    colors: ['Titan Đen (Black Titanium)', 'Titan Tự Nhiên (Natural Titanium)'],
    images: ['/img/devices/apple-watch-ultra-3-49mm-64gb.jpg'],
    description:
      'Apple Watch Ultra 3 49mm vỏ Titan Cấp 5 hàng không vũ trụ trang bị chip S11 SiP, kết nối nhắn tin vệ tinh khẩn cấp & 5G RedCap, màn hình LTPO3 OLED phẳng Sapphire 3200 nits, chuẩn lặn biển 40m EN13319 và thời lượng pin lên đến 72 giờ.',
    key_specs: {
      screen: '1.98" LTPO3 OLED Sapphire 3200 nits',
      chip: 'Apple S11 SiP + Satellite SOS & 5G RedCap',
      ram: '2GB',
      storage: '64GB',
      battery: '580mAh (36h Normal / 72h Low Power)',
    },
    specifications: {
      display: {
        size_inch: 1.98,
        type: 'Wide-angle LTPO3 OLED Always-On Retina, Flat Sapphire Crystal, 3200 nits (peak)',
        resolution: '502 x 410 pixels (~338 ppi)',
        refresh_rate_hz: 60,
        ppi: 338,
        protection: 'Flat sapphire crystal front',
        features: 'Night Mode (Red OLED shift), 1 nit minimum brightness, 1Hz Always-On',
      },
      hardware: {
        chipset: 'Apple S11 SiP + 5G RedCap & Satellite Modem',
        cpu: 'Dual-core 64-bit processor + 4-core Neural Engine',
        gpu: 'Apple Watch GPU',
        ram_gb: 2,
        storage_gb: 64,
        storage_expansion: 'No',
        os: 'watchOS 12',
      },
      // A watch has no camera, and its heart, ECG, depth and gesture sensors are not one. The group
      // stays as {}, as the spec audit expects of a master with no category_slug in its specs
      // (DOS/Rate#1796).
      camera: {},
      battery: {
        capacity_mah: 580,
        type: 'Li-Ion 580 mAh, non-removable (up to 36h normal / 72h Low Power Mode)',
        charging: 'Wireless fast charging (0-80% in 45 min)',
        fast_charging_w: 18,
        reverse_charging: false,
      },
      design: {
        dimensions: '49 x 44 x 14.2 mm',
        weight_g: 61.2,
        materials: 'Sapphire crystal front, ceramic/sapphire back, Grade 5 Titanium frame',
        resistance:
          'IP6X dust resistant, 100m water resistant (WR100), EN13319 dive 40m, MIL-STD 810H',
        biometrics: 'Wrist Detection + Passcode',
        keys: 'Customizable Action button, guarded Digital Crown, Side button',
        colors: ['Black Titanium', 'Natural Titanium'],
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD-5G NR n1/n2/n3/n5/n7/n8/n12/n14/n20/n25/n26/n28/n66/n71; TDD-5G NR n38/n40/n41/n53',
        sim_type: 'eSIM',
        technology: 'GSM / HSPA / LTE / 5G RedCap / Satellite',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 b/g/n, dual-band',
        usb: 'Magnetic fast charging USB-C cable',
        nfc: true,
        location: 'Precision Dual-frequency GPS (L1 and L5), GLONASS, GALILEO, QZSS, BDS',
        other: '2nd-gen Ultra Wideband (UWB) chip, Satellite SOS messaging',
        sensors:
          'Accelerometer, gyro, heart rate, barometer, always-on altimeter (-500m to 9000m), compass, SpO2, VO2max, temperature, depth gauge',
      },
      multimedia: {
        loudspeaker: 'Dual speakers (40% louder) + 86-decibel Siren (audible up to 180m)',
        headphone_jack_35mm: false,
        audio_features: 'Three-microphone array with beamforming and wind noise mitigation',
      },
      availability: {
        announced: '2025, September 09',
        status: 'Available. Released 2025, September 19',
        prices_msrp: '23.990.000₫',
      },
      regulatory: {
        sar_head: '0.38 W/kg',
        sar_body: '0.52 W/kg',
      },
    },
    sources: {
      'cellular.bands_5g': 'https://support.apple.com/en-us/125095',
      'connectivity.bluetooth': 'https://support.apple.com/en-us/125095',
    },
    // Health sensors as cameras (DOS/Rate#1796).
    retract_spec_fields: [
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'camera.video_recording',
      'key_specs.camera',
      'regulatory.certifications',
    ],
  },
  // 35. Apple AirPods Pro 3 USB-C (2025/2026 Flagship ANC Earbuds)
  {
    model_key: 'apple:airpods-pro-3:standard',
    categorySlug: 'earbuds',
    brand: 'Apple',
    model: 'AirPods Pro 3 USB-C',
    variant_name: 'Tiêu chuẩn',
    storage_gb: null,
    name: 'Apple AirPods Pro 3 USB-C',
    slug: 'apple-airpods-pro-3-usb-c',
    ram_gb: null,
    screen_size_inch: null,
    battery_mah: 540,
    has_5g: false,
    colors: ['Trắng (White)'],
    images: ['/img/devices/apple-airpods-pro-3-usb-c.jpg'],
    description:
      'Apple AirPods Pro 3 USB-C trang bị chip âm thanh Apple H3 thế hệ mới khử tiếng ồn chủ động ANC gấp 3 lần, cảm biến đo nhịp tim & nhiệt độ cơ thể trong ống tai, chế độ Trợ thính chuẩn lâm sàng (Clinical-Grade Hearing Aid) và hộp sạc MagSafe tích hợp UWB U2.',
    key_specs: {
      chip: 'Apple H3 Headphone Chip + Apple U2 (Case)',
      battery: '6.5h (Tai nghe) / 32h (Hộp sạc MagSafe USB-C)',
    },
    specifications: {
      // Earbuds have no display, cameras or cellular network. The groups stay as {}, as the
      // spec audit expects of a master with no category_slug in its specs (DOS/Rate#1793).
      display: {},
      hardware: {
        chipset: 'Apple H3 Headphone Chip (Earbuds) + Apple U2 Ultra Wideband (Charging Case)',
      },
      camera: {},
      battery: {
        capacity_mah: 540,
        type: 'Rechargeable Li-Ion (up to 6.5h listening with ANC / 32h total with MagSafe Case)',
        charging:
          'USB-C, MagSafe, Apple Watch charger, or Qi-certified wireless chargers (5 min = 1h)',
        fast_charging_w: 5,
        reverse_charging: false,
      },
      design: {
        dimensions: '45.2 x 60.6 x 21.7 mm (Case)',
        weight_g: 50.2,
        materials: 'Recessed acoustic mesh, silicone ear tips (XXS, XS, S, M, L), lanyard loop',
        resistance: 'IP54 dust, sweat, and water resistant (both earbuds and MagSafe case)',
        keys: 'Touch Control stems, Case setup button',
        colors: ['White'],
      },
      cellular: {},
      connectivity: {
        usb: 'USB Type-C',
        sensors:
          'In-ear heart rate sensor, in-ear temperature sensor, skin-detect sensor, motion-detecting accelerometer, speech-detecting accelerometer',
      },
      multimedia: {
        loudspeaker: 'Custom high-excursion Apple driver + Built-in Case speaker for Find My',
        audio_features:
          '3x Pro Active Noise Cancellation, Adaptive Audio, Transparency mode, Conversation Awareness, Clinical-Grade Hearing Aid',
      },
      availability: {
        announced: '2025, September 09',
        status: 'Available. Released 2025, September 19',
        prices_msrp: '6.490.000₫',
      },
      regulatory: {
        sar_head: '0.09 W/kg',
      },
    },
    // Template text an earlier version of this seed wrote: a display, cameras, a cellular
    // network and phone hardware earbuds do not have (DOS/Rate#1793).
    retract_spec_fields: [
      'display.size_inch',
      'display.type',
      'display.resolution',
      'display.refresh_rate_hz',
      'display.features',
      'hardware.cpu',
      'hardware.gpu',
      'hardware.ram_gb',
      'hardware.storage_gb',
      'hardware.storage_expansion',
      'hardware.os',
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'design.biometrics',
      'cellular.has_5g',
      'cellular.sim_type',
      'cellular.technology',
      'connectivity.bluetooth',
      'connectivity.wlan',
      'connectivity.nfc',
      'connectivity.location',
      'multimedia.headphone_jack_35mm',
      'regulatory.certifications',
      'key_specs.screen',
      'key_specs.ram',
      'key_specs.storage',
      'key_specs.camera',
    ],
  },
  // 36. Sony WF-1000XM6 (2025/2026 Flagship Hi-Res LDAC ANC Earbuds)
  {
    model_key: 'sony:wf-1000xm6:standard',
    categorySlug: 'earbuds',
    brand: 'Sony',
    model: 'WF-1000XM6',
    variant_name: 'Tiêu chuẩn',
    storage_gb: null,
    name: 'Sony WF-1000XM6',
    slug: 'sony-wf-1000xm6',
    ram_gb: null,
    screen_size_inch: null,
    battery_mah: 550,
    has_5g: false,
    // Sony lists two colours for the XM6, Black and Platinum Silver; "Smoky Pink" was an XM5
    // colour, and an earlier version of this seed wrote a stray Cyrillic word into the second
    // one (DOS/Rate#1800).
    colors: ['Đen (Black)', 'Bạc (Platinum Silver)'],
    sources: {
      colors: 'https://www.sony.ca/en/audio/headphones/all-headphones/p/wf1000xm6-s',
      'design.colors': 'https://www.sony.co.uk/headphones/products/wf-1000xm6',
    },
    images: ['/img/devices/sony-wf-1000xm6.jpg'],
    description:
      'Sony WF-1000XM6 trang bị bộ đôi chip xử lý Integrated Processor V3 và QN3e HD Noise Cancelling Processor cùng màng loa Dynamic Driver X 8.4mm thế hệ mới, hỗ trợ Hi-Res Audio Wireless LDAC 990kbps, DSEE Ultimate AI và pin 8.5 giờ bật ANC.',
    key_specs: {
      chip: 'Sony V3 + QN3e HD Noise Cancelling Dual-Processor',
      battery: '8.5h (ANC On) / 26h (Hộp sạc Qi USB-C)',
    },
    specifications: {
      // Earbuds have no display, cameras or cellular network. The groups stay as {}, as the
      // spec audit expects of a master with no category_slug in its specs (DOS/Rate#1793).
      display: {},
      hardware: {
        chipset: 'Sony Integrated Processor V3 + QN3e HD Noise Cancelling Processor',
      },
      camera: {},
      battery: {
        capacity_mah: 550,
        type: 'Rechargeable Li-Ion (8.5h ANC on / 12h ANC off / 26h total with case)',
        charging: 'USB-C PD & Qi wireless charging (3 min quick charge = 60 min playback)',
        fast_charging_w: 5,
        reverse_charging: false,
      },
      design: {
        dimensions: '64.0 x 40.0 x 25.8 mm (Case)',
        weight_g: 46.8,
        materials:
          'Recycled ABS matte texture body + Polyurethane foam noise isolation earbud tips (SS, S, M, L)',
        resistance: 'IPX4 splash and sweat resistant',
        keys: 'Left/Right capacitive touch sensors, Case pairing button',
        colors: ['Black', 'Platinum Silver'],
      },
      cellular: {},
      connectivity: {
        usb: 'USB Type-C + Qi Wireless Charging',
        sensors:
          'Bone conduction sensor, dual proximity sensors, gyro/accelerometer for head gestures',
      },
      multimedia: {
        loudspeaker: '8.4mm Dynamic Driver X with dome-edge dual-layer diaphragm',
        audio_features:
          'Hi-Res Audio Wireless, LDAC 990kbps, DSEE Ultimate, Speak-to-Chat, Adaptive Sound Control, Auracast',
      },
      availability: {
        announced: '2025, June 12',
        status: 'Available. Released 2025, July',
        prices_msrp: '6.990.000₫',
      },
      regulatory: {
        sar_head: '0.08 W/kg',
      },
    },
    // Template text an earlier version of this seed wrote: a display, cameras, a cellular
    // network and phone hardware earbuds do not have (DOS/Rate#1793).
    retract_spec_fields: [
      'display.size_inch',
      'display.type',
      'display.resolution',
      'display.refresh_rate_hz',
      'display.features',
      'hardware.cpu',
      'hardware.gpu',
      'hardware.ram_gb',
      'hardware.storage_gb',
      'hardware.storage_expansion',
      'hardware.os',
      'camera.rear_setup',
      'camera.main_camera',
      'camera.second_camera',
      'camera.front_camera',
      'design.biometrics',
      'cellular.has_5g',
      'cellular.sim_type',
      'cellular.technology',
      'connectivity.bluetooth',
      'connectivity.wlan',
      'connectivity.nfc',
      'multimedia.headphone_jack_35mm',
      'regulatory.certifications',
      'key_specs.screen',
      'key_specs.ram',
      'key_specs.storage',
      'key_specs.camera',
    ],
  },
  // Sourced iPhone 18 Pro, 18 Pro Max and Galaxy S26 Ultra 256GB seeds (flagship-seed-sourced-
  // 2026.ts), in place of the earlier unsourced entries.
  ...SOURCED_SEEDS_2026,
  // Sourced iPhone 16e 128GB seed (flagship-seed-sourced-2025.ts, DOS/Rate#1718): the master
  // the DOS/Rate#594 offer move created lacked three spec groups.
  ...SOURCED_SEEDS_2025,
  // Sourced iPhone 17e 256GB and 512GB seeds (flagship-seed-sourced-iphone-17e.ts,
  // DOS/Rate#1737): the 16e's successor had no master.
  ...SOURCED_SEEDS_IPHONE_17E,
  // Wave 1 sourced Apple tablet and laptop seeds (flagship-seed-sourced-wave1-tablets-laptops.ts,
  // DOS/Rate#1994): models on 3 or more chains with no master.
  ...SOURCED_SEEDS_WAVE1_TABLETS,
  ...SOURCED_SEEDS_WAVE1_LAPTOPS,
  // Wave 1 sourced smartphone seeds (flagship-seed-sourced-wave1-*.ts, DOS/Rate#1993).
  ...SOURCED_SEEDS_WAVE1_APPLE,
  ...SOURCED_SEEDS_WAVE1_SAMSUNG_A,
  ...SOURCED_SEEDS_WAVE1_SAMSUNG_FLAGSHIP,
  ...SOURCED_SEEDS_WAVE1_XIAOMI,
  ...SOURCED_SEEDS_WAVE1_OPPO,
  // Wave 1 sourced dual 4G/5G smartphone seeds (flagship-seed-sourced-wave1-4g5g.ts, DOS/Rate#2029).
  ...SOURCED_SEEDS_WAVE1_4G5G,
  // Wave 1 sourced smartwatch and earbud seeds (flagship-seed-sourced-watch-earbuds-wave1.ts,
  // DOS/Rate#1995): models on two or more chains with no master.
  ...SOURCED_SEEDS_WATCH_EARBUDS_WAVE1,
  // Wave 2 sourced tablet and laptop seeds (flagship-seed-sourced-wave2-tablets-laptops.ts,
  // DOS/Rate#2045): models on two or more chains with no master.
  ...SOURCED_SEEDS_WAVE2_TABLETS,
  ...SOURCED_SEEDS_WAVE2_LAPTOPS,
  // Wave 2 sourced smartwatch and earbud seeds (flagship-seed-sourced-wave2-watch-other.ts,
  // DOS/Rate#2046): models on two or more chains with no master.
  ...SOURCED_SEEDS_WAVE2_WATCH_OTHER,
  // Wave 2 sourced smartphone seeds (flagship-seed-sourced-wave2-phones.ts, DOS/Rate#2044).
  ...SOURCED_SEEDS_WAVE2_PHONES,
  // Wave 3 sourced television, refrigerator and air purifier seeds
  // (flagship-seed-sourced-wave3-appliances.ts, DOS/Rate#2190).
  ...SOURCED_SEEDS_WAVE3_APPLIANCES,
  // Wave 4 sourced washing machine, air conditioner and camera seeds
  // (flagship-seed-sourced-wave4-appliances-cameras.ts, DOS/Rate#2292).
  ...SOURCED_SEEDS_WAVE4,
  // Wave 4b sourced refrigerator, washing machine, air conditioner and air purifier seeds for
  // the top-gap keys (flagship-seed-sourced-wave4b-appliances.ts, DOS/Rate#2435).
  ...SOURCED_SEEDS_WAVE4B,
  // Wave 5 sourced television and monitor seeds
  // (flagship-seed-sourced-wave5-tvs-monitors.ts, DOS/Rate#2432).
  ...SOURCED_SEEDS_WAVE5_TVS_MONITORS,
];

/**
 * A seed Item with its variants (design doc 4.1, 5.3, DOS/Rate#1152): Item-level specs
 * come from the first variant without its storage, which stays a variant override.
 */
export interface FlagshipItemSeed {
  itemKey: string;
  categorySlug: FlagshipDeviceSeed['categorySlug'];
  brand: string;
  model: string;
  /** The first variant's name without its trailing storage. */
  name: string;
  description: string;
  images: string[];
  specifications: ProductSpecifications;
  key_specs: KeySpecs;
  /** The retracted spec paths of its variants (FlagshipDeviceSeed.retract_spec_fields). */
  retract_spec_fields: readonly string[];
  variants: FlagshipDeviceSeed[];
}

/** Groups the flat seed list by Item (`brand:model`, the key's first two segments). */
export function flagshipSeedsByItem(
  seeds: readonly FlagshipDeviceSeed[] = FLAGSHIP_DEVICES_TO_SEED
): FlagshipItemSeed[] {
  const items = new Map<string, FlagshipItemSeed>();
  for (const seed of seeds) {
    const parts = splitModelKey(seed.model_key);
    if (!parts) continue;
    const existing = items.get(parts.itemKey);
    if (existing) {
      existing.variants.push(seed);
      existing.retract_spec_fields = [
        ...new Set([...existing.retract_spec_fields, ...(seed.retract_spec_fields ?? [])]),
      ];
      continue;
    }
    // Storage and RAM are per variant (design doc 4.1): never on the Item.
    const hardware = { ...seed.specifications.hardware };
    delete hardware.storage_gb;
    delete hardware.ram_gb;
    const keySpecs = { ...seed.key_specs };
    delete keySpecs.storage;
    delete keySpecs.ram;
    items.set(parts.itemKey, {
      itemKey: parts.itemKey,
      categorySlug: seed.categorySlug,
      brand: seed.brand,
      model: seed.model,
      // Only a trailing storage leaves the name: "Watch Series 11 46mm GPS 64GB" keeps
      // its case size, "Xiaomi 18 Pro Max 512GB" (variant "16GB/512GB") loses the 512GB.
      name: seed.name.replace(/ \d+(?:[.,]\d+)? ?(?:GB|TB)$/i, ''),
      description: seed.description,
      images: seed.images,
      specifications: { ...seed.specifications, hardware },
      key_specs: keySpecs as KeySpecs,
      retract_spec_fields: [...(seed.retract_spec_fields ?? [])],
      variants: [seed],
    });
  }
  return [...items.values()];
}
