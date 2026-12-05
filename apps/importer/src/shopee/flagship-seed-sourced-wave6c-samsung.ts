import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

const SAMSUNG_A55_256GB =
  'https://www.samsung.com/levant/smartphones/galaxy-a/galaxy-a55-5g-awesome-navy-256gb-sm-a556ezkwmea/';

/**
 * Sourced seed for the Samsung Galaxy A55 5G 256GB (DOS/Rate#2646, wave 6c), replacing the
 * hand-written seed of the same key. Researched on 2026-12-04 from Samsung's own product page
 * for the 8GB/256GB SM-A556E model (samsung.com/levant), read in the browser pane: its
 * specification list and its feature text. samsung.com/vn no longer carries a page for the
 * A55 (the Vietnam product URL opens the A56), and the Singapore page redirects to the series
 * page; the UK business page and the Levant one agree on every shared value.
 *
 * Spec-only: no listing, price, merchant or review; `images` is the hand seed's single image,
 * unchanged. Colours are the page's four (Awesome Iceblue, Lilac, Lemon, Navy), not the hand
 * seed's Vietnamese names.
 *
 * Left out because the page does not state them (and retracted from the old hand seed): the
 * chipset name and GPU (the page gives "Octa-Core 2.75GHz, 2GHz" only), the announcement
 * date and the MSRP, the build and key-island notes, the display's HDR10+ and always-on
 * claims and its pixel density, the sale status and the retail MSRP, VoLTE and VoWiFi, the LTE category, Dolby Atmos, FCC ID and
 * SAR, and the front glass versus back glass split.
 */
