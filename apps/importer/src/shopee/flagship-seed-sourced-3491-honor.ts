import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

const HONOR_400_SPEC = 'https://www.honor.com/vn/phones/honor-400/spec/';
const HONOR_400_PAGE = 'https://www.honor.com/vn/phones/honor-400/';
const HONOR_400_IMAGE =
  'https://www-file.honor.com/content/dam/honor/common/product-list/product-series/honor-400/honor-400-gold-list.png';

const HONOR_MAGIC_V5_SPEC = 'https://www.honor.com/vn/phones/honor-magic-v5/spec/';
const HONOR_MAGIC_V5_PAGE = 'https://www.honor.com/vn/phones/honor-magic-v5/';
const HONOR_MAGIC_V5_IMAGE =
  'https://www-file.honor.com/content/dam/honor/common/product-list/product-series/honor-magic-v5/honor-magic-v5-id-gold.png';

/** Source map shared by both Honor 400 variants (one model, one spec page). */
const HONOR_400_SOURCES: Readonly<Record<string, string>> = {
  availability: HONOR_400_PAGE,
  design: HONOR_400_SPEC,
  display: HONOR_400_SPEC,
  'display.refresh_rate_hz': HONOR_400_PAGE,
  'display.ppi': HONOR_400_PAGE,
  'display.features': HONOR_400_PAGE,
  hardware: HONOR_400_SPEC,
  battery: HONOR_400_SPEC,
  'battery.fast_charging_w': HONOR_400_PAGE,
  camera: HONOR_400_SPEC,
  connectivity: HONOR_400_SPEC,
  cellular: HONOR_400_SPEC,
  multimedia: HONOR_400_SPEC,
  regulatory: HONOR_400_PAGE,
};

/** Spec fields an earlier hand-written seed may have written that the Honor 400 pages do not state. */
const HONOR_400_RETRACT: readonly string[] = [
  'availability.announced',
  'availability.prices_msrp',
  'design.materials',
  'design.build',
  'design.biometrics',
  'design.keys',
  'display.protection',
  'hardware.storage_expansion',
  'battery.reverse_charging',
  'camera.flash',
  'cellular.bands_5g',
  'cellular.bands_4g',
  'cellular.bands_3g',
  'cellular.bands_2g',
  'cellular.data_speed',
  'cellular.volte',
  'cellular.vowifi',
  'regulatory.fcc_approval',
  'regulatory.sar_head',
  'regulatory.sar_body',
  'regulatory.sar_simultaneous',
];

/**
 * Sourced seeds for three Honor phones (DOS/Rate#3491): Honor 400 256GB, Honor 400 512GB and
 * Honor Magic V5 512GB. Researched on 2026-12-09 from Honor's own Vietnam product pages
 * (honor.com/vn), whose specification tables are filled in by script and were read in the
 * browser pane (the plain page fetch returns the row labels without values):
 *   - Honor 400: /vn/phones/honor-400/spec/ (its memory row lists 12GB+256GB and 12GB+512GB, so
 *     both variants are 12GB RAM) plus the overview page /vn/phones/honor-400/ for the 120Hz
 *     refresh rate, 460 ppi, 80W maximum wired power, 3840Hz PWM and the SGS drop certificate.
 *   - Honor Magic V5: /vn/phones/honor-magic-v5/spec/ (memory row: 16GB+512GB only) plus the
 *     overview page /vn/phones/honor-magic-v5/ for the 500,000-fold hinge claim.
 * Image URLs are Honor's own product-list images (www-file.honor.com), HTTP 200 image/png.
 *
 * Spec-only: no listing, price, merchant or review. The two Honor 400 seeds share their source
 * constants and every non-memory value; each states its own RAM and storage as the page does.
 *
 * Left out because the pages do not state them (and retracted from any older hand seed):
 *   Honor 400: the announcement date and MSRP, back and frame materials and glass, display
 *     glass brand, microSD support, flash, reverse charging, band lists, VoLTE and VoWiFi,
 *     LTE category and data speed, FCC and SAR values, key layout and fingerprint type, and
 *     the sale status.
 *   Honor Magic V5: the announcement date and MSRP, the refresh rate (the overview text that
 *     carries it could not be read in the browser pane), pixel density, reverse charging,
 *     band lists, VoLTE and VoWiFi, FCC and SAR values, key layout and fingerprint type, the
 *     microSD note, and the sale status.
 *
 * Disagreements kept as the pages state them: the Honor 400 spec table heads its rating
 * row IP66 while its footnote says the phone tested at IP69 and IP68, and the overview page
 * says IP66; the table's in-box charger is a 100W SuperCharge while the overview gives 80W as
 * the phone's maximum wired power. The Magic V5 weight and thickness differ by colour (217 g
 * and 8.8 mm folded for Moonlight White, 222 g and 9 mm for the other three).
 * `headphone_jack_35mm` is false on both because the tables list the headphone port as USB
 * Type-C.
 */
