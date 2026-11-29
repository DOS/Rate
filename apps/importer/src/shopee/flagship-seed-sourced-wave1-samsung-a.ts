import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

const VN_A57 =
  'https://www.samsung.com/vn/smartphones/galaxy-a/galaxy-a57-5g-awesome-navy-128gb-sm-a576bdbqxxv/';
const GSM_A57 = 'https://www.gsmarena.com/samsung_galaxy_a57_5g-14379.php';

const VN_A37 =
  'https://www.samsung.com/vn/smartphones/galaxy-a/galaxy-a37-5g-awesome-lavender-128gb-sm-a376blvqxxv/';
const GSM_A37 = 'https://www.gsmarena.com/samsung_galaxy_a37_5g-14378.php';

const VN_A27 =
  'https://www.samsung.com/vn/smartphones/galaxy-a/galaxy-a27-5g-light-pink-128gb-sm-a276blidxxv/';
const GSM_A27 = 'https://www.gsmarena.com/samsung_galaxy_a27_5g-14606.php';

const VN_A08 =
  'https://www.samsung.com/vn/smartphones/galaxy-a/galaxy-a08-dark-blue-64gb-sm-a085fdbdxxv/';
const VN_A08_SUPPORT = 'https://www.samsung.com/vn/support/model/SM-A085FDBDXXV/';
const GSM_A08 = 'https://www.gsmarena.com/samsung_galaxy_a08-14938.php';

/**
 * Wave 1 sourced seeds for the Samsung Galaxy A series sold in Vietnam (DOS/Rate#1993), one per
 * census key: A57 5G 128GB, A37 5G 128GB, A27 5G 128GB and A08 64GB. Spec-only, like
 * every seed: no price, listing, rating or picture. Values come from the product pages on
 * samsung.com/vn first (specification table, Vietnamese colour names, bands, SIM, Bluetooth,
 * battery, dimensions) and GSMArena for what Samsung Vietnam does not state (chipset name,
 * announce/release date, build materials, loudspeaker, charging wattage, the model-number list).
 *
 * RAM: the census key covers storage only. Samsung Vietnam sells the A57 128GB with 8GB only, so
 * it is seeded with `ram_gb: 8`. It sells the A37 128GB with 6GB and 8GB (SKUs ...BLVQXXV and
 * ...BLVSXXV) and the A27 128GB with 6GB and 8GB (...BLIDXXV and ...BLIGXXV), so those two have
 * `ram_gb: null` and no `hardware.ram_gb` or `key_specs.ram`. The A08 64GB is sold with 4GB only.
 *
 * The A08 is a 4G phone (samsung.com/vn lists "2G GSM, 3G WCDMA, 4G LTE FDD, 4G LTE TDD" only),
 * so `has_5g` is false and it carries no 5G text. The A57 and A37 values are the Vietnamese
 * SM-A576B and SM-A376B SKUs. Not seeded: the A18 (the Vietnamese SM-A185G chipset is not stated
 * by any page, and a 5G A18 would share its census key) and the A17 and A07 (4G and 5G phones
 * share one key).
 *
 * Deliberately left out because no fetched page states them: display brightness for the A08, Wi-Fi details beyond the Samsung Vietnam row, SAR (GSMArena gives EU and non-EU figures
 * without saying which one Vietnam uses), any price, and any RAM for the multi-RAM keys. Where
 * samsung.com/vn and GSMArena disagree the Samsung Vietnam value is used (A37 Bluetooth 5.3 vs
 * 5.4, A37 and A27 One UI 8.5 vs One UI 9, A27 slow motion 240fps @HD vs 480fps). Researched on
 * 2026-11-29.
 */