export const SOURCED_SEEDS_WAVE6C_SAMSUNG: FlagshipDeviceSeed[] = [
  {
    categorySlug: 'smartphones',
    brand: 'Samsung',
    model: 'Galaxy A55',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-a55:256gb',
    name: 'Samsung Galaxy A55 256GB',
    slug: 'samsung-galaxy-a55-256gb',
    description:
      'Samsung Galaxy A55 5G 8GB/256GB: màn hình Super AMOLED 6.6 inch FHD+ 120Hz, vi xử lý 8 nhân (2.75GHz, 2GHz), 3 camera sau 50MP + 12MP + 5MP có chống rung OIS, camera trước 32MP, pin 5000 mAh sạc nhanh 25W, kháng nước và bụi IP67, khung kim loại và kính Corning Gorilla Glass Victus+.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.6,
    battery_mah: 5000,
    has_5g: true,
    colors: ['Awesome Iceblue', 'Awesome Lilac', 'Awesome Lemon', 'Awesome Navy'],
    images: [
      'https://images.samsung.com/is/image/samsung/p6pim/vn/sm-a556elbgxxv/gallery/vn-galaxy-a55-5g-sm-a556-sm-a556elbgxxv-thumb-540150082',
    ],
    key_specs: {
      screen: '6.6" Super AMOLED FHD+ (1080 x 2340), 120Hz',
      chip: 'Vi xử lý 8 nhân (2.75GHz, 2GHz)',
      camera: '50MP OIS + 12MP + 5MP; trước 32MP',
      battery: '5000 mAh (typ), sạc nhanh 25W',
      storage: '256GB',
      ram: '8GB',
    },
    specifications: {
      category_slug: 'smartphones',
      availability: {
        status:
          'Có trang sản phẩm trên samsung.com/levant (SM-A556E, 8GB/256GB); phiên bản bộ nhớ 128GB hoặc 256GB, màu sắc tùy theo quốc gia, khu vực hoặc nhà mạng',
      },
      design: {
        dimensions: '161.1 x 77.4 x 8.2 mm',
        weight_g: 213,
        materials:
          'Khung kim loại thiết kế phẳng, kính Corning Gorilla Glass Victus+ (mặt kính chịu va đập)',
        resistance:
          'IP67 (IEC 60529: ngâm nước ngọt tới 1 m trong 30 phút), chống tia nước IPX4 (10 lít mỗi phút trong 5 phút)',
        colors: ['Awesome Iceblue', 'Awesome Lilac', 'Awesome Lemon', 'Awesome Navy'],
      },
      display: {
        size_inch: 6.6,
        type: 'Super AMOLED, 16 triệu màu, độ sáng 1000 nit (HBM)',
        resolution: 'FHD+ 1080 x 2340 pixels',
        refresh_rate_hz: 120,
        protection: 'Corning Gorilla Glass Victus+',
        features:
          'Tốc độ làm tươi thích ứng tới 120Hz, Vision Booster tối ưu màu sắc và độ tương phản dưới nắng',
      },
      hardware: {
        cpu: '8 nhân, 2.75GHz và 2GHz',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'Thẻ nhớ microSD tối đa 1TB (khe dùng chung SIM hoặc microSD)',
        os: 'Android, giao diện One UI; tối đa 4 thế hệ nâng cấp hệ điều hành và 5 năm cập nhật bảo mật',
      },
      battery: {
        capacity_mah: 5000,
        type: '5000 mAh (typ), không tháo rời',
        charging: 'Sạc nhanh Super Fast Charging 25W (củ sạc bán riêng)',
        fast_charging_w: 25,
      },
      camera: {
        rear_setup: 'Triple Camera (50MP, 12MP, 5MP)',
        main_camera: '50 MP, f/1.8, lấy nét tự động, chống rung OIS (camera góc rộng pixel lớn)',
        second_camera: '12 MP, f/2.2',
        third_camera: '5 MP, f/2.4',
        front_camera: '32 MP, f/2.2',
        flash: 'Đèn flash LED camera sau',
        video_recording:
          'UHD 4K (3840 x 2160) 30fps, Super HDR, chống rung OIS và VDIS; quay chậm 240fps ở HD; zoom kỹ thuật số tới 10x',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11 a/b/g/n/ac/ax 2.4GHz + 5GHz, HE80, MIMO, 1024-QAM, Wi-Fi Direct',
        usb: 'USB Type-C 2.0',
        nfc: true,
        location: 'GPS, Glonass, Beidou, Galileo, QZSS',
        sensors:
          'Gia tốc kế, cảm biến vân tay, con quay hồi chuyển, la bàn (từ trường), cảm biến Hall, cảm biến ánh sáng, cảm biến tiệm cận ảo',
        other: 'Samsung Knox Vault',
      },
      cellular: {
        has_5g: true,
        bands_5g: 'N1/3/5/7/8/26/28/66 (FDD), N40/41/77/78 (TDD)',
        bands_4g: 'FDD B1/2/3/4/5/7/8/12/13/17/20/25/26/28/66; TDD B38/40/41',
        bands_3g: 'B1(2100), B2(1900), B4(AWS), B5(850), B8(900)',
        bands_2g: 'GSM850, GSM900, DCS1800, PCS1900',
        technology: 'GSM / WCDMA / LTE / 5G Sub6',
        sim_type: 'Hai SIM (Nano-SIM + Nano-SIM hoặc eSIM)',
      },
      multimedia: {
        loudspeaker: 'Hỗ trợ âm thanh nổi (stereo)',
        headphone_jack_35mm: false,
        audio_features:
          'Phát audio MP3, M4A, AAC, OGG, WAV, AMR, FLAC; phát video MP4, M4V, 3GP, AVI, FLV, MKV, WEBM tới 4K 30fps',
      },
      regulatory: {
        certifications: 'Chứng nhận Eye Care của SGS cho màn hình (giảm tác hại của ánh sáng xanh)',
      },
    },
    sources: {
      availability: SAMSUNG_A55_256GB,
      design: SAMSUNG_A55_256GB,
      display: SAMSUNG_A55_256GB,
      hardware: SAMSUNG_A55_256GB,
      battery: SAMSUNG_A55_256GB,
      camera: SAMSUNG_A55_256GB,
      connectivity: SAMSUNG_A55_256GB,
      cellular: SAMSUNG_A55_256GB,
      multimedia: SAMSUNG_A55_256GB,
      regulatory: SAMSUNG_A55_256GB,
    },
    aliases: [
      'Samsung Galaxy A55 5G 8GB/256GB',
      'Điện thoại Samsung Galaxy A55 5G 256GB',
      'Samsung Galaxy A55 5G 256GB Chính hãng',
    ],
    retract_spec_fields: [
      'availability.announced',
      'availability.prices_msrp',
      'design.build',
      'design.keys',
      'design.biometrics',
      'display.ppi',
      'hardware.chipset',
      'hardware.gpu',
      'battery.reverse_charging',
      'cellular.data_speed',
      'cellular.volte',
      'cellular.vowifi',
      'regulatory.fcc_approval',
      'regulatory.sar_head',
      'regulatory.sar_body',
    ],
  },
];
