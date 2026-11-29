import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

const OPPO_X10_PM_SPEC =
  'https://www.oppo.com/vn/smartphones/series-find-x/find-x10-pro-max/specs/';
const OPPO_X10_SPEC = 'https://www.oppo.com/vn/smartphones/series-find-x/find-x10/specs/';
const OPPO_X10_DETAIL = 'https://www.oppo.com/vn/articles/find-x10-series/find-x10-detail/';
const OPPO_X10_EVENT = 'https://www.oppo.com/vn/events/find-x10-series-launch/';
const OPPO_X9S_SPEC = 'https://www.oppo.com/vn/smartphones/series-find-x/find-x9s/specs/';
const OPPO_X9S_PAGE = 'https://www.oppo.com/vn/smartphones/series-find-x/find-x9s/';
const FPT_X9S_LAUNCH =
  'https://fptshop.com.vn/tin-tuc/tin-moi/oppo-find-x9-ultra-va-find-x9s-chinh-thuc-ra-mat-206809';

/**
 * Wave 1 sourced seeds (DOS/Rate#1993) for three OPPO phones, Vietnam market.
 * Spec-only like every seed: no listing, price, merchant or review, and no `images` (Rate
 * holds no licensed picture). Every spec group is cited in `sources`.
 *
 * oppo:find-x10-pro-max:512gb (CPH2913), oppo:find-x10:256gb (CPH2911) and
 * oppo:find-x9s:256gb (CPH2873): values are from the OPPO Vietnam spec pages, which list
 *   the Vietnam model numbers. The Find X10 pair is sold in Vietnam as 16GB+512GB and
 *   12GB+256GB (also 12GB+512GB on the X10 page); the X9s page lists 12GB with 256GB or
 *   512GB, so each key has one RAM. IP66/IP68/IP69 and the frame/back materials come from
 *   OPPO Vietnam's product articles, not the spec pages, and only where the pages state them.
 *   OPPO's Vietnamese pages label the two battery figures of the X10 pair "định mức" (8000 mAh)
 *   and "tiêu chuẩn" (7790 / 7770 mAh), while OPPO's own article calls 8000 mAh the typical
 *   value: the seed uses 8000 mAh and keeps both figures in `battery.type`.
 *   Left out because no fetched page states them: loudspeaker layout, flash, SAR, FCC ID,
 *   the frame material of the X10 pair, the back material of the Pro Max and X9s, and the
 *   Vietnamese price. Researched on 2026-11-29.
 */
