import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

const MI_VN_14_ULTRA_SPECS = 'https://www.mi.com/vn/product/xiaomi-14-ultra/specs/';
const MI_VN_14_ULTRA = 'https://www.mi.com/vn/product/xiaomi-14-ultra/';
const MI_GLOBAL_14_ULTRA_FAQ = 'https://www.mi.com/global/support/faq/details/KA-108264/';

const MI_VN_18_PRO_MAX_SPECS = 'https://www.mi.com/vn/product/xiaomi-18-pro-max/specs/';
const MI_VN_18_PRO_MAX = 'https://www.mi.com/vn/product/xiaomi-18-pro-max/';
const MI_GLOBAL_18_PRO_LAUNCH = 'https://www.mi.com/global/launch/xiaomi-launch-november-2026/';

/**
 * Sourced seeds for two Xiaomi flagships (DOS/Rate#2608, wave 6), replacing the hand-written
 * seeds of the same keys. Researched on 2026-12-04 from Xiaomi's own pages, read in the
 * browser pane because WebFetch gets HTTP 403 from mi.com. Spec-only: no listing, price,
 * merchant or review; `images` is the hand seed's single image, unchanged.
 *
 * Xiaomi 14 Ultra 512GB: the mi.com/vn specification page lists 16GB+512GB (LPDDR5X, UFS 4.0).
 * Colours are the page's two (Trắng, Đen), not the hand seed's "Da Thuần Chay" names. The
 * overview page gives the IP68 test conditions and the materials; the Xiaomi Global FAQ gives
 * the launch dates, no storage expansion, the flash, VoLTE, the Type-C headphone jack (so no
 * 3.5 mm jack) and the satellite systems.
 *
 * Xiaomi 18 Pro Max 512GB: mi.com/vn has a page for it, and lists only 12GB RAM, with 256GB
 * and 512GB storage (the hand seed's 16GB was wrong). The page contradicts the hand seed on
 * the display (6.9" Privacy Display 2624 x 1208, rear display 2.9"), the chip name, battery
 * (7050 mAh), Wi-Fi 6, 5G bands, and more; the sourced values replace them.
 *
 * Left out because no fetched page states them (and retracted from the old hand seed): prices
 * and the old announcement dates, SAR and FCC ID, the 14 Ultra's VoWiFi, satellite messaging
 * and a Wi-Fi tri-band claim; the 18 Pro Max's flash, 3.5 mm jack, storage expansion, reverse
 * charging, back materials and Android version.
 */
