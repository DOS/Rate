import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

const MI_VN_PAD_7_PRO_SPECS = 'https://www.mi.com/vn/product/xiaomi-pad-7-pro/specs/';
const MI_VN_PAD_7_PRO = 'https://www.mi.com/vn/product/xiaomi-pad-7-pro/';

const MI_GLOBAL_PAD_6S_PRO_SPECS = 'https://www.mi.com/global/product/xiaomi-pad-6s-pro-124/specs/';
const MI_GLOBAL_PAD_6S_PRO = 'https://www.mi.com/global/product/xiaomi-pad-6s-pro-124/';

/**
 * Sourced seeds for two Xiaomi tablets (DOS/Rate#2608, part 2), replacing the hand-written
 * seeds of the same keys. Researched on 2026-12-04 from Xiaomi's own pages, read in the
 * browser pane because WebFetch gets HTTP 403 from mi.com. Spec-only: no listing, price,
 * merchant or review; `images` keeps the hand seed's single image, except `xiaomi:pad-6s-pro:256gb`
 * which was updated to the verified official mi.com/global product image after the original URL
 * returned HTTP 404 (DOS/Rate#4531).
 *
 * `xiaomi:17-pro-max:512gb` was omitted here in wave 6b (neither mi.com/vn nor mi.com/global
 * carried a page for it on 2026-12-04) and is now sourced in wave 6d
 * (`flagship-seed-sourced-wave6d-xiaomi.ts`, DOS/Rate#2646) from `mi.com/prod/xiaomi-17-pro-max/specs`.
 *
 * Xiaomi Pad 7 Pro 8GB/256GB: the mi.com/vn specification page lists 8GB+128GB, 8GB+256GB and
 * 12GB+512GB (LPDDR5X; UFS 4.0, the 128GB version UFS 3.1) and three colours (Xam, Xanh duong,
 * Xanh la). The page contradicts the hand seed: the glass type (Gorilla Glass 3), IPS, the
 * second 2MP camera, the flash, the Wi-Fi 6E claim, the Bluetooth, SAR and storage-expansion
 * values are not stated, and the fingerprint and ultrawide front camera claims differ.
 *
 * Xiaomi Pad 6S Pro 12.4 8GB/256GB: mi.com/vn has no page for it, so the seed cites the
 * mi.com/global pages (8GB+256GB and 12GB+512GB, Graphite Gray only). The page gives Wi-Fi 7
 * (the hand seed had 6/7 with a tri-band claim), Bluetooth 5.3, NFC tag, 6 speakers and
 * Android U; it does not state a flash, glass, SAR, price or release date.
 *
 * Both tablets keep the `has_5g` column `false` (Wi-Fi-only, as the stored rows already say) and
 * leave `cellular` empty: no fetched page states a SIM, cellular network or 5G support for either,
 * so the spec group is not filled and the column is not claimed from a source.
 */