export const SOURCED_SEEDS_WAVE1_OPPO: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'OPPO',
    model: 'Find X10 Pro Max',
    variant_name: '512GB',
    model_key: 'oppo:find-x10-pro-max:512gb',
    name: 'OPPO Find X10 Pro Max 512GB',
    slug: 'oppo-find-x10-pro-max-512gb',
    description:
      'OPPO Find X10 Pro Max (CPH2913): màn hình AMOLED 6.78 inch 2772 x 1272, chip MediaTek Dimensity 9600 Pro, 16GB RAM, ba camera sau 200MP, pin 8000 mAh, sạc 80W SUPERVOOC và 50W AIRVOOC.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 6.78,
    battery_mah: 8000,
    has_5g: true,
    colors: ['Xám Titan', 'Trắng'],
    images: [],
    key_specs: {
      screen: '6.78" AMOLED, 2772 x 1272, 1-120Hz, 2000 nit (HBM)',
      chip: 'MediaTek Dimensity 9600 Pro',
      ram: '16GB',
      storage: '512GB',
      camera: '3 camera sau 200MP (góc siêu rộng, chính, tele) + 3.2MP đa phổ; trước 50MP',
      battery: '8000 mAh, sạc 80W SUPERVOOC / 80W UFCS, không dây 50W AIRVOOC',
    },
    specifications: {
      availability: {
        announced: '2026, October 28 (Vietnam launch event)',
        status:
          'Vietnam launch event 2026-10-28; pre-order offered on the OPPO Vietnam launch page',
      },
      design: {
        dimensions: '161.32 x 76.57 x 8.40 mm',
        weight_g: 233,
        resistance: 'IP66, IP68 and IP69',
        biometrics: 'Under-display ultrasonic fingerprint sensor, face recognition',
        build: 'Weight 233 g (Trắng), 235 g (Xám Titan)',
        colors: ['Xám Titan', 'Trắng'],
      },
      display: {
        size_inch: 6.78,
        type: 'AMOLED, adaptive 1-120Hz (up to 144Hz in some game scenarios), 10-bit (1.07 billion colours), 800 nits typical, 2000 nits HBM',
        resolution: '2772 x 1272 pixels (FHD+), 450 PPI',
        refresh_rate_hz: 120,
        ppi: 450,
        protection: 'Crystal Guard glass',
        features:
          '95% BT.2020, touch sampling up to 288Hz (1000Hz instant), 95.5% screen-to-body ratio',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 9600 Pro',
        cpu: '8-core',
        gpu: 'ARM Mali-G2 Ultra @ 1.8 GHz',
        os: 'ColorOS 17.0',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: 'Not supported (LPDDR5X RAM, UFS 4.1 storage)',
      },
      battery: {
        capacity_mah: 8000,
        type: 'Page lists 8000 mAh / 29.76 Wh (định mức) and 7790 mAh / 28.98 Wh (tiêu chuẩn); OPPO Vietnam article: 8000 mAh typical, 7790 mAh rated',
        charging:
          'Wired up to 80W SUPERVOOC and 80W UFCS (compatible with SUPERVOOC 67W and below, third-party UFCS 44W, PPS 55W, PD 13.5W); wireless up to 50W AIRVOOC',
        fast_charging_w: 80,
      },
      camera: {
        rear_setup: 'Triple 200MP (ultra-wide, wide, telephoto) + 3.2MP multispectral',
        main_camera: '200 MP wide, f/1.5, 84° FOV, 7P lens, autofocus, 2-axis OIS',
        second_camera: '200 MP ultra-wide, f/2.2, 124° FOV, 7P lens, autofocus',
        third_camera: '200 MP telephoto, f/2.1, 34° FOV, 3P+3P lens, autofocus, 2-axis OIS',
        fourth_camera: '3.2 MP multispectral, f/2.4, 95° FOV, 3P lens',
        video_recording:
          'Rear: 8K at 30fps, 4K up to 120fps (4K Dolby Vision up to 120fps), 1080p slow-motion up to 240fps, optical zoom up to 3x, digital up to 18x',
        front_camera:
          '50 MP, f/2.0, 100° FOV, 5P lens, autofocus; 4K at 60/30fps, 1080p at 60/30fps',
      },
      connectivity: {
        bluetooth: '6.2',
        wlan: 'Wi-Fi 7 (802.11be), Wi-Fi 6, Wi-Fi 5, 802.11a/b/g/n; 5GHz 160MHz, 6GHz 320MHz, 2x2 MIMO, Wi-Fi Display, hotspot',
        usb: 'USB Type-C, USB 3.2 Gen 1, OTG',
        nfc: true,
        location:
          'GPS (L1+L5), GLONASS (G1), BDS (B1I+B1C+B2a+B2b), Galileo (E1+E5a+E5b), QZSS (L1+L5), NavIC (L5)',
        sensors:
          'Proximity, ambient light, colour temperature, electronic compass, accelerometer, gyroscope, ultrasonic fingerprint, Hall, laser autofocus, spectral',
        other: 'Infrared remote control; Bluetooth BLE Audio',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'n1/n2/n3/n5/n7/n8/n12/n18/n20/n25/n26/n28/n38/n40/n41/n48/n66/n71/n75/n77/n78/n79',
        bands_4g: 'FDD 1/2/3/4/5/7/8/12/13/17/18/19/20/25/26/28/32/66/71; TDD 38/39/40/41/42/48',
        bands_3g: 'WCDMA 1/2/4/5/6/8/19',
        bands_2g: 'GSM 850/900/1800/1900MHz',
        technology: 'GSM / WCDMA / LTE / 5G NR',
        sim_type: 'NanoSIM + Nano-USIM, plus eSIM',
      },
      multimedia: {
        headphone_jack_35mm: false,
        audio_features:
          'Bluetooth codecs SBC, AAC, LDAC, aptX, aptX HD, LHDC 5.0; USB-C supports digital headphones only',
      },
      regulatory: {
        certifications: 'Model number CPH2913 (OPPO Vietnam spec page)',
      },
    },
    sources: {
      'availability.announced': OPPO_X10_EVENT,
      'availability.status': OPPO_X10_EVENT,
      design: OPPO_X10_PM_SPEC,
      'design.resistance': OPPO_X10_DETAIL,
      display: OPPO_X10_PM_SPEC,
      hardware: OPPO_X10_PM_SPEC,
      battery: OPPO_X10_PM_SPEC,
      'battery.type': OPPO_X10_DETAIL,
      camera: OPPO_X10_PM_SPEC,
      connectivity: OPPO_X10_PM_SPEC,
      cellular: OPPO_X10_PM_SPEC,
      multimedia: OPPO_X10_PM_SPEC,
      regulatory: OPPO_X10_PM_SPEC,
    },
    aliases: [
      'OPPO Find X10 Pro Max 5G 16GB/512GB',
      'Điện thoại OPPO Find X10 Pro Max 512GB',
      'OPPO Find X10 Pro Max (16GB/512GB)',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'OPPO',
    model: 'Find X10',
    variant_name: '256GB',
    model_key: 'oppo:find-x10:256gb',
    name: 'OPPO Find X10 5G 256GB',
    slug: 'oppo-find-x10-256gb',
    description:
      'OPPO Find X10 (CPH2911): màn hình AMOLED 6.59 inch 2768 x 1272, chip MediaTek Dimensity 9600M, 12GB RAM, camera chính 200MP và tele 200MP, pin 8000 mAh, sạc 80W SUPERVOOC và 50W AIRVOOC.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.59,
    battery_mah: 8000,
    has_5g: true,
    colors: ['Cam Nhạt', 'Xám Titan', 'Xanh Nhạt'],
    images: [],
    key_specs: {
      screen: '6.59" AMOLED, 2768 x 1272, 1-120Hz, 2000 nit (HBM)',
      chip: 'MediaTek Dimensity 9600M',
      ram: '12GB',
      storage: '256GB',
      camera: 'Sau 200MP chính + 200MP tele + 50MP góc siêu rộng + 3.2MP đa phổ; trước 50MP',
      battery: '8000 mAh, sạc 80W SUPERVOOC / 80W UFCS, không dây 50W AIRVOOC',
    },
    specifications: {
      availability: {
        announced: '2026, October 28 (Vietnam launch event)',
        status:
          'Vietnam launch event 2026-10-28; pre-order offered on the OPPO Vietnam launch page',
      },
      design: {
        dimensions: '156.51 x 74.29 x 8.35 mm',
        weight_g: 216,
        materials: 'Mặt lưng kính tạo hình nguội (cold-formed glass back)',
        resistance: 'IP66, IP68 and IP69',
        biometrics: 'Under-display ultrasonic fingerprint sensor, face recognition',
        colors: ['Cam Nhạt', 'Xám Titan', 'Xanh Nhạt'],
      },
      display: {
        size_inch: 6.59,
        type: 'Flexible AMOLED, adaptive 1-120Hz (up to 144Hz in some game scenarios), 10-bit (1.07 billion colours), 800 nits typical, 2000 nits HBM',
        resolution: '2768 x 1272 pixels (FHD+), 462 PPI',
        refresh_rate_hz: 120,
        ppi: 462,
        protection: 'Crystal Guard',
        features:
          '95% BT.2020, touch sampling up to 288Hz (1000Hz instant), 96.0% screen-to-body ratio',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 9600M',
        cpu: '8-core',
        gpu: 'ARM Mali Drage MC12 (as written on the page)',
        os: 'ColorOS 17.0',
        ram_gb: 12,
        storage_gb: 256,
        storage_expansion: 'Not supported (LPDDR5X RAM, UFS 4.1 storage)',
      },
      battery: {
        capacity_mah: 8000,
        type: 'Page lists 8000 mAh / 30 Wh (định mức) and 7770 mAh / 29.14 Wh (tiêu chuẩn); OPPO Vietnam article: 8000 mAh typical, 7770 mAh rated',
        charging:
          'Wired up to 80W SUPERVOOC and 80W UFCS (compatible with SUPERVOOC 67W and below, third-party UFCS 44W, PPS 55W, PD 13.5W); wireless up to 50W AIRVOOC',
        fast_charging_w: 80,
      },
      camera: {
        rear_setup: 'Quad (200MP wide, 200MP telephoto, 50MP ultra-wide, 3.2MP multispectral)',
        main_camera: '200 MP wide, f/1.6, 85° FOV, 7P lens, autofocus, 2-axis OIS',
        second_camera: '200 MP telephoto, f/2.6, 36° FOV, 5P lens, autofocus, 2-axis OIS',
        third_camera: '50 MP ultra-wide, f/2.0, 120° FOV, 6P lens, autofocus',
        fourth_camera: '3.2 MP multispectral, f/2.4, 95° FOV, 3P lens',
        video_recording:
          'Rear: 8K at 30fps, 4K up to 120fps, 1080p up to 120fps, 720p at 30fps, slow-motion up to 480fps at 720p, Dolby Vision at 4K and 1080p, optical zoom up to 2.8x, digital up to 18x',
        front_camera:
          '50 MP, f/2.0, 100° FOV, 5P lens, autofocus; 4K at 60/30fps, 1080p at 60/30fps',
      },
      connectivity: {
        bluetooth: '6.2',
        wlan: 'Wi-Fi 7 (802.11be), Wi-Fi 6, Wi-Fi 5, 802.11a/b/g/n; 5GHz 160MHz, 6GHz 320MHz, 2x2 MIMO',
        usb: 'USB Type-C, USB 3.2 Gen 1, OTG',
        nfc: true,
        location:
          'GPS (L1+L5), GLONASS (G1), BeiDou (B1I/B1C/B2a/B2b), Galileo (E1/E5a/E5b), QZSS (L1+L5), NavIC (L5)',
        sensors:
          'Proximity, ambient light, front CCT, electronic compass, accelerometer, gyroscope, ultrasonic under-display fingerprint, Hall, laser autofocus, multispectral',
        other: 'Infrared remote control; Bluetooth BLE Audio',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'n1/n2/n3/n5/n7/n8/n12/n18/n20/n25/n26/n28/n38/n40/n41/n48/n66/n75/n77/n78/n79',
        bands_4g: 'FDD 1/2/3/4/5/7/8/12/13/17/18/19/20/25/26/28/32/66; TDD 38/39/40/41/42/48',
        bands_3g: 'WCDMA 1/2/4/5/6/8/19',
        bands_2g: 'GSM 850/900/1800/1900MHz',
        technology: 'GSM / WCDMA / LTE / 5G NR',
        sim_type: 'Dual SIM: Nano-SIM and Nano-USIM, plus eSIM',
      },
      multimedia: {
        audio_features:
          'Bluetooth codecs SBC, AAC, LDAC, aptX, aptX HD, LHDC 5.0; USB-C supports digital headphones only',
      },
      regulatory: {
        certifications: 'Model number CPH2911 (OPPO Vietnam spec page)',
      },
    },
    sources: {
      'availability.announced': OPPO_X10_EVENT,
      'availability.status': OPPO_X10_EVENT,
      design: OPPO_X10_SPEC,
      'design.materials': OPPO_X10_DETAIL,
      'design.resistance': OPPO_X10_DETAIL,
      display: OPPO_X10_SPEC,
      hardware: OPPO_X10_SPEC,
      battery: OPPO_X10_SPEC,
      'battery.type': OPPO_X10_DETAIL,
      camera: OPPO_X10_SPEC,
      connectivity: OPPO_X10_SPEC,
      cellular: OPPO_X10_SPEC,
      multimedia: OPPO_X10_SPEC,
      regulatory: OPPO_X10_SPEC,
    },
    aliases: [
      'OPPO Find X10 5G 12GB/256GB',
      'Điện thoại OPPO Find X10 256GB',
      'OPPO Find X10 (12GB/256GB)',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'OPPO',
    model: 'Find X9s',
    variant_name: '256GB',
    model_key: 'oppo:find-x9s:256gb',
    name: 'OPPO Find X9s 256GB',
    slug: 'oppo-find-x9s-256gb',
    description:
      'OPPO Find X9s (CPH2873): màn hình AMOLED 6.59 inch 2760 x 1256, chip MediaTek Dimensity 9500s, 12GB RAM, ba camera sau 50MP, pin 7025 mAh (điển hình), sạc 80W SUPERVOOC, kháng nước bụi IP66/IP68/IP69.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.59,
    battery_mah: 7025,
    has_5g: true,
    colors: ['Xám', 'Tím Nhạt', 'Cam Nhạt'],
    images: [],
    key_specs: {
      screen: '6.59" AMOLED, 2760 x 1256, 120Hz, 1800 nit (HBM)',
      chip: 'MediaTek Dimensity 9500s',
      ram: '12GB',
      storage: '256GB',
      camera: '3 camera sau 50MP (siêu rộng, chính, tele); trước 32MP',
      battery: '7025 mAh (điển hình), sạc 80W SUPERVOOC',
    },
    specifications: {
      availability: {
        announced: '2026, May 5 (Vietnam launch event)',
        status: 'Vietnam launch event 2026-05-05 (Hội An); pre-order perks offered',
      },
      design: {
        dimensions: '156.98 x 73.93 x 7.99 mm',
        weight_g: 202,
        materials: 'Khung nhôm cấp hàng không vũ trụ (aerospace-grade aluminium frame)',
        resistance: 'IP66, IP68 and IP69',
        biometrics: 'Under-display ultrasonic fingerprint sensor, face recognition',
        colors: ['Xám', 'Tím Nhạt', 'Cam Nhạt'],
      },
      display: {
        size_inch: 6.59,
        type: 'AMOLED, up to 120Hz, 10-bit (1.07 billion colours), 800 nits typical, 1800 nits typical (HBM)',
        resolution: '2760 x 1256 pixels (FHD+), 460 PPI',
        refresh_rate_hz: 120,
        ppi: 460,
        protection: 'Corning Gorilla Glass 7i',
        features: '100% DCI-P3, touch sampling up to 240Hz, 95.4% screen-to-body ratio',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 9500s',
        cpu: '8-core',
        gpu: 'Immortalis-G925 MC12 @ 1612 MHz',
        os: 'ColorOS 16.0',
        ram_gb: 12,
        storage_gb: 256,
        storage_expansion: 'Not supported (LPDDR5X RAM, UFS 4.1 storage)',
      },
      battery: {
        capacity_mah: 7025,
        type: '7025 mAh / 26.35 Wh typical; 6840 mAh / 25.65 Wh rated',
        charging:
          'Wired up to 80W SUPERVOOC (compatible with SUPERVOOC 67W and below, PPS 55W, PD 13.5W)',
        fast_charging_w: 80,
      },
      camera: {
        rear_setup: 'Triple 50MP (ultra-wide, wide, telephoto)',
        main_camera: '50 MP wide, f/1.8, 84° FOV, 6P lens, autofocus, 2-axis OIS',
        second_camera: '50 MP ultra-wide, f/2.0, 120° FOV, 6P lens, autofocus',
        third_camera: '50 MP telephoto, f/2.6, 33° FOV, 1G3P lens, autofocus, 2-axis OIS',
        video_recording:
          'Rear: 4K at 60/30fps, 1080p at 60/30fps, 720p at 30fps, slow-motion 1080p at 240fps and 720p at 480/240fps, EIS and OIS, 3x optical zoom, 18x digital',
        front_camera: '32 MP, f/2.4, 90° FOV, 5P lens; 4K at 60/30fps, 1080p at 60/30fps',
      },
      connectivity: {
        bluetooth: '6.1',
        wlan: 'Wi-Fi 7 (802.11be), Wi-Fi 6, Wi-Fi 5, 802.11a/b/g/n; 5GHz 160MHz, 6GHz 320MHz, 2x2 MIMO',
        usb: 'USB Type-C, OTG',
        nfc: true,
        location:
          'GPS (L1+L5), GLONASS (G1), BeiDou (B1I+B1C+B2a+B2b), Galileo (E1+E5a+E5b), QZSS (L1+L5), NavIC (N5)',
        sensors:
          'Proximity, ambient light, colour temperature, e-compass, accelerometer, gyroscope, under-display ultrasonic fingerprint, laser autofocus, spectral',
        other: 'Infrared remote control',
      },
      cellular: {
        has_5g: true,
        bands_5g:
          'n1, n2, n3, n5, n7, n8, n12, n20, n26, n28, n38, n40, n41, n48, n66, n75, n77, n78',
        bands_4g:
          'FDD 1, 2, 3, 4, 5, 7, 8, 12, 17, 18, 19, 20, 26, 28, 32, 66; TDD 38, 39, 40, 41, 42, 48',
        bands_3g: 'WCDMA 1, 2, 4, 5, 6, 8, 19',
        bands_2g: 'GSM 850, 900, 1800, 1900 MHz',
        technology: 'GSM / WCDMA / LTE / 5G NR',
        sim_type: 'Dual nano-SIM, or 1 nano-SIM + 1 eSIM',
      },
      multimedia: {
        audio_features:
          'Bluetooth codecs SBC, AAC, LDAC, aptX, aptX HD, LHDC 5.0; USB-C supports digital headphones only',
      },
      regulatory: {
        certifications: 'Model number CPH2873 (OPPO Vietnam spec page)',
      },
    },
    sources: {
      'availability.announced': FPT_X9S_LAUNCH,
      'availability.status': FPT_X9S_LAUNCH,
      design: OPPO_X9S_SPEC,
      'design.materials': OPPO_X9S_PAGE,
      'design.resistance': OPPO_X9S_PAGE,
      display: OPPO_X9S_SPEC,
      hardware: OPPO_X9S_SPEC,
      battery: OPPO_X9S_SPEC,
      camera: OPPO_X9S_SPEC,
      connectivity: OPPO_X9S_SPEC,
      cellular: OPPO_X9S_SPEC,
      multimedia: OPPO_X9S_SPEC,
      regulatory: OPPO_X9S_SPEC,
    },
    aliases: [
      'OPPO Find X9s 5G 12GB/256GB',
      'Điện thoại OPPO Find X9s 256GB',
      'OPPO Find X9s (12GB/256GB)',
    ],
  },
];