export const SOURCED_SEEDS_3491_HONOR: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'Honor',
    model: 'Honor 400',
    variant_name: '256GB',
    model_key: 'honor:400:256gb',
    name: 'Honor 400 256GB',
    slug: 'honor-400-256gb',
    description:
      'Honor 400 5G 12GB/256GB: màn hình AMOLED 6.55 inch độ phân giải 2736x1264 tần số quét 120Hz, chip Snapdragon 7 Gen 3, camera chính 200MP f/1.9 có chống rung OIS cùng camera góc siêu rộng 12MP, camera trước 50MP, pin silicon-carbon 6000 mAh, chạy MagicOS 9.0 trên Android 15, chuẩn kháng nước và bụi IP66, dày 7.3mm và nặng khoảng 184g.',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.55,
    battery_mah: 6000,
    has_5g: true,
    colors: ['Vàng Sa Mạc', 'Xanh Thủy Triều', 'Đen Huyền Bí'],
    images: [HONOR_400_IMAGE],
    key_specs: {
      screen: '6.55" AMOLED 2736x1264, 120Hz',
      chip: 'Snapdragon 7 Gen 3',
      camera: '200MP OIS + 12MP góc siêu rộng; trước 50MP',
      battery: '6000 mAh (typ), Silicon-Carbon',
      storage: '256GB',
      ram: '12GB',
    },
    specifications: {
      category_slug: 'smartphones',
      availability: {
        status: 'Có trang sản phẩm trên honor.com/vn (bộ nhớ 12GB+256GB và 12GB+512GB)',
      },
      design: {
        dimensions: '156.5 x 74.6 x 7.3 mm',
        weight_g: 184,
        resistance:
          'IP66 (bảng thông số; chú thích cùng trang ghi thử nghiệm phòng thí nghiệm đạt IP69 và IP68 theo GB/T 4208-2017 / IEC 60529)',
        colors: ['Vàng Sa Mạc', 'Xanh Thủy Triều', 'Đen Huyền Bí'],
      },
      display: {
        size_inch: 6.55,
        type: 'AMOLED, 1.07 tỉ màu',
        resolution: '2736 x 1264 pixels',
        refresh_rate_hz: 120,
        ppi: 460,
        features: 'Độ sáng cực đại 5000 nit (dữ liệu phòng thí nghiệm Honor), PWM 3840Hz',
      },
      hardware: {
        chipset: 'Snapdragon 7 Gen 3',
        cpu: 'Tám lõi',
        gpu: 'Adreno 720',
        ram_gb: 12,
        storage_gb: 256,
        os: 'MagicOS 9.0 (dựa trên Android 15)',
      },
      battery: {
        capacity_mah: 6000,
        type: 'Li-po, công nghệ pin Silicon-Carbon, 6000 mAh (giá trị điển hình)',
        charging:
          'Sạc có dây HONOR SuperCharge tới 20V/4A (tương thích 11V/6A, 10V/4A); bộ sạc kèm máy HONOR 100W SuperCharge; công suất sạc có dây tối đa của máy 80W theo trang tổng quan',
        fast_charging_w: 80,
      },
      camera: {
        rear_setup: 'Camera chính 200MP + camera góc siêu rộng 12MP',
        main_camera: '200MP, f/1.9, OIS (camera chính AI siêu nét)',
        second_camera: '12MP, f/2.2, góc siêu rộng',
        front_camera: '50MP, f/2.0; mở khóa khuôn mặt 2D',
        video_recording:
          'Quay tối đa 3840 x 2160 (4K) ở camera sau và camera trước; zoom kỹ thuật số 30x',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/ax, 2x2 MIMO, 2.4GHz và 5GHz, Wi-Fi Hotspot, Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0, hỗ trợ OTG',
        nfc: true,
        location: 'GPS/AGPS/GLONASS/BeiDou/Galileo, định vị dựa trên mạng và WLAN',
        sensors:
          'Cảm biến trọng lực, cảm biến vân tay, la bàn, cảm biến ánh sáng xung quanh, cảm biến tiệm cận',
        other: 'BLE; codec SBC, AAC, LDAC, aptX, aptX HD; điều khiển từ xa hồng ngoại',
      },
      cellular: {
        has_5g: true,
        technology: '5G NR, 4G LTE-FDD/LTE-TDD, 3G WCDMA, 2G GSM',
        sim_type: 'SIM 1: Nano SIM; SIM 2: Nano SIM hoặc eSIM',
      },
      multimedia: {
        loudspeaker: 'Hỗ trợ âm thanh nổi (stereo)',
        headphone_jack_35mm: false,
        audio_features: 'Công nghệ âm thanh của HONOR',
      },
      regulatory: {
        certifications: 'Chứng nhận 5 sao về bảo vệ rơi vỡ toàn diện của SGS Thụy Sĩ',
      },
    },
    sources: HONOR_400_SOURCES,
    aliases: [
      'HONOR 400 5G 12GB 256GB',
      'Điện thoại HONOR 400 5G (12GB/256GB)',
      'HONOR 400 12GB/256GB Chính hãng',
    ],
    retract_spec_fields: HONOR_400_RETRACT,
  },
  {
    categorySlug: 'smartphones',
    brand: 'Honor',
    model: 'Honor 400',
    variant_name: '512GB',
    model_key: 'honor:400:512gb',
    name: 'Honor 400 512GB',
    slug: 'honor-400-512gb',
    description:
      'Honor 400 5G 12GB/512GB: màn hình AMOLED 6.55 inch độ phân giải 2736x1264 tần số quét 120Hz, chip Snapdragon 7 Gen 3, camera chính 200MP f/1.9 có chống rung OIS cùng camera góc siêu rộng 12MP, camera trước 50MP, pin silicon-carbon 6000 mAh, chạy MagicOS 9.0 trên Android 15, chuẩn kháng nước và bụi IP66, dày 7.3mm và nặng khoảng 184g.',
    ram_gb: 12,
    storage_gb: 512,
    screen_size_inch: 6.55,
    battery_mah: 6000,
    has_5g: true,
    colors: ['Vàng Sa Mạc', 'Xanh Thủy Triều', 'Đen Huyền Bí'],
    images: [HONOR_400_IMAGE],
    key_specs: {
      screen: '6.55" AMOLED 2736x1264, 120Hz',
      chip: 'Snapdragon 7 Gen 3',
      camera: '200MP OIS + 12MP góc siêu rộng; trước 50MP',
      battery: '6000 mAh (typ), Silicon-Carbon',
      storage: '512GB',
      ram: '12GB',
    },
    specifications: {
      category_slug: 'smartphones',
      availability: {
        status: 'Có trang sản phẩm trên honor.com/vn (bộ nhớ 12GB+256GB và 12GB+512GB)',
      },
      design: {
        dimensions: '156.5 x 74.6 x 7.3 mm',
        weight_g: 184,
        resistance:
          'IP66 (bảng thông số; chú thích cùng trang ghi thử nghiệm phòng thí nghiệm đạt IP69 và IP68 theo GB/T 4208-2017 / IEC 60529)',
        colors: ['Vàng Sa Mạc', 'Xanh Thủy Triều', 'Đen Huyền Bí'],
      },
      display: {
        size_inch: 6.55,
        type: 'AMOLED, 1.07 tỉ màu',
        resolution: '2736 x 1264 pixels',
        refresh_rate_hz: 120,
        ppi: 460,
        features: 'Độ sáng cực đại 5000 nit (dữ liệu phòng thí nghiệm Honor), PWM 3840Hz',
      },
      hardware: {
        chipset: 'Snapdragon 7 Gen 3',
        cpu: 'Tám lõi',
        gpu: 'Adreno 720',
        ram_gb: 12,
        storage_gb: 512,
        os: 'MagicOS 9.0 (dựa trên Android 15)',
      },
      battery: {
        capacity_mah: 6000,
        type: 'Li-po, công nghệ pin Silicon-Carbon, 6000 mAh (giá trị điển hình)',
        charging:
          'Sạc có dây HONOR SuperCharge tới 20V/4A (tương thích 11V/6A, 10V/4A); bộ sạc kèm máy HONOR 100W SuperCharge; công suất sạc có dây tối đa của máy 80W theo trang tổng quan',
        fast_charging_w: 80,
      },
      camera: {
        rear_setup: 'Camera chính 200MP + camera góc siêu rộng 12MP',
        main_camera: '200MP, f/1.9, OIS (camera chính AI siêu nét)',
        second_camera: '12MP, f/2.2, góc siêu rộng',
        front_camera: '50MP, f/2.0; mở khóa khuôn mặt 2D',
        video_recording:
          'Quay tối đa 3840 x 2160 (4K) ở camera sau và camera trước; zoom kỹ thuật số 30x',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/ax, 2x2 MIMO, 2.4GHz và 5GHz, Wi-Fi Hotspot, Wi-Fi Direct',
        usb: 'USB Type-C, USB 2.0, hỗ trợ OTG',
        nfc: true,
        location: 'GPS/AGPS/GLONASS/BeiDou/Galileo, định vị dựa trên mạng và WLAN',
        sensors:
          'Cảm biến trọng lực, cảm biến vân tay, la bàn, cảm biến ánh sáng xung quanh, cảm biến tiệm cận',
        other: 'BLE; codec SBC, AAC, LDAC, aptX, aptX HD; điều khiển từ xa hồng ngoại',
      },
      cellular: {
        has_5g: true,
        technology: '5G NR, 4G LTE-FDD/LTE-TDD, 3G WCDMA, 2G GSM',
        sim_type: 'SIM 1: Nano SIM; SIM 2: Nano SIM hoặc eSIM',
      },
      multimedia: {
        loudspeaker: 'Hỗ trợ âm thanh nổi (stereo)',
        headphone_jack_35mm: false,
        audio_features: 'Công nghệ âm thanh của HONOR',
      },
      regulatory: {
        certifications: 'Chứng nhận 5 sao về bảo vệ rơi vỡ toàn diện của SGS Thụy Sĩ',
      },
    },
    sources: HONOR_400_SOURCES,
    aliases: [
      'HONOR 400 5G 12GB 512GB',
      'Điện thoại HONOR 400 5G (12GB/512GB)',
      'HONOR 400 12GB/512GB Chính hãng',
    ],
    retract_spec_fields: HONOR_400_RETRACT,
  },
  {
    categorySlug: 'smartphones',
    brand: 'Honor',
    model: 'Honor Magic V5',
    variant_name: '512GB',
    model_key: 'honor:magic-v5:512gb',
    name: 'Honor Magic V5 512GB',
    slug: 'honor-magic-v5-512gb',
    description:
      'Honor Magic V5 5G 16GB/512GB: điện thoại gập với màn hình trong OLED gập 7.95 inch (2352x2172) và màn hình ngoài OLED 6.43 inch (2376x1060), chip Snapdragon 8 Elite, bộ ba camera sau 50MP + 50MP OIS + tele 64MP OIS zoom quang 3x, hai camera selfie 20MP, pin 5820 mAh sạc có dây 66W và không dây 50W, chuẩn IP58 và IP59, Wi-Fi 7, Bluetooth 6.0, chạy MagicOS 9.0.1 trên Android 15.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 7.95,
    battery_mah: 5820,
    has_5g: true,
    colors: ['Vàng Bình Minh', 'Đỏ Đôn Hoàng', 'Trắng Ánh Trăng', 'Đen Tuyệt Tác'],
    images: [HONOR_MAGIC_V5_IMAGE],
    key_specs: {
      screen: 'Trong 7.95" OLED gập 2352x2172; ngoài 6.43" OLED 2376x1060',
      chip: 'Qualcomm Snapdragon 8 Elite',
      camera: '50MP + 50MP OIS + tele 64MP OIS (zoom quang 3x); trước 20MP x2',
      battery: '5820 mAh (typ), sạc 66W có dây, 50W không dây',
      storage: '512GB',
      ram: '16GB',
    },
    specifications: {
      category_slug: 'smartphones',
      availability: {
        status: 'Có trang sản phẩm trên honor.com/vn (bộ nhớ 16GB+512GB)',
      },
      design: {
        dimensions:
          'Dài 156.8 mm; rộng 74.3 mm (gập), 145.9 mm (mở); dày 8.8 mm gập và 4.1 mm mở (Trắng Ánh Trăng), 9 mm gập và 4.2 mm mở (các màu khác)',
        weight_g: 222,
        build:
          'Bản lề thép chịu được 500.000 lần gập (theo Honor, trang tổng quan); trọng lượng khoảng 217 g bản Trắng Ánh Trăng, khoảng 222 g các màu khác',
        resistance: 'IP58 và IP59 (IEC 60529, thử nghiệm phòng thí nghiệm)',
        colors: ['Vàng Bình Minh', 'Đỏ Đôn Hoàng', 'Trắng Ánh Trăng', 'Đen Tuyệt Tác'],
      },
      display: {
        size_inch: 7.95,
        type: 'Màn hình trong: OLED gập 7.95 inch; màn hình ngoài: OLED 6.43 inch; 1.07 tỷ màu',
        resolution: 'Màn hình trong 2352 x 2172 pixel; màn hình ngoài 2376 x 1060 pixel',
        protection:
          'Màn hình trong HONOR Super Armored; màn hình ngoài HONOR Anti-scratch NanoCrystal Shield',
        features:
          'Độ sáng tối đa HDR 5000 nit; toàn màn hình 1300 nit (trong) và 1800 nit (ngoài); PWM 4320Hz; cử chỉ',
      },
      hardware: {
        chipset: 'Qualcomm Snapdragon 8 Elite',
        cpu: 'Tám nhân: 2 nhân Prime 4.32 GHz + 6 nhân Performance 3.53 GHz',
        gpu: 'Adreno 830',
        ram_gb: 16,
        storage_gb: 512,
        os: 'MagicOS 9.0.1 (dựa trên Android 15)',
      },
      battery: {
        capacity_mah: 5820,
        type: 'Pin Lithium polymer, 5820 mAh (giá trị điển hình), 5690 mAh (giá trị định mức)',
        charging:
          'Sạc có dây HONOR SuperCharge 66W (tới 20V/3.3A, tương thích 11V/3.2A, 5V/2A); sạc không dây HONOR SuperCharge 50W (bộ sạc không dây bán riêng)',
        fast_charging_w: 66,
      },
      camera: {
        rear_setup: 'Ba camera sau: 50MP góc siêu rộng, 50MP góc rộng, 64MP tele',
        main_camera: '50MP, f/1.6, OIS (góc rộng)',
        second_camera: '50MP, f/2.0 (góc siêu rộng)',
        third_camera: '64MP, f/2.5, OIS (tele, zoom quang 3x, zoom kỹ thuật số 100x)',
        flash: 'Đèn flash LED đơn phía sau',
        front_camera:
          '20MP f/2.2 ở màn hình trong và 20MP f/2.2 ở màn hình ngoài; mở khóa khuôn mặt 2D',
        video_recording: 'Quay 4K (3840 x 2160) ở camera sau và camera trước; chống rung EIS+OIS',
      },
      connectivity: {
        bluetooth: '6.0',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/ax/be (Wi-Fi 7), 2x2 MIMO, 2.4GHz/5GHz/6GHz, WLAN Hotspot và WLAN Direct',
        usb: 'USB Type-C, USB 3.2 Gen 1, DP 1.2, hỗ trợ OTG',
        nfc: true,
        location:
          'GPS (L1+L5), AGPS, GLONASS, BeiDou (B1I+B1C+B2a+B2b), Galileo (E1+E5a+E5b), QZSS (L1+L5); định vị mạng di động và Wi-Fi',
        sensors:
          'Cảm biến trọng lực, hồng ngoại, Hall, vân tay, con quay hồi chuyển, la bàn, áp suất khí quyển, gia tốc, ánh sáng môi trường, tiệm cận',
        other:
          'BLE, LE Audio; codec SBC, AAC, LDAC, aptX, aptX HD, aptX Adaptive, LC3; giao thức thiết bị trợ thính ASHA; điều khiển hồng ngoại; đồng bộ dữ liệu PC qua HonorSuite',
      },
      cellular: {
        has_5g: true,
        technology: '5G NR, 4G LTE TDD/LTE FDD, 3G WCDMA, 2G GSM',
        sim_type: 'SIM1+SIM2, SIM1+eSIM hoặc eSIM1+eSIM2',
      },
      regulatory: {
        certifications:
          'Chống nước và bụi IP58 và IP59 theo IEC 60529 (thử nghiệm phòng thí nghiệm)',
      },
      multimedia: {
        loudspeaker: 'Hỗ trợ âm thanh nổi (stereo)',
        headphone_jack_35mm: false,
        audio_features:
          'HONOR Sound; phát audio mp3/mp4/3gp/ogg/amr/aac/flac/wav/midi; phát video 3gp/mp4',
      },
    },
    sources: {
      availability: HONOR_MAGIC_V5_PAGE,
      regulatory: HONOR_MAGIC_V5_SPEC,
      design: HONOR_MAGIC_V5_SPEC,
      'design.build': HONOR_MAGIC_V5_PAGE,
      display: HONOR_MAGIC_V5_SPEC,
      hardware: HONOR_MAGIC_V5_SPEC,
      battery: HONOR_MAGIC_V5_SPEC,
      camera: HONOR_MAGIC_V5_SPEC,
      connectivity: HONOR_MAGIC_V5_SPEC,
      cellular: HONOR_MAGIC_V5_SPEC,
      multimedia: HONOR_MAGIC_V5_SPEC,
    },
    aliases: [
      'HONOR Magic V5 5G 16GB 512GB',
      'Điện thoại HONOR Magic V5 5G (16GB/512GB)',
      'HONOR Magic V5 16GB/512GB Chính hãng',
    ],
    retract_spec_fields: [
      'availability.announced',
      'availability.prices_msrp',
      'design.materials',
      'design.biometrics',
      'design.keys',
      'display.refresh_rate_hz',
      'display.ppi',
      'hardware.storage_expansion',
      'battery.reverse_charging',
      'cellular.bands_5g',
      'cellular.bands_4g',
      'cellular.bands_3g',
      'cellular.bands_2g',
      'cellular.data_speed',
      'cellular.volte',
      'cellular.vowifi',
      'regulatory.fcc_approval',
      'regulatory.sar_head',
      'regulatory.sar_body',
      'regulatory.sar_simultaneous',
    ],
  },
];