export const SOURCED_SEEDS_WAVE6B_XIAOMI: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'tablets',
    brand: 'Xiaomi',
    model: 'Pad 7 Pro',
    variant_name: '8GB/256GB',
    model_key: 'xiaomi:pad-7-pro:256gb',
    name: 'Xiaomi Pad 7 Pro 256GB',
    slug: 'xiaomi-pad-7-pro-256gb',
    description:
      'Xiaomi Pad 7 Pro 8GB/256GB: màn hình 11.2 inch 3.2K (3200 x 2136) tỉ lệ 3:2 tần số quét tối đa 144Hz, chip Snapdragon 8s Gen 3 (4 nm), hệ thống 4 loa hỗ trợ Dolby Atmos, camera sau 50MP và camera trước 32MP, pin 8850 mAh (typ) sạc nhanh HyperCharge 67W, Wi-Fi 7.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 11.2,
    battery_mah: 8850,
    has_5g: false,
    colors: ['Xám', 'Xanh dương', 'Xanh lá'],
    images: ['/img/devices/xiaomi-pad-7-pro-256gb.jpg'],
    key_specs: {
      screen: '11.2" 3.2K (3200 x 2136), 3:2, tối đa 144Hz, 800 nit',
      chip: 'Snapdragon 8s Gen 3 (4 nm)',
      ram: '8GB LPDDR5X',
      storage: '256GB UFS 4.0',
      camera: 'Sau 50MP; trước 32MP',
      battery: '8850 mAh (typ), sạc HyperCharge 67W',
    },
    specifications: {
      category_slug: 'tablets',
      availability: {
        status: 'Listed on mi.com/vn; official warranty 18 months (per the specification page)',
      },
      design: {
        dimensions: '251.22 x 173.42 x 6.18 mm',
        weight_g: 500,
        materials: 'Thân máy nguyên khối bằng hợp kim nhôm',
        biometrics: 'Cảm biến vân tay cạnh bên',
        colors: ['Xám', 'Xanh dương', 'Xanh lá'],
      },
      display: {
        size_inch: 11.2,
        type: '3.2K, tỉ lệ 3:2, 68 tỷ màu, 12-bit, DCI-P3, HDR10, Dolby Vision, độ sáng cực đại 800 nit',
        resolution: '3200 x 2136 pixels',
        refresh_rate_hz: 144,
        ppi: 345,
        features:
          'Tốc độ làm mới thích ứng tối đa 144Hz, touch sampling tối đa 360Hz (240Hz với bút), Original Color PRO, Sunlight mode, HDR thích ứng, công nghệ cảm ứng ướt, siêu phân giải 10X, chế độ đọc sách, DC dimming, 4096 mức độ sáng',
      },
      hardware: {
        chipset: 'Snapdragon 8s Gen 3 Mobile Platform (4 nm)',
        cpu: '8 nhân, tốc độ tối đa 3.0GHz',
        gpu: 'Adreno GPU; công nghệ AI của Qualcomm; RAM LPDDR5X, bộ nhớ UFS 4.0 (phiên bản 128GB dùng UFS 3.1)',
        ram_gb: 8,
        storage_gb: 256,
        os: 'Xiaomi HyperOS 2',
      },
      battery: {
        capacity_mah: 8850,
        type: '8850 mAh (typical)',
        charging:
          'HyperCharge 67W (100% trong 79 phút), USB Type-C, QC3+ / QC3.0 / QC2.0 / PD3.0 / PD2.0 / MI FC2.0, chipset quản lý pin Xiaomi Surge G1',
        fast_charging_w: 67,
      },
      camera: {
        rear_setup: 'Single camera 50MP',
        main_camera: '50 MP, JN1, 1/2.76", f/1.8, điểm ảnh 0.64µm 4-in-1, PDAF',
        front_camera: '32 MP, 1/3.6", f/2.2, điểm ảnh 0.61µm 4-in-1; video 1080p 30fps, 720p 30fps',
        video_recording: '4K 30/60fps; 1080p 30/60fps; 720p 30fps',
      },
      connectivity: {
        wlan: 'Wi-Fi 7 (có thể khác theo khu vực), MLO 5GHz + 2.4GHz, 2x2 MIMO, 8x8 Sounding cho MU-MIMO, Wi-Fi Direct, Miracast, IPv6',
        usb: 'USB Type-C, USB 3.2 Gen 1 (5Gbps)',
        nfc: true,
        sensors:
          'Gia tốc kế, con quay hồi chuyển, cảm biến ánh sáng môi trường trước (nhiệt độ màu) và sau, cảm biến nhấp nháy, cảm biến Hall, cảm biến vân tay cạnh bên, cảm biến từ tính, cảm biến tiệm cận, đèn LED RGB, điều khiển từ xa hồng ngoại',
        other: 'Codec Bluetooth AAC / LDAC / LHDC 5.0 / LC3 / Auracast',
      },
      cellular: {},
      multimedia: {
        loudspeaker: 'Hệ thống 4 loa',
        audio_features: 'Dolby Atmos, tăng 200% âm lượng (16 mức so với 15 mức)',
      },
      regulatory: {
        certifications:
          'TÜV Rheinland: Low Blue Light (Hardware Solution), Flicker Free, Circadian Friendly (display, per mi.com/vn)',
      },
    },
    sources: {
      availability: MI_VN_PAD_7_PRO_SPECS,
      design: MI_VN_PAD_7_PRO_SPECS,
      'design.materials': MI_VN_PAD_7_PRO,
      display: MI_VN_PAD_7_PRO_SPECS,
      'display.type': MI_VN_PAD_7_PRO,
      'display.features': MI_VN_PAD_7_PRO,
      hardware: MI_VN_PAD_7_PRO_SPECS,
      battery: MI_VN_PAD_7_PRO_SPECS,
      'battery.charging': MI_VN_PAD_7_PRO,
      camera: MI_VN_PAD_7_PRO_SPECS,
      connectivity: MI_VN_PAD_7_PRO_SPECS,
      'connectivity.nfc': MI_VN_PAD_7_PRO,
      cellular: MI_VN_PAD_7_PRO_SPECS,
      multimedia: MI_VN_PAD_7_PRO,
      regulatory: MI_VN_PAD_7_PRO_SPECS,
    },
    aliases: [
      'Xiaomi Pad 7 Pro 8GB/256GB',
      'Máy tính bảng Xiaomi Pad 7 Pro 256GB',
      'Xiaomi Pad 7 Pro 11.2 inch 8GB 256GB Chính hãng',
    ],
    retract_spec_fields: [
      'availability.announced',
      'availability.prices_msrp',
      'design.keys',
      'design.resistance',
      'display.protection',
      'hardware.storage_expansion',
      'battery.reverse_charging',
      'camera.second_camera',
      'camera.flash',
      'cellular.sim_type',
      'cellular.technology',
      'connectivity.bluetooth',
      'regulatory.sar_body',
    ],
  },
  {
    categorySlug: 'tablets',
    brand: 'Xiaomi',
    model: 'Pad 6S Pro',
    variant_name: '256GB',
    model_key: 'xiaomi:pad-6s-pro:256gb',
    name: 'Xiaomi Pad 6S Pro 12.4 256GB',
    slug: 'xiaomi-pad-6s-pro-256gb',
    description:
      'Xiaomi Pad 6S Pro 12.4 8GB/256GB: màn hình LCD 12.4 inch 3K (3048 x 2032) tỉ lệ 3:2 tần số quét 144Hz AdaptiveSync, chip Snapdragon 8 Gen 2 (4 nm), 6 loa hỗ trợ Dolby Atmos, camera sau 50MP và camera trước 32MP, pin 10000 mAh (typ) sạc nhanh HyperCharge 120W, Wi-Fi 7.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 12.4,
    battery_mah: 10000,
    has_5g: false,
    colors: ['Xám Graphite'],
    images: [
      'https://i02.appmifile.com/726_operatorx_operatorx_opx/18/11/2024/472ce7ec2c5869976e27c72ee78a52e0.png',
    ],
    key_specs: {
      screen: '12.4" 3K (3048 x 2032), 3:2, 144Hz, 900 nit (HBM)',
      chip: 'Snapdragon 8 Gen 2 (4 nm)',
      ram: '8GB LPDDR5X',
      storage: '256GB UFS 4.0',
      camera: 'Sau 50MP + 2MP; trước 32MP',
      battery: '10000 mAh (typ), sạc HyperCharge 120W',
    },
    specifications: {
      category_slug: 'tablets',
      availability: {
        status: 'Listed on mi.com/global (Xiaomi Pad 6S Pro 12.4)',
      },
      design: {
        dimensions: '278.70 x 191.58 x 6.26 mm',
        weight_g: 590,
        materials: 'Thân máy kim loại',
        biometrics: 'Cảm biến vân tay',
        colors: ['Xám Graphite'],
      },
      display: {
        size_inch: 12.4,
        type: 'LCD, tỉ lệ 3:2, 68.7 tỷ màu, 12-bit, DCI-P3, HDR10, Dolby Vision, 700 nit (typ), 900 nit (HBM), tỉ lệ tương phản 1400:1',
        resolution: '3048 x 2032 pixels',
        refresh_rate_hz: 144,
        ppi: 294,
        features:
          'AdaptiveSync 30/48/50/60/90/120/144Hz, touch sampling tối đa 360Hz, tỉ lệ màn hình trên thân máy 88.5%, Original Color Pro, 4096 mức độ sáng, DC dimming, chế độ đọc sách thích ứng, màu sắc thích ứng, bù động',
      },
      hardware: {
        chipset: 'Snapdragon 8 Gen 2 Mobile Platform (4 nm)',
        cpu: '8 nhân',
        gpu: 'RAM LPDDR5X, bộ nhớ UFS 4.0',
        ram_gb: 8,
        storage_gb: 256,
        os: 'Xiaomi HyperOS (Android U)',
      },
      battery: {
        capacity_mah: 10000,
        type: '10000 mAh (typical), 9800 mAh (minimum)',
        charging: 'HyperCharge 120W (100% trong 35 phút), USB Type-C',
        fast_charging_w: 120,
      },
      camera: {
        rear_setup: 'Camera kép (chính 50MP + cảm biến chiều sâu 2MP)',
        main_camera: '50 MP, JN1, 1/2.76", f/1.8, điểm ảnh 0.64µm 4-in-1',
        second_camera: '2 MP chiều sâu, OV02B1B, 1/5", f/2.4, điểm ảnh 1.75µm',
        front_camera:
          '32 MP, OV32D, f/2.2, điểm ảnh 0.61µm 4-in-1, FocusFrame; video 1080p 30fps, 720p 30fps',
        video_recording: '4K 60/30fps; 1080p 60/30fps; 720p 30fps',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 7, 802.11 a/b/g/n/ac/ax, 2.4GHz và 5GHz, 2x2 MIMO, 8x8 Sounding cho MU-MIMO, Wi-Fi Direct, Miracast, DBS 2.4GHz + 5GHz, HBS 5GHz + 5GHz, IPv6',
        usb: 'USB Type-C, USB 3.2 Gen 1 (5Gbps)',
        nfc: true,
        sensors:
          'G-sensor, con quay hồi chuyển, cảm biến ánh sáng, cảm biến tiệm cận, la bàn điện tử, cảm biến vân tay, cảm biến Hall, cảm biến nhấp nháy, cảm biến nhiệt độ màu',
        other: 'Dual-Bluetooth; codec AAC / LDAC / LHDC 5.0 / LC3 / Auracast',
      },
      cellular: {},
      multimedia: {
        loudspeaker: '6 loa',
        audio_features: 'Dolby Atmos',
      },
      regulatory: {
        certifications:
          'TÜV Rheinland: Low Blue Light (Hardware Solution), Flicker Free, Circadian Friendly (display, per mi.com/global)',
      },
    },
    sources: {
      availability: MI_GLOBAL_PAD_6S_PRO,
      design: MI_GLOBAL_PAD_6S_PRO_SPECS,
      'design.materials': MI_GLOBAL_PAD_6S_PRO,
      display: MI_GLOBAL_PAD_6S_PRO_SPECS,
      'display.type': MI_GLOBAL_PAD_6S_PRO,
      hardware: MI_GLOBAL_PAD_6S_PRO_SPECS,
      'hardware.chipset': MI_GLOBAL_PAD_6S_PRO,
      'hardware.cpu': MI_GLOBAL_PAD_6S_PRO,
      battery: MI_GLOBAL_PAD_6S_PRO_SPECS,
      camera: MI_GLOBAL_PAD_6S_PRO_SPECS,
      'camera.front_camera': MI_GLOBAL_PAD_6S_PRO,
      connectivity: MI_GLOBAL_PAD_6S_PRO_SPECS,
      cellular: MI_GLOBAL_PAD_6S_PRO_SPECS,
      multimedia: MI_GLOBAL_PAD_6S_PRO,
      regulatory: MI_GLOBAL_PAD_6S_PRO_SPECS,
    },
    aliases: [
      'Xiaomi Pad 6S Pro 12.4 8GB/256GB',
      'Máy tính bảng Xiaomi Pad 6S Pro 12.4 inch 256GB',
      'Xiaomi Pad 6S Pro 8GB 256GB Chính hãng',
    ],
    retract_spec_fields: [
      'availability.announced',
      'availability.prices_msrp',
      'design.build',
      'design.resistance',
      'design.keys',
      'display.protection',
      'hardware.storage_expansion',
      'battery.reverse_charging',
      'camera.flash',
      'cellular.sim_type',
      'cellular.technology',
      'cellular.volte',
      'cellular.vowifi',
      'connectivity.location',
      'regulatory.fcc_approval',
      'regulatory.sar_body',
    ],
  },
];