export const SOURCED_SEEDS_WAVE1_SAMSUNG_A: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy A57',
    variant_name: '128GB',
    model_key: 'samsung:galaxy-a57:128gb',
    name: 'Samsung Galaxy A57 128GB',
    slug: 'samsung-galaxy-a57-128gb',
    description:
      'Samsung Galaxy A57 5G 8GB/128GB: màn hình Super AMOLED Plus 6.7 inch 120Hz, chip Exynos 1680, camera chính 50MP có OIS, pin 5000 mAh sạc nhanh 45W, kháng nước bụi IP68.',
    ram_gb: 8,
    storage_gb: 128,
    screen_size_inch: 6.7,
    battery_mah: 5000,
    has_5g: true,
    colors: ['Xanh Đêm', 'Xám Khói', 'Xanh Băng', 'Tím Ngọc'],
    images: [],
    key_specs: {
      screen: '6.7" Super AMOLED Plus FHD+, 120Hz',
      chip: 'Exynos 1680',
      ram: '8GB',
      storage: '128GB',
      camera: '50MP OIS + 12MP siêu rộng + 5MP macro; trước 12MP',
      battery: '5000 mAh, sạc nhanh 45W',
    },
    specifications: {
      availability: {
        announced: '2026, March 25',
        status: 'Available. Released 2026, April 9',
      },
      design: {
        dimensions: '161.5 x 76.8 x 6.9 mm',
        weight_g: 179,
        materials:
          'Glass front (Gorilla Glass Victus+), aluminum frame, glass back (Gorilla Glass Victus+)',
        resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
        biometrics: 'Fingerprint (under display, optical)',
        colors: ['Xanh Đêm', 'Xám Khói', 'Xanh Băng', 'Tím Ngọc'],
      },
      display: {
        size_inch: 6.7,
        type: 'Super AMOLED Plus, 16M colors, HDR10+, 1200 nits (HBM), 1900 nits (peak)',
        resolution: '1080 x 2340 pixels (FHD+), 19.5:9 ratio',
        refresh_rate_hz: 120,
        ppi: 385,
        protection: 'Corning Gorilla Glass Victus+',
      },
      hardware: {
        chipset: 'Exynos 1680 (4 nm)',
        cpu: 'Octa-core (1x2.9 GHz Cortex-720 & 4x2.6 GHz Cortex-720 & 3x1.95 GHz Cortex-520)',
        gpu: 'Xclipse 550',
        ram_gb: 8,
        storage_gb: 128,
        storage_expansion: 'No',
        os: 'Android, One UI 8.5; up to 6 OS upgrades; security updates until 31.03.2032',
      },
      battery: {
        capacity_mah: 5000,
        type: '5000 mAh (typical, non-removable); rated (minimum) 4,905 mAh',
        charging:
          'Super Fast Charging 2.0, 45W wired; 60% in about 30 minutes; video playback up to 29 h',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Triple camera',
        main_camera: '50 MP, f/1.8, wide, 1/1.56", 1.0µm, PDAF, OIS',
        second_camera: '12 MP, f/2.2, 13mm, ultrawide, 1/3.06", 1.12µm',
        third_camera: '5 MP, f/2.4, macro',
        flash: 'LED flash',
        video_recording: 'UHD 4K (3840 x 2160) @30fps; slow motion 240fps @HD',
        front_camera:
          '12 MP, f/2.2, wide, no autofocus, no OIS; Super HDR; video 4K@30fps, 1080p@30fps, 10-bit HDR',
      },
      connectivity: {
        bluetooth: '6.0',
        wlan: '802.11a/b/g/n/ac/ax 2.4GHz+5GHz+6GHz, HE80, MIMO, 1024-QAM, Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0',
        sensors: 'Accelerometer, fingerprint, gyro, geomagnetic, ambient light, proximity',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
        other: 'Samsung Knox Vault (EAL5+); SmartThings supported; Samsung DeX not supported',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'FDD: N1, N3, N5, N7, N8, N26, N28, N66; TDD: N38, N40, N41, N77, N78 (Sub6)',
        bands_4g:
          'FDD: B1, B2, B3, B4, B5, B7, B8, B12, B17, B20, B25, B26, B28, B66; TDD: B38, B40, B41',
        bands_3g: 'WCDMA: B1, B2, B4, B5, B8',
        bands_2g: 'GSM 850, 900, 1800, 1900',
        technology: 'GSM / WCDMA / LTE FDD / LTE TDD / 5G Sub6 FDD / 5G Sub6 TDD',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Nano-SIM (4FF) and embedded SIM; SIM 1 + SIM 2, SIM 1 + eSIM or dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Yes, with stereo speakers',
        headphone_jack_35mm: false,
        audio_features:
          'Stereo sound; playback MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI',
      },
      regulatory: {
        certifications:
          'Model numbers SM-A576B, SM-A576B/DS (Samsung Vietnam SKU SM-A576BDBQXXV, 8GB/128GB)',
      },
    },
    sources: {
      availability: GSM_A57,
      design: VN_A57,
      'design.materials': GSM_A57,
      'design.biometrics': GSM_A57,
      display: VN_A57,
      'display.type': GSM_A57,
      'display.ppi': GSM_A57,
      'display.protection': GSM_A57,
      hardware: VN_A57,
      'hardware.chipset': GSM_A57,
      'hardware.cpu': GSM_A57,
      'hardware.gpu': GSM_A57,
      'hardware.storage_expansion': GSM_A57,
      'hardware.os': VN_A57,
      battery: VN_A57,
      'battery.fast_charging_w': GSM_A57,
      camera: VN_A57,
      'camera.main_camera': GSM_A57,
      'camera.second_camera': GSM_A57,
      'camera.third_camera': GSM_A57,
      'camera.front_camera': GSM_A57,
      connectivity: VN_A57,
      'connectivity.other': VN_A57,
      cellular: VN_A57,
      'cellular.bands_5g': VN_A57,
      'cellular.data_speed': GSM_A57,
      multimedia: VN_A57,
      'multimedia.loudspeaker': GSM_A57,
      'multimedia.headphone_jack_35mm': GSM_A57,
      regulatory: GSM_A57,
    },
    aliases: [
      'Samsung Galaxy A57 5G 8GB/128GB',
      'Điện thoại Samsung Galaxy A57 5G 128GB',
      'Samsung Galaxy A57 5G - 8GB/128GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy A37',
    variant_name: '128GB',
    model_key: 'samsung:galaxy-a37:128gb',
    name: 'Samsung Galaxy A37 128GB',
    slug: 'samsung-galaxy-a37-128gb',
    description:
      'Samsung Galaxy A37 5G 128GB: màn hình Super AMOLED 6.7 inch 120Hz, chip Exynos 1480, camera chính 50MP có OIS, pin 5000 mAh sạc nhanh 45W, kháng nước bụi IP68.',
    ram_gb: null,
    storage_gb: 128,
    screen_size_inch: 6.7,
    battery_mah: 5000,
    has_5g: true,
    colors: ['Tím Ngọc Thạch', 'Trắng Thạch Anh', 'Xanh Lục Bảo', 'Xám Than'],
    images: [],
    key_specs: {
      screen: '6.7" Super AMOLED FHD+, 120Hz',
      chip: 'Exynos 1480',
      storage: '128GB',
      camera: '50MP OIS + 8MP siêu rộng + 5MP macro; trước 12MP',
      battery: '5000 mAh, sạc nhanh 45W',
    },
    specifications: {
      availability: {
        announced: '2026, March 25',
        status: 'Available. Released 2026, April 09',
      },
      design: {
        dimensions: '162.9 x 78.2 x 7.4 mm',
        weight_g: 196,
        materials:
          'Glass front (Gorilla Glass Victus+), plastic frame, glass back (Gorilla Glass Victus+)',
        resistance: 'IP68 (fresh water up to 1.5 m for up to 30 minutes)',
        biometrics: 'Fingerprint (under display, optical)',
        colors: ['Tím Ngọc Thạch', 'Trắng Thạch Anh', 'Xanh Lục Bảo', 'Xám Than'],
      },
      display: {
        size_inch: 6.7,
        type: 'Super AMOLED, 16M colors, 1200 nits (HBM), 1900 nits (peak)',
        resolution: '1080 x 2340 pixels (FHD+), 19.5:9 ratio',
        refresh_rate_hz: 120,
        ppi: 385,
        protection: 'Corning Gorilla Glass Victus+',
      },
      hardware: {
        chipset: 'Exynos 1480 (4 nm)',
        cpu: 'Octa-core (4x2.75 GHz Cortex-A78 & 4x2.0 GHz Cortex-A55)',
        gpu: 'Xclipse 530',
        storage_gb: 128,
        storage_expansion: 'No',
        os: 'Android, One UI 8.5; up to 6 OS upgrades; security updates until 31.03.2032',
      },
      battery: {
        capacity_mah: 5000,
        type: '5000 mAh (typical, non-removable); rated (minimum) 4,905 mAh',
        charging:
          'Super Fast Charging 2.0, 45W wired; 60% in about 30 minutes; video playback up to 29 h',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Triple camera',
        main_camera: '50 MP, f/1.8, wide, 1/1.56", 1.0µm, PDAF, OIS',
        second_camera: '8 MP, f/2.2, 16mm, ultrawide, 1/4.0", 1.12µm',
        third_camera: '5 MP, f/2.4, macro',
        flash: 'LED flash',
        video_recording: 'UHD 4K (3840 x 2160) @30fps; slow motion 240fps @HD',
        front_camera:
          '12 MP, f/2.2, wide, no autofocus, no OIS; video 4K@30fps, 1080p@30fps, 10-bit HDR',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: '802.11a/b/g/n/ac/ax 2.4GHz+5GHz, HE80, MIMO, 1024-QAM, Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0',
        sensors: 'Accelerometer, fingerprint, gyro, geomagnetic, ambient light, virtual proximity',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
        other: 'Samsung Knox Vault (EAL5+); SmartThings supported; Samsung DeX not supported',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'FDD: N1, N3, N5, N7, N8, N26, N28, N66; TDD: N38, N40, N41, N77, N78 (Sub6)',
        bands_4g:
          'FDD: B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B20, B25, B26, B28, B66; TDD: B38, B40, B41',
        bands_3g: 'WCDMA: B1, B2, B4, B5, B8',
        bands_2g: 'GSM 850, 900, 1800, 1900',
        technology: 'GSM / WCDMA / LTE FDD / LTE TDD / 5G Sub6 FDD / 5G Sub6 TDD',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Nano-SIM (4FF) and embedded SIM; SIM 1 + SIM 2, SIM 1 + eSIM or dual eSIM',
      },
      multimedia: {
        loudspeaker: 'Yes, with stereo speakers',
        headphone_jack_35mm: false,
        audio_features:
          'Stereo sound; playback MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI',
      },
      regulatory: {
        certifications:
          'Model numbers SM-A376B, SM-A376B/DS (Samsung Vietnam SKUs SM-A376BLVQXXV 6GB/128GB and SM-A376BLVSXXV 8GB/128GB)',
      },
    },
    sources: {
      availability: GSM_A37,
      design: VN_A37,
      'design.materials': GSM_A37,
      'design.biometrics': GSM_A37,
      display: VN_A37,
      'display.type': GSM_A37,
      'display.ppi': GSM_A37,
      'display.protection': GSM_A37,
      hardware: VN_A37,
      'hardware.chipset': GSM_A37,
      'hardware.cpu': GSM_A37,
      'hardware.gpu': GSM_A37,
      'hardware.storage_expansion': GSM_A37,
      'hardware.os': VN_A37,
      battery: VN_A37,
      'battery.fast_charging_w': GSM_A37,
      camera: VN_A37,
      'camera.main_camera': GSM_A37,
      'camera.second_camera': GSM_A37,
      'camera.third_camera': GSM_A37,
      'camera.front_camera': GSM_A37,
      connectivity: VN_A37,
      'connectivity.other': VN_A37,
      cellular: VN_A37,
      'cellular.bands_5g': VN_A37,
      'cellular.data_speed': GSM_A37,
      multimedia: VN_A37,
      'multimedia.loudspeaker': GSM_A37,
      'multimedia.headphone_jack_35mm': GSM_A37,
      regulatory: GSM_A37,
    },
    aliases: [
      'Samsung Galaxy A37 5G 8GB/128GB',
      'Điện thoại Samsung Galaxy A37 5G 128GB',
      'Samsung Galaxy A37 5G 6GB/128GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy A27',
    variant_name: '128GB',
    model_key: 'samsung:galaxy-a27:128gb',
    name: 'Samsung Galaxy A27 128GB',
    slug: 'samsung-galaxy-a27-128gb',
    description:
      'Samsung Galaxy A27 5G 128GB: màn hình Super AMOLED 6.7 inch 120Hz, chip Snapdragon 6 Gen 3, camera chính 50MP có OIS, pin 5000 mAh, kháng nước bụi IP64.',
    ram_gb: null,
    storage_gb: 128,
    screen_size_inch: 6.7,
    battery_mah: 5000,
    has_5g: true,
    colors: ['Đen huyền', 'Xanh thẳm', 'Hồng phấn'],
    images: [],
    key_specs: {
      screen: '6.7" Super AMOLED FHD+, 120Hz',
      chip: 'Qualcomm Snapdragon 6 Gen 3',
      storage: '128GB',
      camera: '50MP OIS + 5MP siêu rộng + 2MP macro; trước 12MP',
      battery: '5000 mAh, sạc nhanh 25W',
    },
    specifications: {
      availability: {
        announced: '2026, June 10',
        status: 'Available. Released 2026, July 03',
      },
      design: {
        dimensions: '162.4 x 78.2 x 7.8 mm',
        weight_g: 200,
        materials:
          'Glass front (Gorilla Glass Victus+), plastic frame, glass back (Gorilla Glass Victus+)',
        resistance: 'IP64 (10 liters of fresh water per minute from all angles for 5 minutes)',
        biometrics: 'Fingerprint (side-mounted)',
        colors: ['Đen huyền', 'Xanh thẳm', 'Hồng phấn'],
      },
      display: {
        size_inch: 6.7,
        type: 'Super AMOLED, 16M colors',
        resolution: '1080 x 2340 pixels (FHD+), 19.5:9 ratio',
        refresh_rate_hz: 120,
        ppi: 385,
        protection: 'Corning Gorilla Glass Victus+',
      },
      hardware: {
        chipset: 'Qualcomm SM6475-AB Snapdragon 6 Gen 3 (4 nm)',
        cpu: 'Octa-core (4x2.4 GHz Cortex-A78 & 4x1.8 GHz Cortex-A55)',
        gpu: 'Adreno 710',
        storage_gb: 128,
        storage_expansion: 'MicroSD up to 2TB (hybrid slot shared with the second SIM)',
        os: 'Android, One UI 8.5; up to 6 OS upgrades; security updates until 31.07.2032',
      },
      battery: {
        capacity_mah: 5000,
        type: '5000 mAh (typical, non-removable)',
        charging: '25W wired; 45% in 30 minutes (Super Fast Charging); video playback up to 23 h',
        fast_charging_w: 25,
      },
      camera: {
        rear_setup: 'Triple camera',
        main_camera: '50 MP, f/1.8, 27mm, wide, 1/2.76", 0.64µm, PDAF, OIS',
        second_camera: '5 MP, f/2.2, 16mm, ultrawide, 1/5.0", 1.12µm',
        third_camera: '2 MP, f/2.4, macro',
        flash: 'LED flash',
        video_recording: 'UHD 4K (3840 x 2160) @30fps; slow motion 240fps @HD',
        front_camera: '12 MP, f/2.2, 25mm, wide, 1/3.2", 1.12µm, no autofocus, no OIS',
      },
      connectivity: {
        bluetooth: '5.1',
        wlan: '802.11a/b/g/n/ac 2.4GHz+5GHz, VHT80, Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0',
        sensors: 'Accelerometer, fingerprint, gyro, geomagnetic, ambient light, virtual proximity',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: true,
        other: 'SmartThings supported; Samsung DeX not supported; Samsung Knox Vault (EAL5+)',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'FDD: N1, N3, N5, N7, N8, N20, N26, N28, N66; TDD: N38, N40, N41, N77, N78 (Sub6)',
        bands_4g:
          'FDD: B1, B2, B3, B4, B5, B7, B8, B12, B13, B17, B20, B26, B28, B66; TDD: B38, B40, B41',
        bands_3g: 'WCDMA: B1, B2, B4, B5, B8',
        bands_2g: 'GSM 850, 900, 1800, 1900',
        technology: 'GSM / WCDMA / LTE FDD / LTE TDD / 5G Sub6 FDD / 5G Sub6 TDD',
        data_speed: 'HSPA, LTE, 5G',
        sim_type: 'Nano-SIM (4FF); SIM 1 + hybrid slot (second SIM or microSD)',
      },
      multimedia: {
        loudspeaker: 'Yes',
        headphone_jack_35mm: false,
        audio_features: 'Playback MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI',
      },
      regulatory: {
        certifications:
          'Model numbers SM-A276B, SM-A276B/DS (Samsung Vietnam SKUs SM-A276BLIDXXV 6GB/128GB and SM-A276BLIGXXV 8GB/128GB)',
      },
    },
    sources: {
      availability: GSM_A27,
      design: VN_A27,
      'design.materials': GSM_A27,
      'design.biometrics': GSM_A27,
      display: VN_A27,
      'display.ppi': GSM_A27,
      'display.protection': GSM_A27,
      hardware: VN_A27,
      'hardware.chipset': GSM_A27,
      'hardware.cpu': GSM_A27,
      'hardware.gpu': GSM_A27,
      'hardware.os': VN_A27,
      battery: VN_A27,
      'battery.fast_charging_w': GSM_A27,
      'battery.charging': GSM_A27,
      camera: VN_A27,
      'camera.main_camera': GSM_A27,
      'camera.second_camera': GSM_A27,
      'camera.third_camera': GSM_A27,
      'camera.front_camera': GSM_A27,
      connectivity: VN_A27,
      'connectivity.other': VN_A27,
      cellular: VN_A27,
      'cellular.bands_5g': VN_A27,
      'cellular.data_speed': GSM_A27,
      multimedia: VN_A27,
      'multimedia.loudspeaker': GSM_A27,
      'multimedia.headphone_jack_35mm': GSM_A27,
      regulatory: GSM_A27,
    },
    aliases: [
      'Samsung Galaxy A27 5G 8GB/128GB',
      'Điện thoại Samsung Galaxy A27 5G 128GB',
      'Samsung Galaxy A27 5G 6GB/128GB',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy A08',
    variant_name: '64GB',
    model_key: 'samsung:galaxy-a08:64gb',
    name: 'Samsung Galaxy A08 64GB',
    slug: 'samsung-galaxy-a08-64gb',
    description:
      'Samsung Galaxy A08 4GB/64GB (4G): màn hình PLS LCD 6.7 inch HD+, chip MediaTek Helio G99, camera chính 50MP, pin 6000 mAh, kháng nước bụi IP64, có jack tai nghe 3.5mm.',
    ram_gb: 4,
    storage_gb: 64,
    screen_size_inch: 6.7,
    battery_mah: 6000,
    has_5g: false,
    colors: ['Xanh Đại Dương', 'Bạc Ánh Kim', 'Xanh Lục Bảo'],
    images: [],
    key_specs: {
      screen: '6.7" PLS LCD HD+, 90Hz',
      chip: 'MediaTek Helio G99',
      ram: '4GB',
      storage: '64GB',
      camera: '50MP + 2MP; trước 8MP',
      battery: '6000 mAh, sạc nhanh 25W',
    },
    specifications: {
      availability: {
        announced: '2026, September 15',
        status: 'Available. Released 2026, September 15',
      },
      design: {
        dimensions: '167.4 x 77.4 x 8.0 mm',
        weight_g: 197,
        materials: 'Glass front, plastic back, plastic frame',
        resistance: 'IP64 (10 liters of fresh water per minute from all angles for 5 minutes)',
        biometrics: 'Fingerprint (side-mounted)',
        colors: ['Xanh Đại Dương', 'Bạc Ánh Kim', 'Xanh Lục Bảo'],
      },
      display: {
        size_inch: 6.7,
        type: 'PLS LCD, 16M colors',
        resolution: '720 x 1600 pixels (HD+), 20:9 ratio',
        refresh_rate_hz: 90,
        ppi: 262,
      },
      hardware: {
        chipset: 'MediaTek Helio G99 (6 nm)',
        cpu: 'Octa-core (2x2.2 GHz Cortex-A76 & 6x2.0 GHz Cortex-A55)',
        gpu: 'Mali-G57 MC2',
        ram_gb: 4,
        storage_gb: 64,
        storage_expansion: 'MicroSD up to 2TB (dedicated slot)',
        os: 'Android, One UI 9; up to 6 OS upgrades; security updates until 30.09.2032',
      },
      battery: {
        capacity_mah: 6000,
        type: '6000 mAh (typical, non-removable); rated (minimum) 5,830 mAh',
        charging: '25W wired',
        fast_charging_w: 25,
      },
      camera: {
        rear_setup: 'Dual camera',
        main_camera: '50 MP, f/1.8, wide, 1/2.76", 0.64µm, PDAF',
        second_camera: '2 MP, f/2.4, auxiliary lens',
        flash: 'LED flash',
        video_recording: 'FHD (1920 x 1080) @30fps; slow motion 120fps @HD',
        front_camera: '8 MP, f/2.0, wide, no autofocus, no OIS',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: '802.11a/b/g/n/ac 2.4GHz+5GHz, VHT80, Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0',
        sensors: 'Accelerometer, fingerprint, ambient light, proximity',
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        nfc: false,
        other: 'FM radio; SmartThings supported; Samsung DeX not supported',
      },
      cellular: {
        has_5g: false,
        bands_4g: 'FDD: B1, B3, B5, B7, B8, B20, B28; TDD: B38, B40, B41',
        bands_3g: 'WCDMA: B1, B5, B8',
        bands_2g: 'GSM 850, 900, 1800',
        technology: 'GSM / WCDMA / LTE FDD / LTE TDD',
        data_speed: 'HSPA, LTE',
        sim_type: 'Nano-SIM (4FF); SIM 1 + SIM 2 + microSD',
      },
      multimedia: {
        loudspeaker: 'Yes',
        headphone_jack_35mm: true,
        audio_features:
          '3.5mm stereo jack; playback MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB, FLAC, MID, MIDI',
      },
      regulatory: {
        certifications:
          'Model numbers SM-A085F, SM-A085F/DS (Samsung Vietnam SKU SM-A085FDBDXXV, 4GB/64GB)',
      },
    },
    sources: {
      availability: GSM_A08,
      design: VN_A08,
      'design.materials': GSM_A08,
      'design.biometrics': GSM_A08,
      display: VN_A08,
      'display.refresh_rate_hz': GSM_A08,
      'display.ppi': GSM_A08,
      hardware: VN_A08,
      'hardware.chipset': GSM_A08,
      'hardware.cpu': GSM_A08,
      'hardware.gpu': GSM_A08,
      'hardware.os': VN_A08,
      battery: VN_A08,
      'battery.charging': GSM_A08,
      'battery.fast_charging_w': GSM_A08,
      camera: VN_A08,
      'camera.main_camera': GSM_A08,
      'camera.second_camera': GSM_A08,
      connectivity: VN_A08,
      'connectivity.nfc': GSM_A08,
      'connectivity.other': GSM_A08,
      cellular: VN_A08,
      'cellular.data_speed': GSM_A08,
      multimedia: VN_A08,
      'multimedia.loudspeaker': GSM_A08,
      regulatory: VN_A08_SUPPORT,
    },
    aliases: [
      'Samsung Galaxy A08 4GB/64GB',
      'Điện thoại Samsung Galaxy A08 64GB',
      'Samsung Galaxy A08 64GB',
    ],
  },
];