export const SOURCED_SEEDS_WAVE6_XIAOMI: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: '14 Ultra',
    variant_name: '512GB',
    model_key: 'xiaomi:14-ultra:512gb',
    name: 'Xiaomi 14 Ultra 512GB',
    slug: 'xiaomi-14-ultra-512gb',
    description:
      'Xiaomi 14 Ultra 16GB/512GB: màn hình AMOLED 6.73 inch WQHD+ LTPO 1-120Hz, chip Snapdragon 8 Gen 3 (4 nm), hệ thống 4 camera Leica 50MP với camera chính cảm biến 1 inch khẩu độ biến thiên f/1.63-f/4.0, camera trước 32MP, pin 5000 mAh sạc có dây 90W và không dây 80W, IP68.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 6.73,
    battery_mah: 5000,
    has_5g: true,
    colors: ['Trắng', 'Đen'],
    images: [
      'https://i02.appmifile.com/685_operator_sg/23/02/2024/c2b48fb43db8715808b90e440275996e.png',
    ],
    key_specs: {
      screen: '6.73" AMOLED WQHD+ (3200 x 1440), LTPO 1-120Hz, 3000 nit',
      chip: 'Snapdragon 8 Gen 3 (4 nm), CPU 8 nhân tối đa 3.3GHz',
      ram: '16GB',
      storage: '512GB',
      camera:
        '4 camera sau Leica 50MP (chính 1", tele 75mm, tiềm vọng 120mm, siêu rộng 12mm); trước 32MP',
      battery: '5000 mAh (typ), sạc có dây 90W, không dây 80W',
    },
    specifications: {
      category_slug: 'smartphones',
      availability: {
        status:
          'Launch 2024, March 15 (Hong Kong) and March 19 (West Europe) per Xiaomi Global FAQ; listed on mi.com/vn',
      },
      design: {
        dimensions: '161.4 x 75.3 x 9.2 mm',
        weight_g: 219.8,
        materials:
          'Mặt lưng da nhân tạo công nghệ nano (nano-tech vegan leather), khung nhôm cường độ cao 6M42, kính mặt trước Xiaomi Shield Glass, kính bảo vệ ống kính Corning Gorilla Glass Victus',
        resistance: 'IP68 (IEC 60529: nước ngọt tĩnh 1.5 m, tối đa 30 phút)',
        biometrics: 'Cảm biến vân tay dưới màn hình, mở khóa bằng khuôn mặt AI',
        colors: ['Trắng', 'Đen'],
      },
      display: {
        size_inch: 6.73,
        type: 'AMOLED, LTPO 1-120Hz (AdaptiveSync Pro), 68 tỷ màu, 12-bit, DCI-P3, tấm nền Xiaomi C8, HBM 1000 nit (typ), đỉnh 3000 nit',
        resolution: 'WQHD+ 3200 x 1440 pixels',
        refresh_rate_hz: 120,
        ppi: 522,
        protection: 'Xiaomi Shield Glass',
        features:
          'Màn hình tinh thể lỏng toàn diện (All-Around Liquid Display), Dolby Vision, HDR10+, Pro HDR, UltraHDR, touch sampling tối đa 240Hz, DC dimming và PWM 1920Hz, Original Color PRO, TrueColor, chế độ nắng mạnh',
      },
      hardware: {
        chipset: 'Snapdragon 8 Gen 3 (4 nm)',
        cpu: '1 nhân Prime (dựa trên X4) tối đa 3.3GHz + 3 nhân hiệu năng (dựa trên A720) tối đa 3.2GHz + 2 nhân hiệu năng (dựa trên A720) tối đa 3.0GHz + 2 nhân hiệu năng (dựa trên A520) tối đa 2.3GHz',
        gpu: 'Adreno; RAM LPDDR5X 8533Mbps, bộ nhớ UFS 4.0; tản nhiệt Xiaomi IceLoop kép',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: 'Không hỗ trợ',
        os: 'Xiaomi HyperOS',
      },
      battery: {
        capacity_mah: 5000,
        type: '5000 mAh (typical)',
        charging:
          'HyperCharge có dây 90W (100% trong 33 phút, chế độ Tăng cường), không dây 80W (100% trong 46 phút, chế độ Tăng cường; sạc không dây bán riêng), chipset sạc Xiaomi Surge P2, quản lý pin Xiaomi Surge G1, USB-C 3.2 Gen 2',
        fast_charging_w: 90,
        reverse_charging: true,
      },
      camera: {
        rear_setup:
          'Quad Camera (Leica 50MP chính 1", 50MP tele 75mm, 50MP tiềm vọng 120mm, 50MP siêu rộng 12mm)',
        main_camera:
          '50 MP Leica, Sony LYT-900 1", 4-in-1 3.2µm, tương đương 23mm, khẩu độ biến thiên vô cấp f/1.63-f/4.0, OIS, ống kính 8P, lấy nét tự động; ống kính Leica VARIO-SUMMILUX 1:1.63-2.5/12-120 ASPH.',
        second_camera: '50 MP Leica tele di động 75mm, IMX858, f/1.8, OIS, ống kính 6P, macro 10cm',
        third_camera: '50 MP Leica tiềm vọng 120mm, IMX858, f/2.5, OIS, macro 30cm',
        fourth_camera:
          '50 MP Leica siêu rộng 12mm, IMX858, f/1.8, FOV 122°, ống kính 7P, macro 5cm',
        front_camera:
          '32 MP trong màn hình, f/2.0, cảm biến 1/3.14", FOV 90°; 4K Dolby Vision 30fps, 4K 30/60fps, 1080p 30/60fps, 720p 30fps',
        flash: 'Đèn flash LED kép, một nhiệt độ màu',
        video_recording:
          '8K 30fps; 4K 24/30/60/120fps; 4K Dolby Vision tới 60fps; 1080p 30/60fps; 720p 30fps; video ban đêm 4K 24fps; quay chậm 720p và 1080p tới 120/240/480/960/1920fps (camera chính), ShootSteady, video log, MasterCinema, 4 micro',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Wi-Fi 7 (có thể khác theo khu vực), Multi-Link Operation, băng tần cao đồng thời, 2x2 MIMO, 8x8 Sounding cho MU-MIMO, Wi-Fi Direct',
        usb: 'USB-C 3.2 Gen 2 (10Gbps)',
        nfc: true,
        location:
          'GPS L1+L5, Galileo E1+E5a, GLONASS G1, BeiDou B1I+B1C+B2a, QZSS L1+L5, NavIC L5, A-GPS',
        sensors:
          'Tiệm cận, ánh sáng môi trường, gia tốc kế, con quay hồi chuyển, la bàn điện tử, điều khiển hồng ngoại, áp kế, cảm biến nhấp nháy, động cơ rung tuyến tính trục X, lấy nét tự động bằng laze',
        other:
          'Dual-Bluetooth; codec SBC / AAC / AptX / AptX HD / AptX Adaptive / LDAC / LHDC 5.0; Qualcomm FastConnect 7800',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'n1/2/3/5/7/8/20/28/38/40/41/48/66/77/78/79 (n66 NarrowBand)',
        bands_4g: 'FDD-LTE B1/2/3/4/5/7/8/18/19/20/26/28/66; TDD-LTE B38/40/41/42/48',
        bands_3g: 'WCDMA B1/2/4/5/6/8/19',
        bands_2g: 'GSM B2/3/5/8',
        technology: 'GSM / WCDMA / LTE / 5G',
        data_speed: 'Hỗ trợ MIMO 4x4',
        sim_type: 'Hai SIM (nano SIM + nano SIM)',
        volte: true,
      },
      multimedia: {
        loudspeaker: 'Loa âm thanh nổi kép, hệ 4 micro, Dolby Atmos',
        headphone_jack_35mm: false,
        audio_features:
          'Chứng nhận Hi-Res và Hi-Res Audio Wireless; audio MP3, FLAC, APE, AAC, OGG, WAV, AMR, AWB; video MP4, MKV, WEBM, 3GP; HDR10, HDR10+, Dolby Vision',
      },
      regulatory: {
        certifications:
          'TÜV Rheinland: Low Blue Light (Hardware Solution), Flicker Free, Circadian Friendly (display, per mi.com/vn)',
      },
    },
    sources: {
      'availability.status': MI_GLOBAL_14_ULTRA_FAQ,
      design: MI_VN_14_ULTRA_SPECS,
      'design.materials': MI_VN_14_ULTRA,
      'design.resistance': MI_VN_14_ULTRA,
      display: MI_VN_14_ULTRA_SPECS,
      hardware: MI_VN_14_ULTRA_SPECS,
      'hardware.storage_expansion': MI_GLOBAL_14_ULTRA_FAQ,
      battery: MI_VN_14_ULTRA_SPECS,
      'battery.reverse_charging': MI_VN_14_ULTRA_SPECS,
      camera: MI_VN_14_ULTRA_SPECS,
      'camera.flash': MI_GLOBAL_14_ULTRA_FAQ,
      connectivity: MI_VN_14_ULTRA_SPECS,
      'connectivity.location': MI_GLOBAL_14_ULTRA_FAQ,
      cellular: MI_VN_14_ULTRA_SPECS,
      'cellular.volte': MI_GLOBAL_14_ULTRA_FAQ,
      multimedia: MI_VN_14_ULTRA_SPECS,
      'multimedia.headphone_jack_35mm': MI_GLOBAL_14_ULTRA_FAQ,
      regulatory: MI_VN_14_ULTRA_SPECS,
    },
    aliases: [
      'Xiaomi 14 Ultra 5G 16GB/512GB',
      'Điện thoại Xiaomi 14 Ultra 5G 512GB',
      'Xiaomi 14 Ultra 16GB 512GB Chính hãng',
    ],
    retract_spec_fields: [
      'availability.announced',
      'availability.prices_msrp',
      'design.build',
      'design.keys',
      'cellular.vowifi',
      'regulatory.fcc_approval',
      'regulatory.sar_head',
      'regulatory.sar_body',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: '18 Pro Max',
    variant_name: '512GB',
    model_key: 'xiaomi:18-pro-max:512gb',
    name: 'Xiaomi 18 Pro Max 512GB',
    slug: 'xiaomi-18-pro-max-512gb',
    description:
      'Xiaomi 18 Pro Max 12GB/512GB: Xiaomi Privacy Display 6.9 inch LTPO 1-120Hz, chip Snapdragon 8 Elite Extreme Gen 6 (2 nm), camera Leica 200MP chính + 200MP telephoto + 50MP siêu rộng, màn hình phụ AMOLED 2.9 inch ở mặt lưng, pin silicon-carbon 7050 mAh sạc 100W có dây và 50W không dây.',
    ram_gb: 12,
    storage_gb: 512,
    screen_size_inch: 6.9,
    battery_mah: 7050,
    has_5g: true,
    colors: ['Trắng', 'Đen', 'Xanh Thiên Hà', 'Đỏ Velvet'],
    images: ['/img/devices/xiaomi-18-pro-max-512gb.jpg'],
    key_specs: {
      screen: '6.9" Xiaomi Privacy Display LTPO 1-120Hz, 2624 x 1208, 4000 nit',
      chip: 'Snapdragon 8 Elite Extreme Gen 6 (2 nm), CPU 2 nhân Prime tối đa 5GHz + 6 nhân hiệu năng cao',
      ram: '12GB',
      storage: '512GB',
      camera:
        '3 camera sau Leica: 200MP chính, 200MP telephoto 75mm, 50MP siêu rộng; trước 50MP; màn hình phụ 2.9"',
      battery: '7050 mAh (typ), sạc có dây 100W, không dây 50W',
    },
    specifications: {
      category_slug: 'smartphones',
      availability: {
        status:
          'Global launch 2026, November 17 (Xiaomi 18 Pro Series, Xiaomi Global); listed on mi.com/vn',
      },
      design: {
        dimensions:
          '163.39 x 77.6 x 8.39 mm (Đỏ Velvet, Đen, Trắng); 8.47 mm (Xanh Thiên Hà, 234 g)',
        weight_g: 229,
        resistance: 'IP68 (IEC 60529 và EN 60529: nước ngọt tĩnh tối đa 6 m trong tối đa 30 phút)',
        biometrics: 'Cảm biến vân tay siêu âm trong màn hình, mở khóa bằng khuôn mặt AI',
        colors: ['Trắng', 'Đen', 'Xanh Thiên Hà', 'Đỏ Velvet'],
      },
      display: {
        size_inch: 6.9,
        type: 'Xiaomi Privacy Display, LTPO 1-120Hz, Xiaomi HyperRGB 2.0, tấm nền Xiaomi M11, 12-bit, BT.2020, đỉnh 4000 nit (nhiều tình huống)',
        resolution: '2624 x 1208 pixels',
        refresh_rate_hz: 120,
        ppi: 419,
        protection: 'Xiaomi Shield Glass 3.0',
        features:
          'Xiaomi Privacy Display (chống nhìn trộm), HDR10+, Dolby Vision, công nghệ cảm ứng ướt, touch sampling tối đa 300Hz, DC dimming, Original Color PRO, Pro HDR; màn hình mặt lưng AMOLED 2.9", 976 x 596, 400 PPI, 1-120Hz, Corning Gorilla Glass Victus 2, đỉnh 4000 nit',
      },
      hardware: {
        chipset: 'Snapdragon 8 Elite Extreme Gen 6 (2 nm)',
        cpu: '2 nhân Prime tối đa 5GHz + 6 nhân hiệu năng cao',
        gpu: 'Adreno GPU; Qualcomm AI Engine; Xiaomi 3D IceLoop; RAM LPDDR5X, bộ nhớ UFS 4.1',
        ram_gb: 12,
        storage_gb: 512,
        os: 'Xiaomi HyperOS 4',
      },
      battery: {
        capacity_mah: 7050,
        type: 'Xiaomi Silicon-carbon 7050 mAh (typical)',
        charging:
          'HyperCharge có dây 100W, HyperCharge không dây 50W; QC3+ / QC3.0 / QC2.0 / PD3.0 / PD2.0 (củ sạc có trong hộp hay không tùy nhà bán, sạc không dây bán riêng; Xiaomi khuyến nghị củ sạc 100W trở lên)',
        fast_charging_w: 100,
      },
      camera: {
        rear_setup: 'Triple Camera (Leica 200MP chính, 200MP telephoto, 50MP siêu rộng)',
        main_camera:
          '200 MP Leica, Light Fusion 960L 1/1.28", LOFIC HDR, f/1.67, OIS, tương đương 23mm; ống kính Leica Summilux VARIO-SUMMILUX 1:1.67-2.4/17-75 ASPH.',
        second_camera:
          '200 MP Leica telephoto tiềm vọng, Samsung HP5 1/1.56", điểm ảnh 2µm 16-in-1, f/2.4, OIS, tương đương 75mm, zoom quang 3.2x, macro 12cm',
        third_camera: '50 MP Leica siêu rộng, OV51D 1/2.87", 1.22µm 4-in-1, f/2.4, FOV 102°, EIS',
        video_recording:
          '8K 30fps Dolby Vision; 4K Dolby Vision 30/60/120fps; 1080p Dolby Vision 30/60fps; 720p Dolby Vision 30fps; video log tới 4K 60/120fps; quay chậm 720p tới 1920fps và 1080p tới 960fps; ShootSteady tới 2.8K 60fps; video ban đêm 4K 24fps; tua nhanh 4K 30fps; hệ 4 micro',
        front_camera:
          '50 MP tự động lấy nét, OV51D 1/2.87", 1.22µm 4-in-1, f/2.2, tương đương 21mm, 90°; 4K Dolby Vision 30/60fps, 1080p Dolby Vision 30/60fps, 720p Dolby Vision 30fps',
      },
      connectivity: {
        bluetooth: '6.0',
        wlan: 'Wi-Fi 6, hỗ trợ đa liên kết, 2x2 MIMO, 8x8 Sounding cho MU-MIMO, Wi-Fi Direct, Miracast, hai băng tần song song',
        usb: 'USB Type-C',
        nfc: true,
        location: 'GPS L1+L5, Galileo E1+E5a, GLONASS G1, QZSS L1+L5, NavIC L5, AGNSS',
        sensors:
          'Tiệm cận, ánh sáng môi trường, gia tốc kế, con quay hồi chuyển, la bàn điện tử, động cơ rung tuyến tính trục X, bộ phát hồng ngoại, cảm biến nhấp nháy, cảm biến lấy nét laze, áp kế, cảm biến Hall',
        other:
          'Dual-Bluetooth; codec SBC / AAC / AptX / AptX HD / AptX Adaptive / LDAC / LHDC 5.0 / LC3 / MIHC',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'n1/2/3/5/7/8/12/20/25/26/28/38/40/41/48/66/71/75/77/78/79/80/81/83/84/89',
        bands_4g:
          'FDD-LTE B1/2/3/4/5/7/8/12/13/17/18/19/20/25/26/28/32/66/71; TDD-LTE B34/38/39/40/41/42/48',
        bands_3g: 'WCDMA B1/2/4/5/6/8/19',
        bands_2g: 'GSM B2/3/5/8',
        technology: 'GSM / WCDMA / LTE / 5G',
        data_speed: 'Hỗ trợ MIMO 4x4',
        sim_type: 'Hai SIM (nano SIM + nano SIM, nano SIM + eSIM hoặc eSIM + eSIM)',
      },
      multimedia: {
        loudspeaker: 'Ba loa âm thanh nổi, hệ 4 micro',
        audio_features:
          'Chứng nhận Hi-Res và Hi-Res Audio Wireless, Dolby Atmos; audio MP3, FLAC, APE, AAC, OGG, WAV, AMR, AWB; video MP4, MKV, WEBM, 3GP, TS; HDR10, HDR10+, Dolby Vision, HDR Vivid',
      },
      regulatory: {
        certifications:
          'TÜV Rheinland: Effective Screen Privacy Protection, Low Blue Light (Hardware Solution), Flicker Free, Circadian Friendly (display, per mi.com/vn)',
      },
    },
    sources: {
      'availability.status': MI_GLOBAL_18_PRO_LAUNCH,
      design: MI_VN_18_PRO_MAX_SPECS,
      display: MI_VN_18_PRO_MAX_SPECS,
      hardware: MI_VN_18_PRO_MAX_SPECS,
      battery: MI_VN_18_PRO_MAX_SPECS,
      camera: MI_VN_18_PRO_MAX_SPECS,
      'camera.third_camera': MI_VN_18_PRO_MAX,
      connectivity: MI_VN_18_PRO_MAX_SPECS,
      cellular: MI_VN_18_PRO_MAX_SPECS,
      multimedia: MI_VN_18_PRO_MAX_SPECS,
      regulatory: MI_VN_18_PRO_MAX_SPECS,
    },
    aliases: [
      'Xiaomi 18 Pro Max 12GB/512GB',
      'Điện thoại Xiaomi 18 Pro Max 5G 512GB',
      'Xiaomi 18 Pro Max 5G 12GB 512GB Chính hãng',
    ],
    retract_spec_fields: [
      'availability.announced',
      'availability.prices_msrp',
      'design.materials',
      'hardware.storage_expansion',
      'battery.reverse_charging',
      'camera.flash',
      'multimedia.headphone_jack_35mm',
      'regulatory.sar_head',
      'regulatory.sar_body',
    ],
  },
];
