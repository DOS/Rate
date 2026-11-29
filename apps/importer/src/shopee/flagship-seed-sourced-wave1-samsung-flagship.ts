import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

// Samsung Vietnam business pages carry the full "Thông số kỹ thuật" table as plain HTML (the
// consumer /specs/ pages render it with JavaScript), one page per 256GB SKU.
const VN_S25_ULTRA =
  'https://www.samsung.com/vn/business/smartphones/galaxy-s/galaxy-s25-ultra-titanium-black-256gb-sm-s938bzkbxxv/';
const VN_S25_ULTRA_SPECS = 'https://www.samsung.com/vn/smartphones/galaxy-s25-ultra/specs/';
const VN_S26 =
  'https://www.samsung.com/vn/business/smartphones/galaxy-s/galaxy-s26-sky-blue-256gb-sm-s942blbcxxv';
const VN_S26_SPECS = 'https://www.samsung.com/vn/smartphones/galaxy-s26/specs/';
const VN_S26_BUY = 'https://www.samsung.com/vn/smartphones/galaxy-s26/buy/';
const VN_FOLD8_ULTRA =
  'https://www.samsung.com/vn/business/smartphones/galaxy-z/galaxy-z-fold8-ultra-graphite-256gb-sm-f976bzkdxxv/';
const VN_FOLD8_ULTRA_BUY = 'https://www.samsung.com/vn/smartphones/galaxy-z-fold8-ultra/buy/';
const VN_FOLD8 =
  'https://www.samsung.com/vn/business/smartphones/galaxy-z/galaxy-z-fold8-graphite-256gb-sm-f971bzkdxxv/';
const VN_FOLD8_BUY = 'https://www.samsung.com/vn/smartphones/galaxy-z-fold8/buy/';

const GSM_S25_ULTRA = 'https://www.gsmarena.com/samsung_galaxy_s25_ultra-13322.php';
const GSM_S26 = 'https://www.gsmarena.com/samsung_galaxy_s26_5g-14456.php';
const GSM_FOLD8_ULTRA = 'https://www.gsmarena.com/samsung_galaxy_z_fold8_ultra_5g-14802.php';
const GSM_FOLD8 = 'https://www.gsmarena.com/samsung_galaxy_z_fold_wide_5g-14673.php';
const FPT_S26 = 'https://fptshop.com.vn/dien-thoai/samsung-galaxy-s26';

/**
 * Sourced seeds for four Samsung flagships (DOS/Rate#1993, wave 1), one 256GB entry each:
 * Galaxy S25 Ultra, Galaxy S26, Galaxy Z Fold8 Ultra and Galaxy Z Fold8. Spec-only, like every
 * seed: no listing, price, merchant or review, and no `images` (Rate holds no licensed picture).
 * Every spec group is cited in `sources` (a whole group, or a field path where the page is
 * narrower, -> URL).
 *
 * Market and model: the Vietnamese models, read from the 256GB SKU page of samsung.com/vn
 * (SM-S938B/DS, SM-S942B/DS, SM-F976B, SM-F971B; SKU suffix XXV). The "Thông số kỹ thuật" table
 * of those pages gives size, resolution, cameras (megapixels and apertures), 12GB RAM at 256GB,
 * 2G/3G/4G/5G bands, Wi-Fi, Bluetooth version, dimensions, weight and the typical battery
 * capacity. GSMArena fills what the Samsung table does not state (announce date, materials,
 * chipset name, camera sensor detail, video modes, charging wattage, IP rating of the S25 Ultra,
 * speaker). The Samsung Vietnam table never names the chipset: for the Galaxy S26 the 10-core
 * CPU at 3.8/3.26/2.76 GHz on samsung.com/vn is the Exynos 2600 (the Snapdragon 8 Elite Gen 5
 * is 8-core), which FPT Shop's Vietnamese S26 page and GSMArena's ROW column name; the other
 * three read "Snapdragon 8 Elite (Gen 5) for Galaxy" in Samsung Vietnam's own text.
 *
 * Foldables: `display.size_inch` / `screen_size_inch` is the main (inner) display (Fold8 Ultra
 * 8.0", Fold8 7.6"); the cover display is stated in `display.features`. Weight and the first
 * dimension line are as Samsung lists them (unfolded), the folded size is stated too.
 *
 * Battery: the typical capacity Samsung Vietnam lists (S25 Ultra 5000, S26 4300, Fold8 Ultra
 * 5000, Fold8 4800 mAh); where the page also gives the rated capacity it is in `battery.type`.
 * The S25 Ultra's samsung.com/vn buy page lists no purchase options any more, but its 256GB SKU
 * page and specs page remain; its availability is the GSMArena one.
 *
 * Left out because no fetched page states them: SAR (GSMArena lists a US and an EU figure, and
 * the Vietnamese value is not stated), FCC ID and the Vietnamese price (a retail value that
 * changes). The Fold8 Ultra and Fold8 are also sold in 512GB (12GB RAM on samsung.com/vn): those keys are not
 * part of this seed. Researched on 2026-11-29.
 */
export const SOURCED_SEEDS_WAVE1_SAMSUNG_FLAGSHIP: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy S25 Ultra',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-s25-ultra:256gb',
    name: 'Samsung Galaxy S25 Ultra 256GB',
    slug: 'samsung-galaxy-s25-ultra-256gb',
    description:
      'Samsung Galaxy S25 Ultra (SM-S938B/DS): màn hình Dynamic AMOLED 2X 6.9 inch, chip Snapdragon 8 Elite, 12GB RAM, camera sau 200MP + 50MP + 50MP + 10MP, pin 5000 mAh, hỗ trợ S Pen.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.9,
    battery_mah: 5000,
    has_5g: true,
    colors: [
      'Xanh Titan',
      'Đen Titan',
      'Xám Titan',
      'Bạc Titan',
      'Đen Tuyền Titan',
      'Xanh Ngọc Titan',
      'Vàng Hồng Titan',
    ],
    images: [],
    key_specs: {
      screen: '6.9" Dynamic AMOLED 2X, 3120 x 1440 (Quad HD+), 120Hz',
      chip: 'Snapdragon 8 Elite',
      ram: '12GB',
      storage: '256GB',
      camera: 'Sau 200MP + 50MP + 50MP + 10MP; trước 12MP',
      battery: '5000 mAh (typical), 45W có dây',
    },
    specifications: {
      availability: {
        announced: '2025, January 22',
        status: 'Available. Released 2025, February 03',
      },
      design: {
        dimensions: '162.8 x 77.6 x 8.2 mm',
        weight_g: 218,
        materials:
          'Glass front (Corning Gorilla Armor 2), glass back (Gorilla Glass Victus 2), titanium frame (grade 5)',
        resistance: 'IP68 dust tight and water resistant (immersible up to 1.5m for 30 min)',
        biometrics: 'Fingerprint (under display, ultrasonic)',
        colors: [
          'Xanh Titan',
          'Đen Titan',
          'Xám Titan',
          'Bạc Titan',
          'Đen Tuyền Titan',
          'Xanh Ngọc Titan',
          'Vàng Hồng Titan',
        ],
      },
      display: {
        size_inch: 6.9,
        type: 'Dynamic AMOLED 2X, 120 Hz (S Pen support)',
        resolution: '3120 x 1440 (Quad HD+)',
        refresh_rate_hz: 120,
        ppi: 498,
        protection: 'Corning Gorilla Armor 2',
      },
      hardware: {
        chipset: 'Qualcomm SM8750-AC Snapdragon 8 Elite (3 nm)',
        cpu: 'Octa-core (2x4.47 GHz Oryon V2 Phoenix L + 6x3.53 GHz Oryon V2 Phoenix M)',
        gpu: 'Adreno 830 (1200 MHz)',
        ram_gb: 12,
        storage_gb: 256,
        storage_expansion: 'No',
        os: 'Android 15, upgradable to Android 17, up to 7 major OS updates, One UI 9',
      },
      battery: {
        capacity_mah: 5000,
        type: 'Li-Ion 5000 mAh (typical)',
        charging:
          '45W wired, PD3.0, 65% in 30 min; 15W wireless (Qi2 Ready); 4.5W reverse wireless',
        fast_charging_w: 45,
        reverse_charging: '4.5W reverse wireless',
      },
      camera: {
        rear_setup: 'Quad camera',
        main_camera: '200 MP, f/1.7, 24mm (wide), 1/1.3", 0.6µm, multi-directional PDAF, OIS',
        second_camera:
          '10 MP, f/2.4, 67mm (telephoto), 1/3.52", 1.12µm, PDAF, OIS, 3x optical zoom',
        third_camera:
          '50 MP, f/3.4, 111mm (periscope telephoto), 1/2.52", 0.7µm, PDAF, OIS, 5x optical zoom',
        fourth_camera:
          '50 MP, f/1.9, 120˚ (ultrawide), 1/2.5", 0.7µm, dual pixel PDAF, Super Steady video',
        flash: 'Laser AF, Best Face, LED flash, auto-HDR, panorama',
        video_recording:
          '8K@24/30fps, 4K@30/60/120fps, 1080p@30/60/120/240fps, 10-bit HDR, HDR10+, stereo sound rec., gyro-EIS',
        front_camera:
          '12 MP, f/2.2, 26mm (wide), 1/3.2", 1.12µm, dual pixel PDAF; 4K@30/60fps, 1080p@30fps, HDR10+',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: '802.11a/b/g/n/ac/ax/be 2.4GHz+5GHz+6GHz, EHT320, MIMO, 4096-QAM; Wi-Fi Direct',
        usb: 'USB Type-C, USB 3.2 Gen 1',
        sensors:
          'Fingerprint (under display, ultrasonic), accelerometer, gyro, proximity, compass, barometer',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
        other: 'Ultra-Wideband (UWB), Samsung DeX',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n66; TDD n38, n40, n41, n77, n78 (Sub6)',
        bands_4g:
          'FDD B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B18, B19, B20, B25, B26, B28, B66; TDD B38, B39, B40, B41',
        bands_3g: 'B1(2100), B2(1900), B4(AWS), B5(850), B8(900)',
        bands_2g: 'GSM850, GSM900, DCS1800, PCS1900',
        technology: '2G GSM, 3G WCDMA, 4G LTE FDD, 4G LTE TDD, 5G Sub6 FDD, 5G Sub6 TDD',
        data_speed: 'HSPA, LTE (CA), 5G',
        sim_type: 'Dual SIM, Nano-SIM (4FF); SIM 1 + SIM 2 / SIM 1 + eSIM / Dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Yes, with stereo speakers',
        headphone_jack_35mm: false,
        audio_features: 'High-bitrate audio support',
      },
      regulatory: {
        certifications: 'Model SM-S938B/DS (Vietnam, SKU suffix XXV)',
      },
    },
    sources: {
      availability: GSM_S25_ULTRA,
      design: VN_S25_ULTRA,
      'design.materials': GSM_S25_ULTRA,
      'design.resistance': GSM_S25_ULTRA,
      'design.biometrics': GSM_S25_ULTRA,
      'design.colors': VN_S25_ULTRA_SPECS,
      display: VN_S25_ULTRA,
      'display.ppi': GSM_S25_ULTRA,
      'display.protection': GSM_S25_ULTRA,
      hardware: VN_S25_ULTRA,
      'hardware.chipset': GSM_S25_ULTRA,
      'hardware.cpu': GSM_S25_ULTRA,
      'hardware.gpu': GSM_S25_ULTRA,
      'hardware.storage_expansion': GSM_S25_ULTRA,
      'hardware.os': GSM_S25_ULTRA,
      battery: VN_S25_ULTRA,
      'battery.charging': GSM_S25_ULTRA,
      'battery.fast_charging_w': GSM_S25_ULTRA,
      'battery.reverse_charging': GSM_S25_ULTRA,
      camera: GSM_S25_ULTRA,
      connectivity: VN_S25_ULTRA,
      'connectivity.sensors': GSM_S25_ULTRA,
      'connectivity.other': GSM_S25_ULTRA,
      cellular: VN_S25_ULTRA,
      'cellular.data_speed': GSM_S25_ULTRA,
      multimedia: GSM_S25_ULTRA,
      regulatory: VN_S25_ULTRA,
    },
    aliases: [
      'Samsung Galaxy S25 Ultra 5G 12GB/256GB',
      'Điện thoại Samsung Galaxy S25 Ultra 256GB',
      'Samsung Galaxy S25 Ultra - 12GB/256GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy S26',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-s26:256gb',
    name: 'Samsung Galaxy S26 256GB',
    slug: 'samsung-galaxy-s26-256gb',
    description:
      'Samsung Galaxy S26 (SM-S942B/DS): màn hình Dynamic AMOLED 2X 6.3 inch, chip Exynos 2600 (2 nm), 12GB RAM, camera sau 50MP + 10MP + 12MP, pin 4300 mAh, khung Armor Aluminum và chuẩn IP68.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.3,
    battery_mah: 4300,
    has_5g: true,
    colors: [
      'Tím Cobalt',
      'Xanh Sky Blue',
      'Đen Classic',
      'Trắng Classic',
      'Bạc Shadow',
      'Vàng Hồng',
    ],
    images: [],
    key_specs: {
      screen: '6.3" Dynamic AMOLED 2X, 2340 x 1080 (FHD+), 120Hz',
      chip: 'Exynos 2600 (2 nm)',
      ram: '12GB',
      storage: '256GB',
      camera: 'Sau 50MP + 10MP (3x) + 12MP; trước 12MP',
      battery: '4300 mAh (typical), 25W có dây',
    },
    specifications: {
      availability: {
        announced: '2026, February 25',
        status: 'Available. Released 2026, March 06',
      },
      design: {
        dimensions: '149.6 x 71.7 x 7.2 mm',
        weight_g: 167,
        materials:
          'Glass front (Gorilla Glass Victus 2), glass back (Gorilla Glass Victus 2), aluminum frame (Armor Aluminum 2)',
        resistance: 'IP68 dust tight and water resistant (immersible up to 1.5m for 30 min)',
        biometrics: 'Fingerprint (under display, ultrasonic)',
        colors: [
          'Tím Cobalt',
          'Xanh Sky Blue',
          'Đen Classic',
          'Trắng Classic',
          'Bạc Shadow',
          'Vàng Hồng',
        ],
      },
      display: {
        size_inch: 6.3,
        type: 'Dynamic AMOLED 2X, 120 Hz',
        resolution: '2340 x 1080 (FHD+)',
        refresh_rate_hz: 120,
        ppi: 411,
        protection: 'Corning Gorilla Glass Victus 2',
      },
      hardware: {
        chipset: 'Exynos 2600 (2 nm)',
        cpu: '10-core (1x3.80GHz C1-Ultra & 3x3.25GHz C1-Pro & 6x2.75GHz C1-Pro)',
        gpu: 'Xclipse 960',
        ram_gb: 12,
        storage_gb: 256,
        storage_expansion: 'No',
        os: 'Android 16, upgradable to Android 17, up to 7 major OS updates, One UI 9',
      },
      battery: {
        capacity_mah: 4300,
        type: 'Li-Ion 4300 mAh (typical; rated 4175 mAh)',
        charging:
          '25W wired, PD3.0, 55% in 30 min; 15W wireless (Qi2 Ready); 4.5W reverse wireless',
        fast_charging_w: 25,
        reverse_charging: '4.5W reverse wireless',
      },
      camera: {
        rear_setup: 'Triple camera',
        main_camera: '50 MP, f/1.8, 24mm (wide), 1/1.56", 1.0µm, dual pixel PDAF, OIS',
        second_camera: '10 MP, f/2.4, 67mm (telephoto), 1/3.94", 1.0µm, PDAF, OIS, 3x optical zoom',
        third_camera: '12 MP, f/2.2, 13mm, 120˚ (ultrawide), 1/2.55", 1.4µm, Super Steady video',
        flash: 'Best Face, Horizon Lock, LED flash, auto-HDR, panorama',
        video_recording:
          '8K@24/30fps, 4K@30/60fps, 1080p@30/60/120/240fps, 10-bit HDR, HDR10+, stereo sound rec., gyro-EIS',
        front_camera:
          '12 MP, f/2.2, 23mm (wide), 1/3.2", 1.12µm, dual pixel PDAF; 4K@30/60fps, 1080p@30fps, HDR10+',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: '802.11a/b/g/n/ac/ax/be 2.4GHz+5GHz+6GHz, EHT320, MIMO, 4096-QAM; Wi-Fi Direct',
        usb: 'USB Type-C, USB 3.2 Gen 1',
        sensors:
          'Fingerprint (under display, ultrasonic), accelerometer, gyro, proximity, compass, barometer',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
        other: 'Samsung DeX, Samsung Wireless DeX',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n66; TDD n38, n40, n41, n77, n78 (Sub6)',
        bands_4g:
          'FDD B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B18, B19, B20, B25, B26, B28, B66; TDD B38, B39, B40, B41',
        bands_3g: 'B1(2100), B2(1900), B4(AWS), B5(850), B8(900)',
        bands_2g: 'GSM850, GSM900, DCS1800, PCS1900',
        technology: '2G GSM, 3G WCDMA, 4G LTE FDD, 4G LTE TDD, 5G Sub6 FDD, 5G Sub6 TDD',
        data_speed: 'HSPA, LTE (CA), 5G',
        sim_type: 'Dual SIM, Nano-SIM (4FF); SIM 1 + SIM 2 / SIM 1 + eSIM / Dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Yes, with stereo speakers',
        headphone_jack_35mm: false,
        audio_features: 'High-bitrate audio support',
      },
      regulatory: {
        certifications: 'Model SM-S942B/DS (Vietnam, SKU suffix XXV)',
      },
    },
    sources: {
      availability: GSM_S26,
      design: VN_S26,
      'design.materials': GSM_S26,
      'design.biometrics': GSM_S26,
      'design.colors': VN_S26_SPECS,
      display: VN_S26,
      'display.ppi': GSM_S26,
      hardware: VN_S26,
      'hardware.chipset': GSM_S26,
      'hardware.chipset.corroboration': FPT_S26,
      'hardware.cpu': GSM_S26,
      'hardware.gpu': GSM_S26,
      'hardware.ram_gb': VN_S26_BUY,
      'hardware.storage_expansion': GSM_S26,
      'hardware.os': GSM_S26,
      battery: VN_S26,
      'battery.charging': GSM_S26,
      'battery.fast_charging_w': GSM_S26,
      'battery.reverse_charging': GSM_S26,
      camera: GSM_S26,
      connectivity: VN_S26,
      'connectivity.sensors': GSM_S26,
      'connectivity.other': GSM_S26,
      cellular: VN_S26,
      'cellular.data_speed': GSM_S26,
      multimedia: GSM_S26,
      regulatory: VN_S26_BUY,
    },
    aliases: [
      'Samsung Galaxy S26 - 12GB/256GB',
      'Điện thoại Samsung Galaxy S26 5G 256GB',
      'Samsung Galaxy S26 5G 12GB/256GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy Z Fold8 Ultra',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-z-fold8-ultra:256gb',
    name: 'Samsung Galaxy Z Fold8 Ultra 256GB',
    slug: 'samsung-galaxy-z-fold8-ultra-256gb',
    description:
      'Samsung Galaxy Z Fold8 Ultra (SM-F976B): màn hình chính gập Dynamic AMOLED 2X 8.0 inch và màn hình phụ 6.5 inch, chip Snapdragon 8 Elite Gen 5 for Galaxy, 12GB RAM, camera sau 200MP + 50MP + 10MP, pin 5000 mAh, chuẩn IP48.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 8.0,
    battery_mah: 5000,
    has_5g: true,
    colors: ['Tím Shadow', 'Xanh Shadow', 'Đen Graphite', 'Trắng Cream'],
    images: [],
    key_specs: {
      screen:
        'Chính 8.0" Dynamic AMOLED 2X 2504 x 2256 (QXGA+), 120Hz; phụ 6.5" 2520 x 1080 (FHD+)',
      chip: 'Snapdragon 8 Elite Gen 5 for Galaxy',
      ram: '12GB',
      storage: '256GB',
      camera: 'Sau 200MP + 50MP + 10MP; trước 10MP (trong) + 10MP (ngoài)',
      battery: '5000 mAh (typical), 45W có dây, 20W không dây',
    },
    specifications: {
      availability: {
        announced: '2026, July 22',
        status: 'Available. Released 2026, July 22',
      },
      design: {
        dimensions: 'Unfolded: 158.4 x 143.2 x 4.1 mm; folded: 158.4 x 72.8 x 8.9 mm',
        weight_g: 215,
        materials:
          'Glass front (Gorilla Glass Victus Ceramic 3) (folded), plastic front (unfolded), glass back (Gorilla Glass Victus 2), aluminum frame (Advanced Armor Aluminum)',
        resistance: 'IP48 dust and water resistant (dust > 1mm; immersible up to 1.5m for 30 min)',
        biometrics: 'Fingerprint (side-mounted)',
        colors: ['Tím Shadow', 'Xanh Shadow', 'Đen Graphite', 'Trắng Cream'],
      },
      display: {
        size_inch: 8.0,
        type: 'Foldable (Folder) Dynamic AMOLED 2X, 120 Hz',
        resolution: '2504 x 2256 (QXGA+)',
        refresh_rate_hz: 120,
        ppi: 422,
        features:
          'Cover display: 6.5 inch (164.8mm full rectangle), 2520 x 1080 (FHD+), Dynamic AMOLED 2X, Corning Gorilla Glass Ceramic 3',
      },
      hardware: {
        chipset: 'Qualcomm SM8850-1-AD Snapdragon 8 Elite Gen 5 for Galaxy (3 nm)',
        cpu: 'Octa-core (2x4.74 GHz Oryon V3 Phoenix L + 6x3.62 GHz Oryon V3 Phoenix M)',
        gpu: 'Adreno 840 (1.3GHz)',
        ram_gb: 12,
        storage_gb: 256,
        storage_expansion: 'No',
        os: 'Android 17, up to 7 major OS updates, One UI 9',
      },
      battery: {
        capacity_mah: 5000,
        type: 'Si/C Li-Ion 5000 mAh (typical; rated 4854 mAh)',
        charging:
          '45W wired, PD3.0, QC2.0, 67% in 30 min; 20W wireless (Qi2.2); 4.5W reverse wireless',
        fast_charging_w: 45,
        reverse_charging: '4.5W reverse wireless',
      },
      camera: {
        rear_setup: 'Triple camera',
        main_camera: '200 MP, f/1.7, 23mm (wide), 1/1.3", 0.6µm, multi-directional PDAF, OIS',
        second_camera:
          '10 MP, f/2.4, 69mm (telephoto), 1/3.94", 1.0µm, PDAF (17cm - ∞), OIS, 3x optical zoom',
        third_camera: '50 MP, f/1.9, 120˚ (ultrawide), 1/2.51", 0.7µm, multi-directional PDAF',
        flash: 'LED flash, HDR, panorama',
        video_recording:
          '8K@30fps, 4K@30/60/120fps, 1080p@30/60/120/240fps, 10-bit HDR, HDR10+, gyro-EIS, OIS',
        front_camera:
          'Inner: 10 MP, f/2.2, 18mm (ultrawide), 1/3.52", 1.12µm; cover: 10 MP, f/2.2, 24mm (wide), 1/3.52", 1.12µm; 4K@30/60fps, 1080p@30/60fps, gyro-EIS',
      },
      connectivity: {
        bluetooth: '6.0',
        wlan: '802.11a/b/g/n/ac/ax/be 2.4GHz+5GHz+6GHz, EHT320, MIMO, 4096-QAM; Wi-Fi Direct',
        usb: 'USB Type-C, USB 3.2 Gen 1',
        sensors: 'Fingerprint (side-mounted), accelerometer, gyro, proximity, compass, barometer',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
        other: 'Ultra-Wideband (UWB), Samsung DeX',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n66; TDD n38, n40, n41, n77, n78 (Sub6)',
        bands_4g:
          'FDD B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B18, B19, B20, B25, B26, B28, B66; TDD B38, B39, B40, B41',
        bands_3g: 'B1(2100), B2(1900), B4(AWS), B5(850), B8(900)',
        bands_2g: 'GSM850, GSM900, DCS1800, PCS1900',
        technology: '2G GSM, 3G WCDMA, 4G LTE FDD, 4G LTE TDD, 5G Sub6 FDD, 5G Sub6 TDD',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Dual SIM, Nano-SIM (4FF); SIM 1 + eSIM / Dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Yes, with stereo speakers',
        headphone_jack_35mm: false,
        audio_features: 'High-bitrate audio support',
      },
      regulatory: {
        certifications: 'Model SM-F976B (Vietnam, SKU suffix XXV)',
      },
    },
    sources: {
      availability: GSM_FOLD8_ULTRA,
      design: VN_FOLD8_ULTRA,
      'design.materials': GSM_FOLD8_ULTRA,
      'design.resistance': GSM_FOLD8_ULTRA,
      'design.biometrics': GSM_FOLD8_ULTRA,
      'design.colors': VN_FOLD8_ULTRA_BUY,
      display: VN_FOLD8_ULTRA,
      'display.ppi': GSM_FOLD8_ULTRA,
      'display.features': VN_FOLD8_ULTRA,
      hardware: VN_FOLD8_ULTRA,
      'hardware.chipset': GSM_FOLD8_ULTRA,
      'hardware.cpu': GSM_FOLD8_ULTRA,
      'hardware.gpu': GSM_FOLD8_ULTRA,
      'hardware.ram_gb': VN_FOLD8_ULTRA_BUY,
      'hardware.storage_expansion': GSM_FOLD8_ULTRA,
      'hardware.os': GSM_FOLD8_ULTRA,
      battery: VN_FOLD8_ULTRA,
      'battery.charging': GSM_FOLD8_ULTRA,
      'battery.fast_charging_w': GSM_FOLD8_ULTRA,
      'battery.reverse_charging': GSM_FOLD8_ULTRA,
      camera: GSM_FOLD8_ULTRA,
      connectivity: VN_FOLD8_ULTRA,
      'connectivity.sensors': GSM_FOLD8_ULTRA,
      'connectivity.other': GSM_FOLD8_ULTRA,
      cellular: VN_FOLD8_ULTRA,
      'cellular.data_speed': GSM_FOLD8_ULTRA,
      multimedia: GSM_FOLD8_ULTRA,
      regulatory: VN_FOLD8_ULTRA_BUY,
    },
    aliases: [
      'Samsung Galaxy Z Fold8 Ultra 5G 12GB/256GB',
      'Điện thoại Samsung Galaxy Z Fold8 Ultra 256GB',
      'Samsung Galaxy Z Fold8 Ultra - 12GB/256GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy Z Fold8',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-z-fold8:256gb',
    name: 'Samsung Galaxy Z Fold8 256GB',
    slug: 'samsung-galaxy-z-fold8-256gb',
    description:
      'Samsung Galaxy Z Fold8 (SM-F971B): màn hình chính gập Dynamic AMOLED 2X 7.6 inch và màn hình phụ 5.5 inch, chip Snapdragon 8 Elite Gen 5 for Galaxy, 12GB RAM, camera sau 50MP + 50MP, pin 4800 mAh, nặng 201 g, chuẩn IP48.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 7.6,
    battery_mah: 4800,
    has_5g: true,
    colors: ['Tím Lavender', 'Xanh Pistachio', 'Đen Graphite', 'Trắng Cream'],
    images: [],
    key_specs: {
      screen:
        'Chính 7.6" Dynamic AMOLED 2X 1848 x 2448 (QXGA+), 120Hz; phụ 5.5" 1972 x 1248 (WUXGA+)',
      chip: 'Snapdragon 8 Elite Gen 5 for Galaxy',
      ram: '12GB',
      storage: '256GB',
      camera: 'Sau 50MP + 50MP; trước 10MP (trong) + 10MP (ngoài)',
      battery: '4800 mAh (typical), 45W có dây, 20W không dây',
    },
    specifications: {
      availability: {
        announced: '2026, July 22',
        status: 'Available. Released 2026, July 22',
      },
      design: {
        dimensions: 'Unfolded: 161.4 x 123.9 x 4.5 mm; folded: 81.9 x 123.9 x 9.7 mm',
        weight_g: 201,
        materials:
          'Glass front (Gorilla Glass Victus Ceramic 3) (folded), plastic front (unfolded), glass back (Gorilla Glass Victus 2), aluminum frame (Armor Aluminum)',
        resistance: 'IP48 dust and water resistant (dust > 1mm; immersible up to 1.5m for 30 min)',
        biometrics: 'Fingerprint (side-mounted)',
        colors: ['Tím Lavender', 'Xanh Pistachio', 'Đen Graphite', 'Trắng Cream'],
      },
      display: {
        size_inch: 7.6,
        type: 'Foldable (Folder) Dynamic AMOLED 2X, 120 Hz',
        resolution: '1848 x 2448 (QXGA+)',
        refresh_rate_hz: 120,
        ppi: 404,
        features:
          'Cover display: 5.5 inch (138.4mm full rectangle), 1972 x 1248 (WUXGA+), Dynamic AMOLED 2X, Corning Gorilla Glass Ceramic 3',
      },
      hardware: {
        chipset: 'Qualcomm SM8850-1-AD Snapdragon 8 Elite Gen 5 for Galaxy (3 nm)',
        cpu: 'Octa-core (2x4.74 GHz Oryon V3 Phoenix L + 6x3.62 GHz Oryon V3 Phoenix M)',
        gpu: 'Adreno 840 (1.3GHz)',
        ram_gb: 12,
        storage_gb: 256,
        storage_expansion: 'No',
        os: 'Android 17, up to 7 major OS updates, One UI 9',
      },
      battery: {
        capacity_mah: 4800,
        type: 'Si/C Li-Ion 4800 mAh (typical; rated 4660 mAh)',
        charging: '45W wired, QC2.0, 63% in 30 min; 20W wireless; 4.5W reverse wireless',
        fast_charging_w: 45,
        reverse_charging: '4.5W reverse wireless',
      },
      camera: {
        rear_setup: 'Dual camera',
        main_camera: '50 MP, f/1.8, 23mm (wide), 1/1.56", 1.0µm, dual pixel PDAF, OIS',
        second_camera:
          '50 MP, f/1.9, 13mm, 120˚ (ultrawide), 1/2.51", 0.7µm, multi-directional PDAF',
        flash: 'LED flash, HDR, panorama',
        video_recording: '8K@30fps, 4K@30/60/120fps, 1080p@30/60/120/240fps, gyro-EIS, OIS',
        front_camera:
          'Inner: 10 MP, f/2.2, 18mm (ultrawide), 1/3.52", 1.12µm; cover: 10 MP, f/2.2, 24mm (wide), 1/3.52", 1.12µm; 4K@30/60fps, 1080p@30/60fps, gyro-EIS',
      },
      connectivity: {
        bluetooth: '6.0',
        wlan: '802.11a/b/g/n/ac/ax/be 2.4GHz+5GHz+6GHz, EHT320, MIMO, 4096-QAM; Wi-Fi Direct',
        usb: 'USB Type-C, USB 3.2 Gen 1',
        sensors: 'Fingerprint (side-mounted), accelerometer, gyro, proximity, compass, barometer',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
        other: 'Ultra-Wideband (UWB), Samsung DeX',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n66; TDD n38, n40, n41, n77, n78 (Sub6)',
        bands_4g:
          'FDD B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B18, B19, B20, B25, B26, B28, B66; TDD B38, B39, B40, B41',
        bands_3g: 'B1(2100), B2(1900), B4(AWS), B5(850), B8(900)',
        bands_2g: 'GSM850, GSM900, DCS1800, PCS1900',
        technology: '2G GSM, 3G WCDMA, 4G LTE FDD, 4G LTE TDD, 5G Sub6 FDD, 5G Sub6 TDD',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Dual SIM, Nano-SIM (4FF); SIM 1 + eSIM / Dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Yes, with stereo speakers',
        headphone_jack_35mm: false,
        audio_features: 'High-bitrate audio support',
      },
      regulatory: {
        certifications: 'Model SM-F971B (Vietnam, SKU suffix XXV)',
      },
    },
    sources: {
      availability: GSM_FOLD8,
      design: VN_FOLD8,
      'design.materials': GSM_FOLD8,
      'design.resistance': GSM_FOLD8,
      'design.biometrics': GSM_FOLD8,
      'design.colors': VN_FOLD8_BUY,
      display: VN_FOLD8,
      'display.ppi': GSM_FOLD8,
      hardware: VN_FOLD8,
      'hardware.chipset': GSM_FOLD8,
      'hardware.cpu': GSM_FOLD8,
      'hardware.gpu': GSM_FOLD8,
      'hardware.ram_gb': VN_FOLD8_BUY,
      'hardware.storage_expansion': GSM_FOLD8,
      'hardware.os': GSM_FOLD8,
      battery: VN_FOLD8,
      'battery.charging': GSM_FOLD8,
      'battery.fast_charging_w': GSM_FOLD8,
      'battery.reverse_charging': GSM_FOLD8,
      camera: GSM_FOLD8,
      connectivity: VN_FOLD8,
      'connectivity.sensors': GSM_FOLD8,
      'connectivity.other': GSM_FOLD8,
      cellular: VN_FOLD8,
      'cellular.data_speed': GSM_FOLD8,
      multimedia: GSM_FOLD8,
      regulatory: VN_FOLD8_BUY,
    },
    aliases: [
      'Samsung Galaxy Z Fold8 5G 12GB/256GB',
      'Điện thoại Samsung Galaxy Z Fold8 256GB',
      'Samsung Galaxy Z Fold8 - 12GB/256GB',
    ],
  },
];
