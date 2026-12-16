import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * Wave 7 sourced seeds (Refs DOS/Rate-Services#1772):
 * - All 8 missing Vietnam pilot benchmark SKUs plus 4 closely priced sibling variants so
 *   distinct models and storage/connectivity tiers never mix on one master:
 *   1. Apple AirPods 4 (`apple:airpods-4:unknown`)
 *   2. Apple AirPods 4 ANC (`apple:airpods-4-anc:unknown`)
 *   3. Garmin Forerunner 165 (`garmin:forerunner-165:unknown`)
 *   4. Garmin Forerunner 165 Music (`garmin:forerunner-165-music:4gb`)
 *   5. Xiaomi Redmi Note 14 128GB (`xiaomi:redmi-note-14:128gb`)
 *   6. Xiaomi Redmi Note 14 256GB (`xiaomi:redmi-note-14:256gb`)
 *   7. Xiaomi Redmi Note 14 5G 256GB (`xiaomi:redmi-note-14-5g:256gb`)
 *   8. Xiaomi Redmi Note 15 Pro 5G 256GB (`xiaomi:redmi-note-15-pro-5g:256gb`)
 *   9. Xiaomi Redmi Note 15 Pro 256GB (`xiaomi:redmi-note-15-pro:256gb`)
 *   10. ASUS Vivobook S14 S3407VA-LY147W (`asus:vivobook-s14-s3407va-ly147w:512gb`)
 *   11. Acer Gaming Aspire 7 A715-59G-53RH (`acer:aspire-7-a715-59g-53rh:512gb`)
 *   12. Lenovo LOQ 15IRH11E 83Y9003VVN (`lenovo:loq-15irh11e-83y9003vvn:512gb`)
 * - 13 popular, currently stocked Vietnam Windows laptops across ASUS, Acer, Lenovo, HP, Dell
 *   and MSI (`asus:vivobook-15-x1504va-nj070w:512gb`, `asus:zenbook-14-ux3405ca-pz188ws:1024gb`,
 *   `asus:tuf-gaming-a15-fa507nur-lp101w:512gb`, `asus:tuf-gaming-f16-fx607vu-rl045w:512gb`,
 *   `acer:aspire-lite-16-al16-51p-55n7:512gb`, `acer:nitro-v-15-anv15-51-76b9:512gb`,
 *   `lenovo:ideapad-slim-3-15iah8-83er000evn:512gb`, `lenovo:thinkbook-14-g6-irl-21kg00bqvn:512gb`,
 *   `lenovo:loq-15arp9-83jc007hvn:512gb`, `hp:omnibook-7-14-fr0033tu:512gb`,
 *   `hp:victus-15-fa2731tx:512gb`, `dell:inspiron-15-3530-n5i5407w1:512gb`,
 *   `msi:modern-15-b12mo-628vn:512gb`).
 *
 * Spec-only: no listing, price, merchant or review. Every populated spec group is cited in
 * `sources` with an official manufacturer `https://` URL verified on 2026-12-16. Values not
 * stated on the official pages (RAM where a storage tier ships in multiple RAM sizes, Bluetooth
 * version on Garmin Forerunner 165 / Dell Inspiron 15 3530, laptop/earbud/watch mAh, retail MSRP)
 * are omitted rather than guessed.
 */

const AP4_EN = 'https://support.apple.com/en-us/121203';
const AP4_VI = 'https://support.apple.com/vi-vn/121203';
const AP4_ANC_EN = 'https://support.apple.com/en-us/121204';
const AP4_ANC_VI = 'https://support.apple.com/vi-vn/121204';
const AP4_NEWS =
  'https://www.apple.com/newsroom/2024/09/apple-introduces-airpods-4-and-a-hearing-health-experience-with-airpods-pro-2/';

const GARMIN_165_VN = 'https://www.garmin.com/vi-VN/p/1055469/';
const GARMIN_165_MUSIC_VN = 'https://www.garmin.com/vi-VN/p/1611937/';
const GARMIN_165_SPEC_MANUAL =
  'https://www8.garmin.com/manuals/webhelp/GUID-607F08F6-33FC-40BF-9727-84E54043D82D/EN-US/GUID-DF260354-8DA9-4665-9147-BAD155A08C20.html';
const GARMIN_165_BATTERY_MANUAL =
  'https://www8.garmin.com/manuals/webhelp/GUID-607F08F6-33FC-40BF-9727-84E54043D82D/EN-US/GUID-14A987C8-260E-4D95-828B-E4B9A40896FA.html';

const MI_VN_NOTE_14 = 'https://www.mi.com/vn/product/redmi-note-14/specs/';
const MI_VN_NOTE_14_5G = 'https://www.mi.com/vn/product/redmi-note-14-5g/specs/';
const MI_VN_NOTE_15_PRO_5G = 'https://www.mi.com/vn/product/redmi-note-15-pro-5g/specs/';
const MI_VN_NOTE_15_PRO = 'https://www.mi.com/vn/product/redmi-note-15-pro/specs/';

const ASUS_S14_S3407 =
  'https://www.asus.com/vn/laptops/for-home/vivobook/asus-vivobook-s14-s3407/techspec/';
const ASUS_V15_X1504 =
  'https://www.asus.com/vn/laptops/for-home/vivobook/asus-vivobook-15-x1504/techspec/';
const ASUS_ZEN14_UX3405 =
  'https://www.asus.com/vn/laptops/for-home/zenbook/asus-zenbook-14-oled-ux3405/techspec/';
const ASUS_TUF_A15_FA507 =
  'https://www.asus.com/vn/laptops/for-gaming/tuf-gaming/asus-tuf-gaming-a15-2023/techspec/';
const ASUS_TUF_F16_FX607 =
  'https://www.asus.com/laptops/for-gaming/tuf-gaming/asus-tuf-gaming-f16-2024/techspec/';

const ACER_ASPIRE7_A715 =
  'https://store.acer.com/vi-vn/laptop-acer-gaming-aspire-7-a715-59g-53rh';
const ACER_ASPIRELITE16_AL16 = 'https://store.acer.com/vi-vn/aspire-lite-16-al16-51p-55n7';
const ACER_NITROV15_ANV15 =
  'https://store.acer.com/vi-vn/laptop-gaming-acer-nitro-propanel-anv15-51-76b9';

const LENOVO_LOQ_15IRH11E =
  'https://psref.lenovo.com/Detail/LOQ/LOQ_15IRH11E?M=83Y9003VVN';
const LENOVO_LOQ_15IRH11E_PDF =
  'https://psref.lenovo.com/syspool/Sys/PDF/LOQ/LOQ_15IRH11E/LOQ_15IRH11E_Spec.pdf';
const LENOVO_SLIM3_15IAH8 =
  'https://psref.lenovo.com/Detail/IdeaPad/IdeaPad_Slim_3_15IAH8?M=83ER000EVN';
const LENOVO_SLIM3_15IAH8_PDF =
  'https://psref.lenovo.com/syspool/Sys/PDF/IdeaPad/IdeaPad_Slim_3_15IAH8/IdeaPad_Slim_3_15IAH8_Spec.pdf';
const LENOVO_TB14_G6_IRL =
  'https://psref.lenovo.com/Detail/ThinkBook/ThinkBook_14_G6_IRL?M=21KG00BQVN';
const LENOVO_TB14_G6_IRL_PDF =
  'https://psref.lenovo.com/syspool/Sys/PDF/ThinkBook/ThinkBook_14_G6_IRL/ThinkBook_14_G6_IRL_Spec.pdf';
const LENOVO_LOQ_15ARP9 =
  'https://psref.lenovo.com/Detail/LOQ/LOQ_15ARP9?M=83JC007HVN';
const LENOVO_LOQ_15ARP9_PDF =
  'https://psref.lenovo.com/syspool/Sys/PDF/LOQ/LOQ_15ARP9/LOQ_15ARP9_Spec.pdf';

const HP_OMNIBOOK7_SPEC =
  'https://www.hp.com/vn-vi/products/laptops/product-details/product-specifications/2103206350';
const HP_OMNIBOOK7_PAGE =
  'https://www.hp.com/vn-vi/products/laptops/product-details/2103206350';
const HP_VICTUS15_SPEC =
  'https://www.hp.com/vn-vi/products/laptops/product-details/product-specifications/2102910871';
const HP_VICTUS15_PAGE =
  'https://www.hp.com/vn-vi/products/laptops/product-details/2102910871';

const DELL_3530_SPEC =
  'https://www.dell.com/support/manuals/en-us/inspiron-15-3530-laptop/inspiron_3530_rpl_om/specifications-of-inspiron-15-3530?guid=guid-7c9f07ce-626e-44ca-be3a-a1fb036413f9&lang=en-us';
const DELL_3530_WIRELESS =
  'https://www.dell.com/support/manuals/en-us/inspiron-15-3530-laptop/inspiron_3530_rpl_om/wireless-module?guid=guid-17e9c29d-abc5-44bd-95ce-79e58b869635&lang=en-us';

const MSI_MODERN15_SPEC =
  'https://www.msi.com/Business-Productivity/Modern-15-B12X/Specification';

const CAMERA_FIELDS = [
  'rear_setup',
  'main_camera',
  'second_camera',
  'third_camera',
  'fourth_camera',
  'flash',
  'video_recording',
  'front_camera',
].map(field => `camera.${field}`);

const CELLULAR_FIELDS = [
  'has_5g',
  'bands_5g',
  'bands_3g',
  'bands_2g',
  'data_speed',
  'sim_type',
  'volte',
  'vowifi',
].map(field => `cellular.${field}`);

const UNSOURCED_REGULATORY = ['fcc_approval', 'sar_head', 'sar_body', 'sar_simultaneous'].map(
  field => `regulatory.${field}`
);

const EARBUD_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  'cellular.technology',
  'cellular.bands_4g',
  ...UNSOURCED_REGULATORY,
  ...['size_inch', 'type', 'resolution', 'refresh_rate_hz', 'ppi', 'protection', 'features'].map(
    field => `display.${field}`
  ),
  ...['cpu', 'gpu', 'ram_gb', 'storage_gb', 'storage_expansion', 'os'].map(
    field => `hardware.${field}`
  ),
  'availability.prices_msrp',
  'design.biometrics',
  'connectivity.wlan',
  'connectivity.location',
  'connectivity.nfc',
  'multimedia.headphone_jack_35mm',
  'battery.capacity_mah',
  'battery.fast_charging_w',
  'battery.reverse_charging',
  'key_specs.screen',
  'key_specs.camera',
  'key_specs.storage',
  'key_specs.ram',
];

const WATCH_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  'cellular.technology',
  'cellular.bands_4g',
  'availability.prices_msrp',
  'hardware.ram_gb',
  'hardware.gpu',
  'hardware.storage_expansion',
  'battery.capacity_mah',
  'key_specs.camera',
  'key_specs.ram',
];

export const SOURCED_SEEDS_WAVE7_PILOT_LAPTOPS: FlagshipDeviceSeed[] = [
  // ---------------------------------------------------------------------------
  // 1-2. Apple AirPods 4 & Apple AirPods 4 ANC
  // ---------------------------------------------------------------------------
  {
    categorySlug: 'earbuds',
    brand: 'Apple',
    model: 'AirPods 4',
    variant_name: 'Tiêu chuẩn',
    model_key: 'apple:airpods-4:unknown',
    name: 'Apple AirPods 4',
    slug: 'apple-airpods-4',
    description:
      'Tai nghe Apple AirPods 4 kèm hộp sạc USB-C: chip tai nghe Apple H2, âm thanh không gian cá nhân hóa kèm theo dõi chuyển động đầu, tách lời nói Voice Isolation, Bluetooth 5.3, kháng bụi mồ hôi và nước chuẩn IP54, nghe đến 5 giờ mỗi lần sạc và đến 30 giờ khi kèm hộp sạc.',
    ram_gb: null,
    storage_gb: null,
    screen_size_inch: null,
    battery_mah: null,
    has_5g: false,
    colors: [],
    images: [
      'https://cdsassets.apple.com/live/7WUAS350/images/tech-specs/121203-airpods-4.png',
    ],
    specifications: {
      category_slug: 'earbuds',
      availability: {
        announced: '2024, September 9',
        status: 'Available from 2024, September 20',
      },
      design: {
        dimensions:
          'Each earbud 30.2 x 18.3 x 18.1 mm (height x width x depth); Charging Case (USB-C) 46.2 x 50.1 x 21.2 mm',
        weight_g: 4.3,
        materials:
          '100% recycled rare earth elements in all magnets; 100% recycled tin and gold in multiple printed circuit boards',
        build: 'Earbud weight 4.3 g each; Charging Case (USB-C) 32.3 g',
        resistance: 'Dust, sweat and water resistant (IP54), earbuds and charging case',
        keys: 'Force sensor on stem: press once to play/pause or answer/mute, twice to end call or skip forward, three times to skip back, press and hold for Siri',
      },
      hardware: {
        chipset: 'Apple H2 headphone chip',
      },
      battery: {
        type: 'Up to 5 hours of listening time on a single charge; up to 30 hours of listening time with Charging Case (USB-C)',
        charging:
          'Charging Case works with USB-C connector; 5 minutes in the case provides around 1 hour of listening time (USB-C charge cable sold separately)',
      },
      connectivity: {
        bluetooth: '5.3',
        usb: 'USB-C (Charging Case)',
        sensors:
          'Dual beamforming microphones, inward-facing microphone, optical in-ear sensor, motion-detecting accelerometer, speech-detecting accelerometer, force sensor',
      },
      multimedia: {
        loudspeaker: 'Custom high-excursion Apple driver, custom high dynamic range amplifier',
        audio_features:
          'Voice Isolation, Personalized Spatial Audio with dynamic head tracking, Adaptive EQ, vent system for pressure equalization',
      },
      regulatory: {
        certifications:
          'IP54 dust, sweat and water resistance per IEC 60529 (tested under controlled laboratory conditions); U.S. Department of Energy battery charger requirements',
      },
    },
    key_specs: {
      chip: 'Apple H2',
      battery: 'Up to 5 h (30 h with USB-C case), IP54',
    },
    sources: {
      availability: AP4_NEWS,
      'availability.announced': AP4_NEWS,
      'availability.status': AP4_NEWS,
      design: AP4_EN,
      'design.dimensions': AP4_VI,
      hardware: AP4_EN,
      battery: AP4_EN,
      connectivity: AP4_EN,
      multimedia: AP4_EN,
      regulatory: AP4_EN,
      'regulatory.certifications': AP4_EN,
    },
    aliases: [
      'Tai nghe Bluetooth Apple AirPods 4',
      'Apple AirPods 4 MXP63VN/A',
      'Tai nghe Apple AirPods 4 USB-C không chống ồn',
    ],
    retract_spec_fields: EARBUD_RETRACTIONS,
  },
  {
    categorySlug: 'earbuds',
    brand: 'Apple',
    model: 'AirPods 4 ANC',
    variant_name: 'Tiêu chuẩn',
    model_key: 'apple:airpods-4-anc:unknown',
    name: 'Apple AirPods 4 ANC',
    slug: 'apple-airpods-4-anc',
    description:
      'Tai nghe Apple AirPods 4 bản Chống ồn Chủ động (Active Noise Cancellation): chip Apple H2, chống ồn chủ động, Adaptive Audio, chế độ Xuyên âm và Nhận biết cuộc hội thoại, hộp sạc không dây USB-C tích hợp loa Find My (tương thích sạc Apple Watch và chuẩn Qi), Bluetooth 5.3, chuẩn IP54.',
    ram_gb: null,
    storage_gb: null,
    screen_size_inch: null,
    battery_mah: null,
    has_5g: false,
    colors: [],
    images: [
      'https://cdsassets.apple.com/live/7WUAS350/images/tech-specs/121204-airpods-4-anc.png',
    ],
    specifications: {
      category_slug: 'earbuds',
      availability: {
        announced: '2024, September 9',
        status: 'Available from 2024, September 20',
      },
      design: {
        dimensions:
          'Each earbud 30.2 x 18.3 x 18.1 mm (height x width x depth); Charging Case (USB-C) with speaker 46.2 x 50.1 x 21.2 mm',
        weight_g: 4.3,
        materials:
          '100% recycled rare earth elements in all magnets; 100% recycled tin and gold in multiple printed circuit boards',
        build: 'Earbud weight 4.3 g each; Charging Case (USB-C) with speaker for Find My 34.7 g',
        resistance: 'Dust, sweat and water resistant (IP54), earbuds and charging case',
        keys: 'Force sensor on stem: press once to play/pause or answer/mute, twice to end call or skip forward, three times to skip back, press and hold for Siri or noise control',
      },
      hardware: {
        chipset: 'Apple H2 headphone chip',
      },
      battery: {
        type: 'Up to 4 hours listening on a single charge with ANC enabled (up to 5 hours with noise control off); up to 20 hours with case and ANC enabled (up to 30 hours with noise control off)',
        charging:
          'Charging Case works with USB-C connector, Apple Watch charger or Qi-certified chargers; 5 minutes in the case provides around 1 hour of listening time',
      },
      connectivity: {
        bluetooth: '5.3',
        usb: 'USB-C, Apple Watch wireless charger and Qi wireless charging (Charging Case)',
        sensors:
          'Dual beamforming microphones, inward-facing microphone, optical in-ear sensor, motion-detecting accelerometer, speech-detecting accelerometer, force sensor',
      },
      multimedia: {
        loudspeaker:
          'Custom high-excursion Apple driver, custom high dynamic range amplifier; built-in case speaker for Find My proximity view',
        audio_features:
          'Active Noise Cancellation, Adaptive Audio, Transparency mode, Conversation Awareness, Voice Isolation, Personalized Spatial Audio with dynamic head tracking, Adaptive EQ',
      },
      regulatory: {
        certifications:
          'IP54 dust, sweat and water resistance per IEC 60529 (tested under controlled laboratory conditions); U.S. Department of Energy battery charger requirements',
      },
    },
    key_specs: {
      chip: 'Apple H2',
      battery: 'Up to 4 h ANC / 5 h off (20 h / 30 h with wireless USB-C case), IP54',
    },
    sources: {
      availability: AP4_NEWS,
      'availability.announced': AP4_NEWS,
      'availability.status': AP4_NEWS,
      design: AP4_ANC_EN,
      'design.dimensions': AP4_ANC_VI,
      hardware: AP4_ANC_EN,
      battery: AP4_ANC_EN,
      connectivity: AP4_ANC_EN,
      multimedia: AP4_ANC_EN,
      regulatory: AP4_ANC_EN,
      'regulatory.certifications': AP4_ANC_EN,
    },
    aliases: [
      'Tai nghe Bluetooth Apple AirPods 4 chống ồn chủ động',
      'Apple AirPods 4 with Active Noise Cancellation',
      'Apple AirPods 4 ANC MXP93VN/A',
    ],
    retract_spec_fields: EARBUD_RETRACTIONS,
  },

  // ---------------------------------------------------------------------------
  // 3-4. Garmin Forerunner 165 & Garmin Forerunner 165 Music
  // ---------------------------------------------------------------------------
  {
    categorySlug: 'smartwatches',
    brand: 'Garmin',
    model: 'Forerunner 165',
    variant_name: 'Tiêu chuẩn',
    model_key: 'garmin:forerunner-165:unknown',
    name: 'Garmin Forerunner 165',
    slug: 'garmin-forerunner-165',
    description:
      'Đồng hồ chạy bộ GPS Garmin Forerunner 165: màn hình cảm ứng AMOLED 1.2 inch (390 x 390 pixel), vỏ polymer gia cố sợi 43 mm nhẹ 39 g, định vị đa hệ thống GPS/GLONASS/Galileo, cảm biến nhịp tim cổ tay Garmin Elevate và Pulse Ox, pin đến 11 ngày ở chế độ đồng hồ thông minh và đến 19 giờ ở chế độ GPS, kháng nước 5 ATM.',
    ram_gb: null,
    storage_gb: null,
    screen_size_inch: 1.2,
    battery_mah: null,
    has_5g: false,
    colors: ['Black/Slate', 'Mist Gray/Whitestone'],
    images: ['https://res.garmin.com/en/products/010-02863-20/g/cf-lg.jpg'],
    specifications: {
      category_slug: 'smartwatches',
      availability: {
        announced: '2024, February',
        status: 'Listed on Garmin Vietnam (010-02863-20 series)',
      },
      design: {
        dimensions: '43 x 43 x 11.6 mm; fits wrists with a circumference of 126-203 mm',
        weight_g: 39,
        materials:
          'Chemically strengthened glass lens; fiber-reinforced polymer bezel; 20 mm quick release silicone strap',
        resistance: 'Swim, 5 ATM water rating',
        keys: '5 physical buttons with AMOLED touchscreen',
        colors: ['Black/Slate', 'Mist Gray/Whitestone'],
      },
      display: {
        size_inch: 1.2,
        type: 'AMOLED color touchscreen (optional always-on mode)',
        resolution: '390 x 390 pixels (30.4 mm diameter)',
        protection: 'Chemically strengthened glass',
      },
      hardware: {
        os: 'Garmin OS (Garmin Connect iOS and Android compatible)',
      },
      battery: {
        type: 'Rechargeable built-in lithium-ion; smartwatch mode up to 11 days, Battery Saver smartwatch mode up to 20 days, GPS-only GNSS up to 19 hours, All-Systems GNSS up to 17 hours, UltraTrac up to 25 hours',
        charging: 'Garmin proprietary plug charger cable',
      },
      connectivity: {
        usb: 'Garmin proprietary charging/data cable',
        location: 'GPS, GLONASS, Galileo',
        nfc: true,
        sensors:
          'Garmin Elevate wrist heart rate monitor, Pulse Ox blood oxygen saturation monitor, barometric altimeter, compass, accelerometer, thermometer, ambient light sensor',
        other: 'Bluetooth, ANT+, Garmin Pay contactless payments',
      },
      cellular: {},
      multimedia: {
        audio_features: 'Smartphone audio prompts and music playback controls via paired phone',
      },
      regulatory: {
        sar_body: '1.04 W/kg torso, 0.41 W/kg limb (EU SAR, Garmin Owner Manual)',
        certifications: '5 ATM water rating (withstands pressure equivalent to 50 m depth)',
      },
    },
    key_specs: {
      screen: '1.2" AMOLED cảm ứng, 390 x 390 px',
      battery: 'Đến 11 ngày smartwatch / 19 giờ GPS, kháng nước 5 ATM',
    },
    sources: {
      availability: GARMIN_165_VN,
      design: GARMIN_165_VN,
      'design.resistance': GARMIN_165_SPEC_MANUAL,
      display: GARMIN_165_VN,
      hardware: GARMIN_165_VN,
      battery: GARMIN_165_BATTERY_MANUAL,
      'battery.type': GARMIN_165_BATTERY_MANUAL,
      connectivity: GARMIN_165_VN,
      cellular: GARMIN_165_VN,
      multimedia: GARMIN_165_VN,
      regulatory: GARMIN_165_SPEC_MANUAL,
      'regulatory.sar_body': GARMIN_165_SPEC_MANUAL,
      'regulatory.certifications': GARMIN_165_SPEC_MANUAL,
    },
    aliases: [
      'Đồng hồ thông minh Garmin Forerunner 165',
      'Đồng hồ Garmin Forerunner 165 GPS',
      'Smartwatch Garmin Forerunner 165 43mm',
    ],
    retract_spec_fields: WATCH_RETRACTIONS,
  },
  {
    categorySlug: 'smartwatches',
    brand: 'Garmin',
    model: 'Forerunner 165 Music',
    variant_name: '4GB',
    model_key: 'garmin:forerunner-165-music:4gb',
    name: 'Garmin Forerunner 165 Music 4GB',
    slug: 'garmin-forerunner-165-music-4gb',
    description:
      'Đồng hồ chạy bộ GPS Garmin Forerunner 165 Music: màn hình cảm ứng AMOLED 1.2 inch (390 x 390 pixel), bộ nhớ nhạc độc lập 4GB kèm Wi-Fi hỗ trợ tải playlist ngoại tuyến từ Spotify, Deezer hoặc Amazon Music, vỏ 43 mm nhẹ 39 g, định vị GPS/GLONASS/Galileo, pin đến 11 ngày smartwatch / 19 giờ GPS (đến 7 giờ GPS kèm phát nhạc), kháng nước 5 ATM.',
    ram_gb: null,
    storage_gb: 4,
    screen_size_inch: 1.2,
    battery_mah: null,
    has_5g: false,
    colors: ['Black/Slate', 'Mist Gray/Whitestone', 'Turquoise/Aqua', 'Berry/Lilac'],
    images: ['https://res.garmin.com/en/products/010-02863-30/g/cf-lg.jpg'],
    specifications: {
      category_slug: 'smartwatches',
      availability: {
        announced: '2024, February',
        status: 'Listed on Garmin Vietnam (010-02863-30 series)',
      },
      design: {
        dimensions: '43 x 43 x 11.6 mm; fits wrists with a circumference of 126-203 mm',
        weight_g: 39,
        materials:
          'Chemically strengthened glass lens; fiber-reinforced polymer bezel; 20 mm quick release silicone strap',
        resistance: 'Swim, 5 ATM water rating',
        keys: '5 physical buttons with AMOLED touchscreen',
        colors: ['Black/Slate', 'Mist Gray/Whitestone', 'Turquoise/Aqua', 'Berry/Lilac'],
      },
      display: {
        size_inch: 1.2,
        type: 'AMOLED color touchscreen (optional always-on mode)',
        resolution: '390 x 390 pixels (30.4 mm diameter)',
        protection: 'Chemically strengthened glass',
      },
      hardware: {
        storage_gb: 4,
        os: 'Garmin OS (Garmin Connect iOS and Android compatible)',
      },
      battery: {
        type: 'Rechargeable built-in lithium-ion; smartwatch mode up to 11 days, GPS-only GNSS up to 19 hours (up to 7 hours with music), All-Systems GNSS up to 17 hours (up to 6.5 hours with music), UltraTrac up to 25 hours',
        charging: 'Garmin proprietary plug charger cable',
      },
      connectivity: {
        wlan: 'Wi-Fi (2.4 GHz)',
        usb: 'Garmin proprietary charging/data cable',
        location: 'GPS, GLONASS, Galileo',
        nfc: true,
        sensors:
          'Garmin Elevate wrist heart rate monitor, Pulse Ox blood oxygen saturation monitor, barometric altimeter, compass, accelerometer, thermometer, ambient light sensor',
        other: 'Bluetooth, ANT+, Garmin Pay contactless payments',
      },
      cellular: {},
      multimedia: {
        audio_features:
          'Up to 4GB onboard music storage; offline playlist sync with Spotify, Deezer and Amazon Music over Wi-Fi for Bluetooth headphone playback',
      },
      regulatory: {
        sar_body: '1.04 W/kg torso, 0.41 W/kg limb (EU SAR, Garmin Owner Manual)',
        certifications: '5 ATM water rating (withstands pressure equivalent to 50 m depth)',
      },
    },
    key_specs: {
      screen: '1.2" AMOLED cảm ứng, 390 x 390 px',
      battery: 'Đến 11 ngày smartwatch / 19 giờ GPS (7 giờ GPS + nhạc), 5 ATM',
      storage: '4GB',
    },
    sources: {
      availability: GARMIN_165_MUSIC_VN,
      design: GARMIN_165_MUSIC_VN,
      'design.resistance': GARMIN_165_SPEC_MANUAL,
      display: GARMIN_165_MUSIC_VN,
      hardware: GARMIN_165_SPEC_MANUAL,
      'hardware.storage_gb': GARMIN_165_SPEC_MANUAL,
      battery: GARMIN_165_BATTERY_MANUAL,
      'battery.type': GARMIN_165_BATTERY_MANUAL,
      connectivity: GARMIN_165_MUSIC_VN,
      cellular: GARMIN_165_MUSIC_VN,
      multimedia: GARMIN_165_MUSIC_VN,
      regulatory: GARMIN_165_SPEC_MANUAL,
      'regulatory.sar_body': GARMIN_165_SPEC_MANUAL,
      'regulatory.certifications': GARMIN_165_SPEC_MANUAL,
    },
    aliases: [
      'Đồng hồ thông minh Garmin Forerunner 165 Music',
      'Garmin Forerunner 165 Music',
      'Smartwatch Garmin Forerunner 165 Music 43mm',
    ],
    retract_spec_fields: WATCH_RETRACTIONS,
  },

  // ---------------------------------------------------------------------------
  // 5-9. Xiaomi Redmi Note 14 (4G/5G) & Redmi Note 15 Pro (5G/4G)
  // ---------------------------------------------------------------------------
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: 'Redmi Note 14',
    variant_name: '128GB',
    model_key: 'xiaomi:redmi-note-14:128gb',
    name: 'Xiaomi Redmi Note 14 128GB',
    slug: 'xiaomi-redmi-note-14-128gb',
    description:
      'Xiaomi Redmi Note 14: màn hình AMOLED 6.67 inch FHD+ (2400 x 1080) 120Hz độ sáng đỉnh 1800 nit bảo vệ bởi kính Corning Gorilla Glass 5, vi xử lý MediaTek Helio G99-Ultra (6 nm), bộ ba camera sau 108MP + 2MP + 2MP và camera trước 20MP, pin 5500 mAh sạc nhanh turbo 33W, loa kép Dolby Atmos, kháng bụi và tia nước IP54.',
    ram_gb: null,
    storage_gb: 128,
    screen_size_inch: 6.67,
    battery_mah: 5500,
    has_5g: false,
    colors: ['Tím Sương Mai', 'Xanh Lime', 'Đen Bán Dạ'],
    images: [
      'https://i02.appmifile.com/840_operator_sg/08/01/2025/c9c13ac44a555a75c6c33fc4c5074fe9.png',
    ],
    specifications: {
      category_slug: 'smartphones',
      availability: {
        announced: '2025, January',
        status: 'Listed on mi.com/vn (6GB+128GB, 8GB+128GB and 8GB+256GB configurations)',
      },
      design: {
        dimensions: '163.25 x 76.55 x 8.16 mm',
        weight_g: 196.5,
        resistance: 'IP54 splash and dust resistance',
        biometrics: 'In-screen fingerprint sensor, AI Face Unlock',
        colors: ['Tím Sương Mai', 'Xanh Lime', 'Đen Bán Dạ'],
      },
      display: {
        size_inch: 6.67,
        type: 'AMOLED, 8-bit, 100% DCI-P3, contrast 5,000,000:1, 1200 nits HBM / 1800 nits peak',
        resolution: '2400 x 1080 pixels',
        refresh_rate_hz: 120,
        ppi: 394,
        protection: 'Corning Gorilla Glass 5',
        features: '240Hz touch sampling rate, 960Hz PWM dimming, Sunlight display, Reading mode',
      },
      hardware: {
        chipset: 'MediaTek Helio G99-Ultra (6 nm)',
        cpu: 'Octa-core CPU, up to 2.2 GHz',
        gpu: 'Mali-G57 MC2; LPDDR4X RAM + UFS 2.2 storage (sold in 6GB+128GB, 8GB+128GB and 8GB+256GB on mi.com/vn)',
        storage_gb: 128,
        storage_expansion: 'Hybrid SIM or microSD slot',
        os: 'Xiaomi HyperOS',
      },
      battery: {
        capacity_mah: 5500,
        type: '5500 mAh (typical)',
        charging: '33W turbo fast charging, 33W charger included in the box',
        fast_charging_w: 33,
      },
      camera: {
        rear_setup: 'Triple rear camera: 108MP + 2MP + 2MP',
        main_camera: '108 MP, f/1.7, 1/1.67" sensor, 0.64um (1.92um 9-in-1), 6P lens',
        second_camera: '2 MP depth sensor, f/2.4',
        third_camera: '2 MP macro camera, f/2.4',
        video_recording: '1080p at 30/60 fps, 720p at 30 fps',
        front_camera: '20 MP, f/2.2, 1/4" sensor, 4P lens; 1080p at 30 fps, 720p at 30 fps',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11a/b/g/n/ac (2.4GHz / 5GHz), Wi-Fi Direct',
        usb: 'USB Type-C',
        location: 'GPS (L1), A-GPS, GLONASS (G1), BDS (B1I), Galileo (E1)',
        nfc: true,
        sensors:
          'Proximity sensor, ambient light sensor, accelerometer, electronic compass, IR blaster, gyroscope',
      },
      cellular: {
        has_5g: false,
        technology: 'GSM / WCDMA / LTE',
        bands_2g: 'GSM 850 / 900 / 1800 / 1900 MHz',
        bands_3g: 'WCDMA 1 / 5 / 8',
        bands_4g: 'LTE FDD 1/3/5/7/8/20/28; LTE TDD 38/40/41',
        sim_type: 'SIM 1 + Hybrid (SIM or microSD), dual standby',
      },
      multimedia: {
        loudspeaker: 'Dual speakers',
        headphone_jack_35mm: true,
        audio_features: 'Dolby Atmos, 3.5 mm headphone jack',
      },
      regulatory: {
        certifications:
          'TUV Rheinland Low Blue Light (Hardware Solution), Circadian Friendly and Flicker Free; SGS Low Blue Light (mi.com/vn)',
      },
    },
    key_specs: {
      screen: '6.67" AMOLED 2400 x 1080, 120Hz, 1800 nit',
      chip: 'MediaTek Helio G99-Ultra (6 nm)',
      storage: '128GB UFS 2.2',
      camera: 'Sau 108MP + 2MP + 2MP; trước 20MP',
      battery: '5500 mAh (typ), sạc nhanh 33W',
    },
    sources: {
      availability: MI_VN_NOTE_14,
      design: MI_VN_NOTE_14,
      display: MI_VN_NOTE_14,
      hardware: MI_VN_NOTE_14,
      battery: MI_VN_NOTE_14,
      camera: MI_VN_NOTE_14,
      connectivity: MI_VN_NOTE_14,
      cellular: MI_VN_NOTE_14,
      multimedia: MI_VN_NOTE_14,
      regulatory: MI_VN_NOTE_14,
      'regulatory.certifications': MI_VN_NOTE_14,
    },
    aliases: [
      'Điện thoại Xiaomi Redmi Note 14 6GB/128GB',
      'Xiaomi Redmi Note 14 4G 8GB 128GB',
      'Điện thoại Redmi Note 14 6GB 128GB Chính hãng',
    ],
    retract_spec_fields: ['hardware.ram_gb', 'key_specs.ram'],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: 'Redmi Note 14',
    variant_name: '8GB/256GB',
    model_key: 'xiaomi:redmi-note-14:256gb',
    name: 'Xiaomi Redmi Note 14 256GB',
    slug: 'xiaomi-redmi-note-14-256gb',
    description:
      'Xiaomi Redmi Note 14 8GB/256GB: màn hình AMOLED 6.67 inch FHD+ (2400 x 1080) 120Hz độ sáng đỉnh 1800 nit kính Gorilla Glass 5, vi xử lý MediaTek Helio G99-Ultra (6 nm), RAM 8GB LPDDR4X và bộ nhớ 256GB UFS 2.2, camera sau 108MP + 2MP + 2MP, pin 5500 mAh sạc nhanh turbo 33W, kháng bụi và nước bắn IP54.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.67,
    battery_mah: 5500,
    has_5g: false,
    colors: ['Tím Sương Mai', 'Xanh Lime', 'Đen Bán Dạ'],
    images: [
      'https://i02.appmifile.com/840_operator_sg/08/01/2025/c9c13ac44a555a75c6c33fc4c5074fe9.png',
    ],
    specifications: {
      category_slug: 'smartphones',
      availability: {
        announced: '2025, January',
        status: 'Listed on mi.com/vn (8GB+256GB configuration)',
      },
      design: {
        dimensions: '163.25 x 76.55 x 8.16 mm',
        weight_g: 196.5,
        resistance: 'IP54 splash and dust resistance',
        biometrics: 'In-screen fingerprint sensor, AI Face Unlock',
        colors: ['Tím Sương Mai', 'Xanh Lime', 'Đen Bán Dạ'],
      },
      display: {
        size_inch: 6.67,
        type: 'AMOLED, 8-bit, 100% DCI-P3, contrast 5,000,000:1, 1200 nits HBM / 1800 nits peak',
        resolution: '2400 x 1080 pixels',
        refresh_rate_hz: 120,
        ppi: 394,
        protection: 'Corning Gorilla Glass 5',
        features: '240Hz touch sampling rate, 960Hz PWM dimming, Sunlight display, Reading mode',
      },
      hardware: {
        chipset: 'MediaTek Helio G99-Ultra (6 nm)',
        cpu: 'Octa-core CPU, up to 2.2 GHz',
        gpu: 'Mali-G57 MC2; LPDDR4X RAM + UFS 2.2 storage',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'Hybrid SIM or microSD slot',
        os: 'Xiaomi HyperOS',
      },
      battery: {
        capacity_mah: 5500,
        type: '5500 mAh (typical)',
        charging: '33W turbo fast charging, 33W charger included in the box',
        fast_charging_w: 33,
      },
      camera: {
        rear_setup: 'Triple rear camera: 108MP + 2MP + 2MP',
        main_camera: '108 MP, f/1.7, 1/1.67" sensor, 0.64um (1.92um 9-in-1), 6P lens',
        second_camera: '2 MP depth sensor, f/2.4',
        third_camera: '2 MP macro camera, f/2.4',
        video_recording: '1080p at 30/60 fps, 720p at 30 fps',
        front_camera: '20 MP, f/2.2, 1/4" sensor, 4P lens; 1080p at 30 fps, 720p at 30 fps',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11a/b/g/n/ac (2.4GHz / 5GHz), Wi-Fi Direct',
        usb: 'USB Type-C',
        location: 'GPS (L1), A-GPS, GLONASS (G1), BDS (B1I), Galileo (E1)',
        nfc: true,
        sensors:
          'Proximity sensor, ambient light sensor, accelerometer, electronic compass, IR blaster, gyroscope',
      },
      cellular: {
        has_5g: false,
        technology: 'GSM / WCDMA / LTE',
        bands_2g: 'GSM 850 / 900 / 1800 / 1900 MHz',
        bands_3g: 'WCDMA 1 / 5 / 8',
        bands_4g: 'LTE FDD 1/3/5/7/8/20/28; LTE TDD 38/40/41',
        sim_type: 'SIM 1 + Hybrid (SIM or microSD), dual standby',
      },
      multimedia: {
        loudspeaker: 'Dual speakers',
        headphone_jack_35mm: true,
        audio_features: 'Dolby Atmos, 3.5 mm headphone jack',
      },
      regulatory: {
        certifications:
          'TUV Rheinland Low Blue Light (Hardware Solution), Circadian Friendly and Flicker Free; SGS Low Blue Light (mi.com/vn)',
      },
    },
    key_specs: {
      screen: '6.67" AMOLED 2400 x 1080, 120Hz, 1800 nit',
      chip: 'MediaTek Helio G99-Ultra (6 nm)',
      ram: '8GB LPDDR4X',
      storage: '256GB UFS 2.2',
      camera: 'Sau 108MP + 2MP + 2MP; trước 20MP',
      battery: '5500 mAh (typ), sạc nhanh 33W',
    },
    sources: {
      availability: MI_VN_NOTE_14,
      design: MI_VN_NOTE_14,
      display: MI_VN_NOTE_14,
      hardware: MI_VN_NOTE_14,
      battery: MI_VN_NOTE_14,
      camera: MI_VN_NOTE_14,
      connectivity: MI_VN_NOTE_14,
      cellular: MI_VN_NOTE_14,
      multimedia: MI_VN_NOTE_14,
      regulatory: MI_VN_NOTE_14,
      'regulatory.certifications': MI_VN_NOTE_14,
    },
    aliases: [
      'Điện thoại Xiaomi Redmi Note 14 8GB/256GB',
      'Xiaomi Redmi Note 14 4G 8GB 256GB',
      'Redmi Note 14 (8GB/256GB) Chính hãng',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: 'Redmi Note 14 5G',
    variant_name: '8GB/256GB',
    model_key: 'xiaomi:redmi-note-14-5g:256gb',
    name: 'Xiaomi Redmi Note 14 5G 256GB',
    slug: 'xiaomi-redmi-note-14-5g-256gb',
    description:
      'Xiaomi Redmi Note 14 5G 8GB/256GB: màn hình AMOLED 6.67 inch FHD+ (2400 x 1080) 120Hz độ sáng cực đại 2100 nit kính Gorilla Glass 5, vi xử lý MediaTek Dimensity 7025-Ultra (6 nm), RAM 8GB và bộ nhớ 256GB, camera chính 108MP OIS + góc siêu rộng 8MP + macro 2MP, pin 5110 mAh sạc nhanh 45W, kháng bụi nước IP64.',
    ram_gb: 8,
    storage_gb: 256,
    screen_size_inch: 6.67,
    battery_mah: 5110,
    has_5g: true,
    colors: ['Đen Bán Dạ', 'Xanh San Hô', 'Tím Oải Hương'],
    images: [
      'https://i02.appmifile.com/827_operator_sg/28/03/2025/7e26f5dcaabf0f496937867cdefc3d72.png',
    ],
    specifications: {
      category_slug: 'smartphones',
      availability: {
        announced: '2025, March',
        status: 'Listed on mi.com/vn (8GB+256GB configuration)',
      },
      design: {
        dimensions: '162.4 x 75.7 x 7.99 mm',
        weight_g: 190,
        resistance: 'IP64 dust and splash resistance',
        biometrics: 'In-display fingerprint sensor, AI Face Unlock',
        colors: ['Đen Bán Dạ', 'Xanh San Hô', 'Tím Oải Hương'],
      },
      display: {
        size_inch: 6.67,
        type: 'AMOLED, 8-bit, DCI-P3, contrast 5,000,000:1, 1200 nits HBM / 2100 nits peak',
        resolution: '2400 x 1080 pixels',
        refresh_rate_hz: 120,
        ppi: 394,
        protection: 'Corning Gorilla Glass 5',
        features: '240Hz touch sampling rate, 960Hz PWM dimming, Sunlight display, Reading mode',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 7025-Ultra (6 nm)',
        cpu: 'Octa-core CPU, up to 2.5 GHz',
        gpu: 'IMG BXM-8-256; LPDDR4X RAM + UFS 2.2 storage',
        ram_gb: 8,
        storage_gb: 256,
        storage_expansion: 'Hybrid microSD expandable up to 1TB',
        os: 'Xiaomi HyperOS',
      },
      battery: {
        capacity_mah: 5110,
        type: '5110 mAh (typical)',
        charging: '45W fast charging, charger included in the box',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Triple rear camera: 108MP OIS + 8MP ultrawide + 2MP macro',
        main_camera: '108 MP, OIS, f/1.7, 1/1.67" sensor, 0.64um (1.92um 9-in-1), 6P lens',
        second_camera: '8 MP ultrawide camera, f/2.2',
        third_camera: '2 MP macro camera, f/2.4',
        video_recording: '1080p at 30 fps, 720p at 30 fps',
        front_camera: '20 MP, f/2.2, 1/4.0" sensor, 4P lens; 1080p at 30 fps, 720p at 30 fps',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11a/b/g/n/ac (2.4GHz / 5GHz), Wi-Fi Direct',
        usb: 'USB Type-C',
        location: 'GPS (L1), GLONASS (G1), BDS (B1I), Galileo (E1)',
        nfc: true,
        sensors:
          'Virtual proximity sensor, ambient light sensor, accelerometer, electronic compass, IR blaster, gyroscope',
      },
      cellular: {
        has_5g: true,
        technology: 'GSM / WCDMA / LTE / 5G NR',
        bands_2g: 'GSM 850 / 900 / 1800 / 1900 MHz',
        bands_3g: 'WCDMA B1/2/4/5/6/8/19',
        bands_4g:
          'LTE FDD B1/2/3/4/5/7/8/12/13/17/18/19/20/26/28/32/66; LTE TDD B38/40/41/42/48',
        bands_5g: 'n1/2/3/5/7/8/12/20/26/28/38/40/41/48/66/77/78',
        sim_type: 'SIM 1 + Hybrid (SIM or microSD), dual standby',
      },
      multimedia: {
        loudspeaker: 'Dual speakers',
        headphone_jack_35mm: true,
        audio_features: 'Dolby Atmos, 3.5 mm headphone jack',
      },
      regulatory: {
        certifications:
          'TUV Rheinland Low Blue Light (Hardware Solution), Circadian Friendly and Flicker Free; SGS Eye Care Display (mi.com/vn)',
      },
    },
    key_specs: {
      screen: '6.67" AMOLED 2400 x 1080, 120Hz, 2100 nit',
      chip: 'MediaTek Dimensity 7025-Ultra (6 nm)',
      ram: '8GB LPDDR4X',
      storage: '256GB UFS 2.2',
      camera: 'Sau 108MP OIS + 8MP + 2MP; trước 20MP',
      battery: '5110 mAh (typ), sạc nhanh 45W',
    },
    sources: {
      availability: MI_VN_NOTE_14_5G,
      design: MI_VN_NOTE_14_5G,
      display: MI_VN_NOTE_14_5G,
      hardware: MI_VN_NOTE_14_5G,
      battery: MI_VN_NOTE_14_5G,
      camera: MI_VN_NOTE_14_5G,
      connectivity: MI_VN_NOTE_14_5G,
      cellular: MI_VN_NOTE_14_5G,
      'cellular.bands_5g': MI_VN_NOTE_14_5G,
      multimedia: MI_VN_NOTE_14_5G,
      regulatory: MI_VN_NOTE_14_5G,
      'regulatory.certifications': MI_VN_NOTE_14_5G,
    },
    aliases: [
      'Điện thoại Xiaomi Redmi Note 14 5G 8GB/256GB',
      'Xiaomi Redmi Note 14 5G 8GB 256GB',
      'Redmi Note 14 5G (8GB/256GB) Chính hãng',
    ],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: 'Redmi Note 15 Pro 5G',
    variant_name: '256GB',
    model_key: 'xiaomi:redmi-note-15-pro-5g:256gb',
    name: 'Xiaomi Redmi Note 15 Pro 5G 256GB',
    slug: 'xiaomi-redmi-note-15-pro-5g-256gb',
    description:
      'Xiaomi Redmi Note 15 Pro 5G bản 256GB: màn hình AMOLED 6.83 inch 1.5K (2772 x 1280) 120Hz độ sáng đỉnh 3200 nit kính Corning Gorilla Glass Victus 2, vi xử lý MediaTek Dimensity 7400-Ultra (4 nm), camera chính 200MP OIS + góc siêu rộng 8MP, camera trước 20MP, pin 6580 mAh sạc turbo 45W, kháng bụi nước IP66/IP68/IP69/IP69K.',
    ram_gb: null,
    storage_gb: 256,
    screen_size_inch: 6.83,
    battery_mah: 6580,
    has_5g: true,
    colors: ['Đen', 'Xám Titan', 'Tím Khói'],
    images: [
      'https://i02.appmifile.com/351_item_vn/30/12/2025/4c7fd66cab127657a37fca65a4a68588.png',
    ],
    specifications: {
      category_slug: 'smartphones',
      availability: {
        announced: '2026, January',
        status:
          'Listed on mi.com/vn (8GB+256GB and 12GB+256GB configurations; 18-month official warranty)',
      },
      design: {
        dimensions: '163.61 x 78.09 x 7.96 mm',
        weight_g: 210,
        resistance: 'IP66, IP68, IP69, IP69K water and dust resistance',
        biometrics: 'In-display fingerprint sensor, AI Face Unlock',
        colors: ['Đen', 'Xám Titan', 'Tím Khói'],
      },
      display: {
        size_inch: 6.83,
        type: 'AMOLED, 12-bit, DCI-P3, HDR10+, Dolby Vision, contrast 8,000,000:1, 1800 nits HBM / 3200 nits peak',
        resolution: '2772 x 1280 pixels (1.5K)',
        refresh_rate_hz: 120,
        ppi: 447,
        protection: 'Corning Gorilla Glass Victus 2',
        features:
          'Up to 480Hz touch sampling rate (2560Hz instant in Game Turbo), 3840Hz PWM dimming, 16,000-level auto brightness',
      },
      hardware: {
        chipset: 'MediaTek Dimensity 7400-Ultra (4 nm)',
        cpu: 'Octa-core CPU, up to 2.6 GHz',
        gpu: 'Mali-G615; LPDDR4X RAM + UFS 2.2 storage (sold in 8GB+256GB and 12GB+256GB on mi.com/vn)',
        storage_gb: 256,
        os: 'Xiaomi HyperOS 2',
      },
      battery: {
        capacity_mah: 6580,
        type: '6580 mAh (typical)',
        charging: '45W turbo charging, 45W power adapter included in the box',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Dual rear camera: 200MP OIS + 8MP ultrawide',
        main_camera: '200 MP, OIS, f/1.7, 1/1.4" sensor, 0.56um (2.24um 16-in-1), 7P lens',
        second_camera: '8 MP ultrawide camera, f/2.2',
        video_recording: '4K at 30 fps, 1080p at 30/60 fps, 720p at 30 fps',
        front_camera: '20 MP, f/2.2, 1/4" sensor, 4P lens; 1080p at 30/60 fps, 720p at 30 fps',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Wi-Fi 6 (802.11a/b/g/n/ac/ax, 2.4GHz / 5GHz), Wi-Fi Direct',
        usb: 'USB Type-C',
        location: 'GPS (L1), GLONASS (G1), BDS (B1I), Galileo (E1), QZSS (L1), A-GPS',
        nfc: true,
        sensors:
          'Proximity sensor, ambient light sensor, accelerometer, electronic compass, IR blaster, gyroscope',
      },
      cellular: {
        has_5g: true,
        technology: 'GSM / WCDMA / LTE / 5G NR',
        bands_2g: 'GSM B2/B3/B5/B8',
        bands_3g: 'WCDMA B1/B2/B4/B5/B6/B8/B19',
        bands_4g:
          'LTE FDD B1/2/3/4/5/7/8/12/13/17/18/19/20/26/28/32/66; LTE TDD B38/40/41/42/48',
        bands_5g: 'n1/2/3/5/7/8/12/20/26/28/38/40/41/48/66/77/78',
        sim_type: 'Dual SIM (nano SIM + nano SIM or nano SIM + eSIM)',
      },
      multimedia: {
        loudspeaker: 'Dual speakers',
        audio_features: 'Dolby Atmos, Hi-Res Audio, 400% volume boost mode',
      },
      regulatory: {
        certifications:
          'IP68/IP69 per IEC 60529 and IP69K per ISO 20653:2023; TUV Rheinland Low Blue Light (Hardware Solution), Circadian Friendly and Flicker Free (mi.com/vn)',
      },
    },
    key_specs: {
      screen: '6.83" AMOLED 1.5K (2772 x 1280), 120Hz, 3200 nit',
      chip: 'MediaTek Dimensity 7400-Ultra (4 nm)',
      storage: '256GB UFS 2.2',
      camera: 'Sau 200MP OIS + 8MP; trước 20MP',
      battery: '6580 mAh (typ), sạc turbo 45W',
    },
    sources: {
      availability: MI_VN_NOTE_15_PRO_5G,
      design: MI_VN_NOTE_15_PRO_5G,
      display: MI_VN_NOTE_15_PRO_5G,
      hardware: MI_VN_NOTE_15_PRO_5G,
      battery: MI_VN_NOTE_15_PRO_5G,
      camera: MI_VN_NOTE_15_PRO_5G,
      connectivity: MI_VN_NOTE_15_PRO_5G,
      cellular: MI_VN_NOTE_15_PRO_5G,
      'cellular.bands_5g': MI_VN_NOTE_15_PRO_5G,
      multimedia: MI_VN_NOTE_15_PRO_5G,
      regulatory: MI_VN_NOTE_15_PRO_5G,
      'regulatory.certifications': MI_VN_NOTE_15_PRO_5G,
    },
    aliases: [
      'Điện thoại Xiaomi Redmi Note 15 Pro 5G 12GB/256GB',
      'Xiaomi Redmi Note 15 Pro 5G 12GB 256GB',
      'Xiaomi Redmi Note 15 Pro 5G 8GB/256GB Chính hãng',
    ],
    retract_spec_fields: ['hardware.ram_gb', 'key_specs.ram'],
  },
  {
    categorySlug: 'smartphones',
    brand: 'Xiaomi',
    model: 'Redmi Note 15 Pro',
    variant_name: '256GB',
    model_key: 'xiaomi:redmi-note-15-pro:256gb',
    name: 'Xiaomi Redmi Note 15 Pro 256GB',
    slug: 'xiaomi-redmi-note-15-pro-256gb',
    description:
      'Xiaomi Redmi Note 15 Pro (4G) bản 256GB: màn hình AMOLED 6.77 inch FHD+ (2392 x 1080) 120Hz độ sáng đỉnh 3200 nit, vi xử lý MediaTek Helio G200-Ultra (6 nm), camera chính 200MP OIS + góc siêu rộng 8MP, camera trước 32MP, pin 6500 mAh sạc nhanh 45W, loa kép Dolby Atmos, kháng bụi nước IP65.',
    ram_gb: null,
    storage_gb: 256,
    screen_size_inch: 6.77,
    battery_mah: 6500,
    has_5g: false,
    colors: ['Đen', 'Xanh Băng', 'Xám Titan'],
    images: [
      'https://i02.appmifile.com/772_item_vn/09/01/2026/e7a5373d0b3da0ac1995023cab968a84.png',
    ],
    specifications: {
      category_slug: 'smartphones',
      availability: {
        announced: '2026, January',
        status:
          'Listed on mi.com/vn (8GB+256GB and 12GB+256GB configurations; 18-month official warranty)',
      },
      design: {
        dimensions: '163.22 x 76.29 x 7.96 mm',
        weight_g: 195,
        resistance: 'IP65 dust and water splash resistance',
        biometrics: 'In-display fingerprint sensor, AI Face Unlock',
        colors: ['Đen', 'Xanh Băng', 'Xám Titan'],
      },
      display: {
        size_inch: 6.77,
        type: 'AMOLED, 12-bit, DCI-P3, contrast 8,000,000:1, 800 nits typical / 3200 nits peak',
        resolution: '2392 x 1080 pixels',
        refresh_rate_hz: 120,
        features:
          '240Hz touch sampling rate, 3840Hz PWM dimming, 16,000-level brightness adjustment, Sunlight mode, Reading mode',
      },
      hardware: {
        chipset: 'MediaTek Helio G200-Ultra (6 nm)',
        cpu: 'Octa-core CPU, up to 2.2 GHz',
        gpu: 'Mali-G57 MC2; LPDDR4X RAM + UFS 2.2 storage (sold in 8GB+256GB and 12GB+256GB on mi.com/vn)',
        storage_gb: 256,
        storage_expansion: 'Hybrid microSD expandable up to 2TB',
        os: 'Xiaomi HyperOS 2',
      },
      battery: {
        capacity_mah: 6500,
        type: '6500 mAh (typical)',
        charging: '45W fast charging, 45W charger included in the box',
        fast_charging_w: 45,
      },
      camera: {
        rear_setup: 'Dual rear camera: 200MP OIS + 8MP ultrawide',
        main_camera: '200 MP, OIS, f/1.7, 1/1.4" sensor, 2.24um 16-in-1 pixel binning, 7P lens',
        second_camera: '8 MP ultrawide camera, f/2.2',
        video_recording: '1080p at 30/60 fps, 720p at 30 fps',
        front_camera: '32 MP, f/2.2, 1/3.6" sensor, 4P lens; 1080p at 30 fps, 720p at 30 fps',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 802.11a/b/g/n/ac (2.4GHz / 5GHz), Wi-Fi Direct',
        usb: 'USB Type-C',
        location: 'BeiDou (B1I), GPS (L1), Galileo (E1), GLONASS (G1), QZSS (L1), A-GPS',
        nfc: true,
        sensors:
          'Proximity sensor, ambient light sensor, accelerometer, electronic compass, IR blaster, gyroscope, Z-axis linear vibration motor',
      },
      cellular: {
        has_5g: false,
        technology: 'GSM / WCDMA / LTE',
        bands_2g: 'GSM 850 / 900 / 1800 / 1900 MHz',
        bands_3g: 'WCDMA 1/2/4/5/6/8/19',
        bands_4g: 'LTE FDD 1/2/3/4/5/7/8/12/13/17/18/19/20/26/28/66; LTE TDD 38/40/41',
        sim_type: 'SIM 1 + Hybrid (SIM or microSD), dual standby',
      },
      multimedia: {
        loudspeaker: 'Dual speakers',
        audio_features: 'Dolby Atmos, Hi-Res Audio, 300% volume boost mode',
      },
      regulatory: {
        certifications:
          'TUV Rheinland Low Blue Light (Hardware Solution), Circadian Friendly and Flicker Free (mi.com/vn)',
      },
    },
    key_specs: {
      screen: '6.77" AMOLED 2392 x 1080, 120Hz, 3200 nit',
      chip: 'MediaTek Helio G200-Ultra (6 nm)',
      storage: '256GB UFS 2.2',
      camera: 'Sau 200MP OIS + 8MP; trước 32MP',
      battery: '6500 mAh (typ), sạc nhanh 45W',
    },
    sources: {
      availability: MI_VN_NOTE_15_PRO,
      design: MI_VN_NOTE_15_PRO,
      display: MI_VN_NOTE_15_PRO,
      hardware: MI_VN_NOTE_15_PRO,
      battery: MI_VN_NOTE_15_PRO,
      camera: MI_VN_NOTE_15_PRO,
      connectivity: MI_VN_NOTE_15_PRO,
      cellular: MI_VN_NOTE_15_PRO,
      multimedia: MI_VN_NOTE_15_PRO,
      regulatory: MI_VN_NOTE_15_PRO,
      'regulatory.certifications': MI_VN_NOTE_15_PRO,
    },
    aliases: [
      'Điện thoại Xiaomi Redmi Note 15 Pro 8GB/256GB',
      'Xiaomi Redmi Note 15 Pro 4G 12GB/256GB',
      'Redmi Note 15 Pro 8GB 256GB Chính hãng',
    ],
    retract_spec_fields: ['hardware.ram_gb', 'key_specs.ram'],
  },

  // ---------------------------------------------------------------------------
  // 10-12. Missing Pilot Windows Laptops (ASUS Vivobook S14, Acer Aspire 7, Lenovo LOQ)
  // ---------------------------------------------------------------------------
  {
    categorySlug: 'laptops',
    brand: 'Asus',
    model: 'Vivobook S14 S3407VA-LY147W',
    variant_name: '512GB',
    model_key: 'asus:vivobook-s14-s3407va-ly147w:512gb',
    name: 'ASUS Vivobook S14 S3407VA-LY147W 512GB',
    slug: 'asus-vivobook-s14-s3407va-ly147w-512gb',
    description:
      'Laptop ASUS Vivobook S14 S3407VA-LY147W: vi xử lý Intel Core 5 210H (8 nhân, 12 luồng, tối đa 4.8 GHz), RAM 16GB DDR5, SSD 512GB M.2 NVMe PCIe 4.0, màn hình 14.0 inch WUXGA (1920 x 1200) tỉ lệ 16:10 IPS 60Hz chống chói 300 nit, camera FHD IR hỗ trợ Windows Hello kèm màn trập, pin 70Wh sạc USB-C 65W, trọng lượng 1.40 kg, đạt chuẩn độ bền MIL-STD 810H.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 14,
    battery_mah: null,
    has_5g: false,
    colors: ['Màu Bạc xám'],
    images: [
      'https://dlcdnwebimgs.asus.com/gain/db4d139c-69d6-4f57-91cd-46761642e137/w800/fwebp',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status: 'Listed on ASUS Vietnam (Vivobook S14 S3407VA series)',
      },
      design: {
        dimensions: '315.2 x 223.4 x 15.9-17.9 mm',
        weight_g: 1400,
        resistance: 'US MIL-STD 810H military-grade standard',
        biometrics: 'FHD IR camera for Windows Hello facial recognition with privacy shutter',
        keys: 'Backlit Chiclet keyboard, 1.7 mm key travel, Precision Touchpad, Copilot key',
        colors: ['Màu Bạc xám'],
      },
      display: {
        size_inch: 14,
        type: 'IPS-level LED backlit, 16:10, 300 nits, 45% NTSC, anti-glare',
        resolution: '1920 x 1200 pixels (WUXGA)',
        refresh_rate_hz: 60,
        features: '86% screen-to-body ratio, TUV Rheinland low blue light certified, non-touch',
      },
      hardware: {
        chipset: 'Intel Core 5 Processor 210H',
        cpu: '8 cores, 12 threads, 2.2 GHz base / up to 4.8 GHz boost, 12MB Cache',
        gpu: 'Intel UHD Graphics; 16GB DDR5 memory (onboard + SO-DIMM)',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: '1x M.2 2280 PCIe 4.0x4 slot, 1x DDR5 SO-DIMM slot',
        os: 'Windows 11 Home',
      },
      battery: {
        type: '70Wh, 4-cell (2S2P) Li-ion',
        charging: '65W USB Type-C AC adapter (20V DC, 3.25A)',
        fast_charging_w: 65,
      },
      camera: {
        front_camera: 'FHD camera with IR function for Windows Hello and privacy shutter',
      },
      connectivity: {
        bluetooth: '5.2',
        wlan: 'Wi-Fi 6 (802.11ax) dual-band 2x2',
        usb: '2x USB 3.2 Gen 1 Type-C (DisplayPort / Power Delivery, 5Gbps), 2x USB 3.2 Gen 1 Type-A (5Gbps), 1x HDMI 1.4',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Built-in stereo speakers',
        headphone_jack_35mm: true,
        audio_features: 'Built-in array microphone with AI noise canceling, 3.5 mm combo audio jack',
      },
      regulatory: {
        certifications:
          'US MIL-STD 810H military-grade durability, ENERGY STAR 8.0, EPEAT Silver, RoHS, TUV Rheinland display certification',
      },
    },
    key_specs: {
      screen: '14.0" WUXGA (1920 x 1200) 16:10 IPS, 60Hz, 300 nit',
      chip: 'Intel Core 5 210H (8 nhân / 12 luồng, tới 4.8 GHz)',
      ram: '16GB DDR5',
      storage: '512GB PCIe 4.0 NVMe SSD',
      camera: 'FHD IR hỗ trợ Windows Hello, màn trập riêng tư',
      battery: '70Wh, sạc USB-C 65W',
    },
    sources: {
      availability: ASUS_S14_S3407,
      design: ASUS_S14_S3407,
      display: ASUS_S14_S3407,
      hardware: ASUS_S14_S3407,
      battery: ASUS_S14_S3407,
      camera: ASUS_S14_S3407,
      connectivity: ASUS_S14_S3407,
      cellular: ASUS_S14_S3407,
      multimedia: ASUS_S14_S3407,
      regulatory: ASUS_S14_S3407,
      'regulatory.certifications': ASUS_S14_S3407,
    },
    aliases: [
      'Laptop ASUS Vivobook S14 S3407VA-LY147W',
      'ASUS Vivobook S 14 S3407VA-LY147W 16GB/512GB',
      'Laptop Asus Vivobook S14 S3407VA-LY147W Core 5 210H 16GB 512GB',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Acer',
    model: 'Aspire 7 A715-59G-53RH',
    variant_name: '512GB',
    model_key: 'acer:aspire-7-a715-59g-53rh:512gb',
    name: 'Acer Gaming Aspire 7 A715-59G-53RH 512GB',
    slug: 'acer-aspire-7-a715-59g-53rh-512gb',
    description:
      'Laptop Acer Gaming Aspire 7 A715-59G-53RH (NH.DV0SV.001): vi xử lý Intel Core 5 210H (8 nhân, 12 luồng, tối đa 4.8 GHz), card đồ họa rời NVIDIA GeForce RTX 4050 6GB GDDR6, RAM 16GB DDR4-3200 (2 khe SO-DIMM nâng cấp tối đa 64GB), SSD 512GB PCIe NVMe, màn hình 15.6 inch FHD IPS 144Hz Acer ComfyView, pin 54.8Wh.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 15.6,
    battery_mah: null,
    has_5g: false,
    colors: ['Titanium Black'],
    images: [
      'https://www.acervietnam.com.vn/wp-content/uploads/2021/03/acer-aspire-7-a715-59g-non-fingerprint-with-backlit-on-wp-titanium-black-04-custom.png',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status: 'Listed on Acer Vietnam Store (part number NH.DV0SV.001)',
      },
      design: {
        dimensions: '359.5 x 238 x 22.7 mm',
        weight_g: 2100,
        keys: 'Full-size backlit keyboard with numeric keypad, multi-gesture precision touchpad',
        colors: ['Titanium Black'],
      },
      display: {
        size_inch: 15.6,
        type: 'IPS LCD, Acer ComfyView anti-glare, 350 nits',
        resolution: '1920 x 1080 pixels (Full HD)',
        refresh_rate_hz: 144,
      },
      hardware: {
        chipset: 'Intel Core 5 Processor 210H',
        cpu: '8 cores, 12 threads, 2.2 GHz base / up to 4.8 GHz boost, 12MB Intel Smart Cache',
        gpu: 'NVIDIA GeForce RTX 4050 6GB GDDR6; 16GB DDR4-3200 MHz RAM',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: '2x DDR4 SO-DIMM slots (up to 64GB); M.2 PCIe NVMe SSD expandable up to 4TB',
        os: 'Windows 11 Home Single Language',
      },
      battery: {
        type: '54.8Wh Li-ion battery',
      },
      camera: {
        front_camera: 'HD 720p webcam with dual digital microphones',
      },
      connectivity: {
        bluetooth: '5.2',
        wlan: 'Wi-Fi 6 (802.11ax)',
        usb: 'USB Type-C, USB 3.2 Type-A, USB 2.0 Type-A, HDMI 2.1, Mini DisplayPort, RJ-45 Gigabit Ethernet, microSD card reader',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Built-in stereo speakers',
        headphone_jack_35mm: true,
        audio_features: '3.5 mm headphone/speaker combo jack, built-in dual microphones',
      },
      regulatory: {
        certifications: 'Acer Vietnam official part number NH.DV0SV.001',
      },
    },
    key_specs: {
      screen: '15.6" FHD (1920 x 1080) IPS, 144Hz, Acer ComfyView',
      chip: 'Intel Core 5 210H + NVIDIA GeForce RTX 4050 6GB',
      ram: '16GB DDR4-3200',
      storage: '512GB PCIe NVMe SSD',
      camera: 'HD 720p webcam',
      battery: '54.8Wh Li-ion',
    },
    sources: {
      availability: ACER_ASPIRE7_A715,
      design: ACER_ASPIRE7_A715,
      display: ACER_ASPIRE7_A715,
      hardware: ACER_ASPIRE7_A715,
      battery: ACER_ASPIRE7_A715,
      camera: ACER_ASPIRE7_A715,
      connectivity: ACER_ASPIRE7_A715,
      cellular: ACER_ASPIRE7_A715,
      multimedia: ACER_ASPIRE7_A715,
      regulatory: ACER_ASPIRE7_A715,
      'regulatory.certifications': ACER_ASPIRE7_A715,
    },
    aliases: [
      'Laptop Gaming Acer Aspire 7 A715-59G-53RH',
      'Laptop Acer Aspire 7 Gaming A715-59G-53RH 16GB/512GB',
      'Acer Aspire 7 A715-59G-53RH',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Lenovo',
    model: 'LOQ 15IRH11E 83Y9003VVN',
    variant_name: '512GB',
    model_key: 'lenovo:loq-15irh11e-83y9003vvn:512gb',
    name: 'Lenovo LOQ 15IRH11E 83Y9003VVN 512GB',
    slug: 'lenovo-loq-15irh11e-83y9003vvn-512gb',
    description:
      'Laptop Gaming Lenovo LOQ 15IRH11E (83Y9003VVN, Lenovo PSREF Vietnam): Intel Core 5 205H (8 nhân, 12 luồng, tới 4.8 GHz) kèm chip AI LA1, GPU NVIDIA GeForce RTX 3050 6GB GDDR6 (TGP 75W, 142 AI TOPS), RAM 8GB DDR5-5200 (2 khe SODIMM nâng cấp tới 32GB), SSD 512GB PCIe 4.0x4, màn hình 15.3 inch WUXGA (1920 x 1200) IPS 165Hz 100% sRGB, pin 60Wh sạc 135W.',
    ram_gb: 8,
    storage_gb: 512,
    screen_size_inch: 15.3,
    battery_mah: null,
    has_5g: false,
    colors: ['Luna Grey'],
    images: [
      'https://psrefstuff.lenovo.com/syspool/Sys/Image/LOQ/LOQ_15IRH11E/Compressedimage/LOQ_15IRH11E_CT1_01.png',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        announced: '2026-08-31',
        status: 'Listed on Lenovo PSREF for Vietnam (Model 83Y9003VVN, Machine Type 83Y9)',
      },
      design: {
        dimensions: '344.9 x 254.83 x 20.9-23.25 mm',
        weight_g: 2100,
        materials: 'PC-ABS + 25% Talc (top), PC-ABS + 15% Talc (bottom)',
        resistance: 'MIL-STD-810H military test passed',
        keys: 'Purple backlit keyboard; buttonless Mylar multi-touch Precision Touchpad (75 x 120 mm)',
        colors: ['Luna Grey'],
      },
      display: {
        size_inch: 15.3,
        type: 'IPS, 300 nits, anti-glare, 100% sRGB, Low Blue Light',
        resolution: '1920 x 1200 pixels (WUXGA)',
        refresh_rate_hz: 165,
        features: '92% active area ratio, non-touch',
      },
      hardware: {
        chipset: 'Intel Core 5 205H + Lenovo LA1 AI Chip (Intel SoC platform)',
        cpu: '8 cores (4P + 4E) / 12 threads, P-core 2.2 / 4.8 GHz, E-core 1.6 / 3.6 GHz, 12MB Intel Smart Cache',
        gpu: 'NVIDIA GeForce RTX 3050 6GB GDDR6, Boost Clock 1732 MHz, TGP 75W, 142 AI TOPS; 1x 8GB SODIMM DDR5-5200',
        ram_gb: 8,
        storage_gb: 512,
        storage_expansion:
          '2x DDR5 SODIMM slots (dual-channel, up to 32GB DDR5-5200); 2x M.2 2280 PCIe 4.0 x4 slots (up to 2x 1TB M.2 SSD)',
        os: 'Windows 11 Home Single Language',
      },
      battery: {
        type: '60Wh integrated battery',
        charging: '135W slim tip (3-pin) AC adapter; USB-C supports 65-100W PD input',
        fast_charging_w: 135,
      },
      camera: {
        front_camera: 'HD 720p camera with E-shutter',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 6 (802.11ax 2x2)',
        usb: '1x USB-C (5Gbps, USB PD 65-100W input / 15W output), 1x USB-A (10Gbps), 2x USB-A (5Gbps), 1x HDMI 2.1 (up to 4K/60Hz), 1x RJ-45 Gigabit Ethernet (100/1000M)',
        other: 'Firmware TPM 2.0 enabled, E-shutter',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Stereo speakers, 2W x2, optimized with Nahimic Audio',
        headphone_jack_35mm: true,
        audio_features: 'Realtek ALC3287 HD Audio codec, dual-microphone array, 3.5 mm combo jack',
      },
      regulatory: {
        certifications:
          'ENERGY STAR 9.0, EPEAT 1.0 Silver Registered, ErP Lot 3, RoHS compliant, MIL-STD-810H, TUV Rheinland Low Blue Light (Hardware Solution)',
      },
    },
    key_specs: {
      screen: '15.3" WUXGA (1920 x 1200) IPS, 165Hz, 100% sRGB, 300 nit',
      chip: 'Intel Core 5 205H + NVIDIA GeForce RTX 3050 6GB (75W)',
      ram: '8GB DDR5-5200 (2 khe SODIMM)',
      storage: '512GB PCIe 4.0x4 NVMe SSD',
      camera: 'HD 720p kèm E-shutter',
      battery: '60Wh, sạc 135W',
    },
    sources: {
      availability: LENOVO_LOQ_15IRH11E,
      design: LENOVO_LOQ_15IRH11E,
      'design.resistance': LENOVO_LOQ_15IRH11E_PDF,
      display: LENOVO_LOQ_15IRH11E,
      hardware: LENOVO_LOQ_15IRH11E,
      battery: LENOVO_LOQ_15IRH11E,
      camera: LENOVO_LOQ_15IRH11E,
      connectivity: LENOVO_LOQ_15IRH11E,
      cellular: LENOVO_LOQ_15IRH11E,
      multimedia: LENOVO_LOQ_15IRH11E,
      regulatory: LENOVO_LOQ_15IRH11E,
      'regulatory.certifications': LENOVO_LOQ_15IRH11E,
    },
    aliases: [
      'Lenovo LOQ 15IRH11E-83Y9003VVN',
      'Laptop Gaming Lenovo LOQ 15IRH11E (83Y9003VVN) 8GB/512GB',
      'Laptop Lenovo LOQ 15IRH11E Core 5 205H RTX 3050 83Y9003VVN',
    ],
  },

  // ---------------------------------------------------------------------------
  // 13-25. 13 Popular Active Vietnam Windows Laptops (ASUS, Acer, Lenovo, HP, Dell, MSI)
  // ---------------------------------------------------------------------------
  {
    categorySlug: 'laptops',
    brand: 'Asus',
    model: 'Vivobook 15 X1504VA-NJ070W',
    variant_name: '512GB',
    model_key: 'asus:vivobook-15-x1504va-nj070w:512gb',
    name: 'ASUS Vivobook 15 X1504VA-NJ070W 512GB',
    slug: 'asus-vivobook-15-x1504va-nj070w-512gb',
    description:
      'Laptop ASUS Vivobook 15 X1504VA-NJ070W: vi xử lý Intel Core i5-1335U (10 nhân, 12 luồng, tối đa 4.6 GHz), RAM 16GB DDR4, SSD 512GB M.2 NVMe PCIe 3.0, màn hình 15.6 inch FHD (1920 x 1080) chống chói 60Hz, bản lề mở phẳng 180 độ, pin 42Wh, trọng lượng 1.70 kg, đạt độ bền quân đội MIL-STD 810H.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 15.6,
    battery_mah: null,
    has_5g: false,
    colors: ['Màu Bạc xám'],
    images: [
      'https://dlcdnwebimgs.asus.com/gain/5707c7d1-7e0f-4897-bc93-d31d017b2edf/w800/fwebp',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status: 'Listed on ASUS Vietnam (Vivobook 15 X1504VA series)',
      },
      design: {
        dimensions: '359.7 x 232.5 x 17.9 mm',
        weight_g: 1700,
        resistance: 'US MIL-STD 810H military-grade standard',
        keys: 'Chiclet keyboard with numeric keypad, 1.4 mm key travel, Precision Touchpad',
        colors: ['Màu Bạc xám'],
      },
      display: {
        size_inch: 15.6,
        type: 'LED backlit, 16:9, 250 nits, 45% NTSC, anti-glare',
        resolution: '1920 x 1080 pixels (Full HD)',
        refresh_rate_hz: 60,
        features: '84% screen-to-body ratio, TUV Rheinland certified, non-touch',
      },
      hardware: {
        chipset: 'Intel Core i5-1335U',
        cpu: '10 cores, 12 threads, 1.3 GHz base / up to 4.6 GHz boost, 12MB Cache',
        gpu: 'Intel UHD / Iris Xe Graphics (dual-channel); 16GB DDR4 RAM (8GB onboard + 8GB SO-DIMM)',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: '1x DDR4 SO-DIMM slot, 1x M.2 2280 PCIe 4.0x4 slot',
        os: 'Windows 11 Home',
      },
      battery: {
        type: '42Wh, 3-cell (3S1P) Li-ion',
        charging: '45W AC adapter (19V DC, 2.37A)',
        fast_charging_w: 45,
      },
      camera: {
        front_camera: '720p HD camera with privacy shutter',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 6E (802.11ax) dual-band',
        usb: '1x USB 3.2 Gen 1 Type-C, 2x USB 3.2 Gen 1 Type-A, 1x USB 2.0 Type-A, 1x HDMI 1.4, 1x DC-in',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'ASUS SonicMaster built-in stereo speakers',
        headphone_jack_35mm: true,
        audio_features: 'Built-in array microphone with Cortana voice-recognition support, 3.5 mm combo jack',
      },
      regulatory: {
        certifications:
          'US MIL-STD 810H military-grade durability, ENERGY STAR 8.0, RoHS, TUV Rheinland low blue light',
      },
    },
    key_specs: {
      screen: '15.6" FHD (1920 x 1080) chống chói, 60Hz, 250 nit',
      chip: 'Intel Core i5-1335U (10 nhân / 12 luồng, tới 4.6 GHz)',
      ram: '16GB DDR4',
      storage: '512GB M.2 NVMe PCIe SSD',
      camera: '720p HD kèm màn trập riêng tư',
      battery: '42Wh, sạc 45W',
    },
    sources: {
      availability: ASUS_V15_X1504,
      design: ASUS_V15_X1504,
      display: ASUS_V15_X1504,
      hardware: ASUS_V15_X1504,
      battery: ASUS_V15_X1504,
      camera: ASUS_V15_X1504,
      connectivity: ASUS_V15_X1504,
      cellular: ASUS_V15_X1504,
      multimedia: ASUS_V15_X1504,
      regulatory: ASUS_V15_X1504,
      'regulatory.certifications': ASUS_V15_X1504,
    },
    aliases: [
      'Laptop ASUS Vivobook 15 X1504VA-NJ070W',
      'Laptop Asus VivoBook 15 X1504VA-NJ070W i5-1335U 16GB/512GB',
      'ASUS Vivobook 15 (X1504VA-NJ070W) 16GB 512GB',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Asus',
    model: 'Zenbook 14 UX3405CA-PZ188WS',
    variant_name: '1TB',
    model_key: 'asus:zenbook-14-ux3405ca-pz188ws:1024gb',
    name: 'ASUS Zenbook 14 OLED UX3405CA-PZ188WS 1TB',
    slug: 'asus-zenbook-14-ux3405ca-pz188ws-1024gb',
    description:
      'Laptop ASUS Zenbook 14 OLED UX3405CA-PZ188WS: Intel Core Ultra 7 255H (16 nhân, 16 luồng, tới 5.1 GHz) kèm NPU Intel AI Boost 13 TOPS và đồ họa Intel Arc, RAM 32GB LPDDR5X, SSD 1TB M.2 NVMe PCIe 4.0, màn hình ASUS Lumina OLED 14.0 inch 3K (2880 x 1800) 120Hz 100% DCI-P3, 2 cổng Thunderbolt 4, Wi-Fi 7, pin 75Wh, vỏ kim loại mỏng 14.9 mm nhẹ 1.20 kg.',
    ram_gb: 32,
    storage_gb: 1024,
    screen_size_inch: 14,
    battery_mah: null,
    has_5g: false,
    colors: ['Xanh lam trầm'],
    images: [
      'https://dlcdnwebimgs.asus.com/gain/838fbdac-6d10-4190-8e52-d4b9463f5d23/w800/fwebp',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status: 'Listed on ASUS Vietnam (Zenbook 14 OLED UX3405CA series)',
      },
      design: {
        dimensions: '312.4 x 220.1 x 14.9 mm',
        weight_g: 1200,
        materials: 'All-metal aluminium chassis',
        resistance: 'US MIL-STD 810H military-grade standard',
        biometrics: 'FHD IR camera for Windows Hello facial recognition with privacy shutter',
        keys: 'Backlit Chiclet keyboard, 1.4 mm key travel, Precision Touchpad, Copilot key',
        colors: ['Xanh lam trầm'],
      },
      display: {
        size_inch: 14,
        type: 'OLED, 16:10, 0.2 ms response time, 500 nits / 1000 nits HDR peak, 100% DCI-P3',
        resolution: '2880 x 1800 pixels (3K)',
        refresh_rate_hz: 120,
        features:
          'VESA Certified DisplayHDR True Black 1000, 1.07 billion colors, 87% screen-to-body ratio, TUV Rheinland and SGS Eye Care',
      },
      hardware: {
        chipset: 'Intel Core Ultra 7 Processor 255H + Intel AI Boost NPU (up to 13 TOPS)',
        cpu: '16 cores, 16 threads, 2.0 GHz base / up to 5.1 GHz boost, 24MB Cache',
        gpu: 'Intel Arc Graphics; 32GB LPDDR5X onboard dual-channel memory',
        ram_gb: 32,
        storage_gb: 1024,
        storage_expansion: '1x M.2 2280 PCIe 4.0x4 slot',
        os: 'Windows 11 Home',
      },
      battery: {
        type: '75Wh, 4-cell (2S2P) Li-ion',
        charging: '65W USB Type-C AC adapter (20V DC, 3.25A)',
        fast_charging_w: 65,
      },
      camera: {
        front_camera: 'FHD IR camera supporting Windows Hello with privacy shutter',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Wi-Fi 7 (802.11be) tri-band 2x2',
        usb: '2x Thunderbolt 4 (DisplayPort / Power Delivery, up to 40Gbps), 1x USB 3.2 Gen 1 Type-A (5Gbps), 1x HDMI 2.1 TMDS',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Built-in speakers with Smart Amp technology',
        headphone_jack_35mm: true,
        audio_features: 'Built-in array microphone, Harman Kardon / Dolby Atmos audio, 3.5 mm combo jack',
      },
      regulatory: {
        certifications:
          'US MIL-STD 810H military-grade standard, VESA DisplayHDR True Black 1000, TUV Rheinland, SGS Eye Care',
      },
    },
    key_specs: {
      screen: '14.0" 3K (2880 x 1800) OLED 16:10, 120Hz, 100% DCI-P3',
      chip: 'Intel Core Ultra 7 255H + Intel Arc Graphics + NPU 13 TOPS',
      ram: '32GB LPDDR5X',
      storage: '1TB PCIe 4.0 NVMe SSD',
      camera: 'FHD IR hỗ trợ Windows Hello, màn trập riêng tư',
      battery: '75Wh, sạc USB-C 65W',
    },
    sources: {
      availability: ASUS_ZEN14_UX3405,
      design: ASUS_ZEN14_UX3405,
      display: ASUS_ZEN14_UX3405,
      hardware: ASUS_ZEN14_UX3405,
      battery: ASUS_ZEN14_UX3405,
      camera: ASUS_ZEN14_UX3405,
      connectivity: ASUS_ZEN14_UX3405,
      cellular: ASUS_ZEN14_UX3405,
      multimedia: ASUS_ZEN14_UX3405,
      regulatory: ASUS_ZEN14_UX3405,
      'regulatory.certifications': ASUS_ZEN14_UX3405,
    },
    aliases: [
      'Laptop ASUS Zenbook 14 OLED UX3405CA-PZ188WS',
      'ASUS Zenbook 14 UX3405CA-PZ188WS 32GB/1TB',
      'Laptop AI ASUS Zenbook 14 OLED (UX3405CA-PZ188WS) Ultra 7 255H',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Asus',
    model: 'TUF Gaming A15 FA507NUR-LP101W',
    variant_name: '512GB',
    model_key: 'asus:tuf-gaming-a15-fa507nur-lp101w:512gb',
    name: 'ASUS TUF Gaming A15 FA507NUR-LP101W 512GB',
    slug: 'asus-tuf-gaming-a15-fa507nur-lp101w-512gb',
    description:
      'Laptop Gaming ASUS TUF Gaming A15 FA507NUR-LP101W: vi xử lý AMD Ryzen 7 7435HS (8 nhân, 16 luồng, tối đa 4.5 GHz), GPU NVIDIA GeForce RTX 4050 6GB GDDR6 TGP tối đa 140W kèm MUX Switch + NVIDIA Advanced Optimus, RAM 16GB DDR5-4800, SSD 512GB PCIe 4.0, màn hình 15.6 inch FHD 144Hz 100% sRGB G-Sync, pin 90Wh.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 15.6,
    battery_mah: null,
    has_5g: false,
    colors: [],
    images: [
      'https://dlcdnwebimgs.asus.com/gain/4cc342ab-c4fa-42a9-8619-a340f6119bec/w800/fwebp',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status: 'Listed on ASUS Vietnam (TUF Gaming A15 FA507NUR series)',
      },
      design: {
        dimensions: '354 x 251 x 22.4-24.9 mm',
        weight_g: 2200,
        resistance: 'MIL-STD-810H military-grade durability',
        keys: 'Backlit Chiclet keyboard 1-Zone RGB with numeric keypad, Touchpad',
      },
      display: {
        size_inch: 15.6,
        type: 'IPS-level, anti-glare, 250 nits, 100% sRGB',
        resolution: '1920 x 1080 pixels (Full HD)',
        refresh_rate_hz: 144,
        features: 'NVIDIA G-Sync, MUX Switch + NVIDIA Advanced Optimus',
      },
      hardware: {
        chipset: 'AMD Ryzen 7 7435HS',
        cpu: '8 cores, 16 threads, 3.1 GHz base / up to 4.5 GHz boost, 20MB Cache',
        gpu: 'NVIDIA GeForce RTX 4050 Laptop GPU 6GB GDDR6, up to 140W (115W + 25W Dynamic Boost); 16GB DDR5-4800 SO-DIMM',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: '2x DDR5 SO-DIMM slots (up to 32GB), 2x M.2 PCIe slots',
        os: 'Windows 11 Home',
      },
      battery: {
        type: '90Wh, 4-cell (4S1P) Li-ion',
        charging: '240W AC adapter (20V DC, 12A); USB-C Power Delivery supported',
        fast_charging_w: 240,
      },
      camera: {
        front_camera: '720p HD webcam',
      },
      connectivity: {
        bluetooth: '5.2',
        wlan: 'Wi-Fi 6 (802.11ax) dual-band 2x2',
        usb: '1x USB 3.2 Gen 2 Type-C (DisplayPort / Power Delivery / G-Sync, 10Gbps), 1x USB 3.2 Gen 2 Type-C (10Gbps), 2x USB 3.2 Gen 1 Type-A (5Gbps), 1x HDMI 2.1 FRL, 1x RJ-45 Gigabit LAN',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: '2-speaker system with Dolby Atmos',
        headphone_jack_35mm: true,
        audio_features:
          'AI noise-canceling technology, Hi-Res certification (for headphones), built-in array microphone, 3.5 mm combo jack',
      },
      regulatory: {
        certifications: 'MIL-STD-810H military-grade durability, ENERGY STAR, EPEAT',
      },
    },
    key_specs: {
      screen: '15.6" FHD (1920 x 1080) IPS-level, 144Hz, 100% sRGB, G-Sync',
      chip: 'AMD Ryzen 7 7435HS + NVIDIA GeForce RTX 4050 6GB (140W)',
      ram: '16GB DDR5-4800',
      storage: '512GB PCIe 4.0 NVMe SSD',
      camera: '720p HD webcam',
      battery: '90Wh, sạc 240W',
    },
    sources: {
      availability: ASUS_TUF_A15_FA507,
      design: ASUS_TUF_A15_FA507,
      display: ASUS_TUF_A15_FA507,
      hardware: ASUS_TUF_A15_FA507,
      battery: ASUS_TUF_A15_FA507,
      camera: ASUS_TUF_A15_FA507,
      connectivity: ASUS_TUF_A15_FA507,
      cellular: ASUS_TUF_A15_FA507,
      multimedia: ASUS_TUF_A15_FA507,
      regulatory: ASUS_TUF_A15_FA507,
      'regulatory.certifications': ASUS_TUF_A15_FA507,
    },
    aliases: [
      'Laptop Gaming ASUS TUF Gaming A15 FA507NUR-LP101W',
      'Laptop ASUS TUF Gaming A15 FA507NUR-LP101W 16GB/512GB',
      'ASUS TUF Gaming A15 (FA507NUR-LP101W) R7-7435HS RTX 4050',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Asus',
    model: 'TUF Gaming F16 FX607VU-RL045W',
    variant_name: '512GB',
    model_key: 'asus:tuf-gaming-f16-fx607vu-rl045w:512gb',
    name: 'ASUS TUF Gaming F16 FX607VU-RL045W 512GB',
    slug: 'asus-tuf-gaming-f16-fx607vu-rl045w-512gb',
    description:
      'Laptop Gaming ASUS TUF Gaming F16 FX607VU-RL045W: vi xử lý Intel Core 5 210H (8 nhân, 12 luồng, tới 4.8 GHz), GPU NVIDIA GeForce RTX 4050 6GB GDDR6 TGP tối đa 140W (194 AI TOPS), RAM 16GB DDR5-5600, SSD 512GB PCIe 4.0, màn hình 16.0 inch WUXGA (1920 x 1200) 16:10 144Hz G-Sync kèm MUX Switch + Advanced Optimus, cổng Thunderbolt 4.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 16,
    battery_mah: null,
    has_5g: false,
    colors: [],
    images: [
      'https://dlcdnwebimgs.asus.com/gain/f69cfad3-af20-403e-ad93-1ffb91604d82/w800/fwebp',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status: 'Listed on ASUS official tech specs (TUF Gaming F16 FX607VU series)',
      },
      design: {
        dimensions: '354 x 251 x 22.1-26.7 mm',
        weight_g: 2200,
        resistance: 'MIL-STD-810H military-grade durability',
        keys: 'Backlit Chiclet keyboard 1-Zone RGB with Copilot key and numeric keypad, Touchpad',
      },
      display: {
        size_inch: 16,
        type: 'IPS-level, 16:10, anti-glare, 300 nits',
        resolution: '1920 x 1200 pixels (WUXGA)',
        refresh_rate_hz: 144,
        features: 'NVIDIA G-Sync, MUX Switch + NVIDIA Advanced Optimus',
      },
      hardware: {
        chipset: 'Intel Core 5 Processor 210H',
        cpu: '8 cores, 12 threads, 2.2 GHz base / up to 4.8 GHz boost, 12MB Cache',
        gpu: 'NVIDIA GeForce RTX 4050 Laptop GPU (194 AI TOPS) 6GB GDDR6, 2420 MHz at 140W (115W + 25W Dynamic Boost); 16GB DDR5-5600 SO-DIMM',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: '2x DDR5 SO-DIMM slots (up to 64GB), 2x M.2 PCIe slots',
        os: 'Windows 11 Home',
      },
      battery: {
        type: '56Wh, 4-cell (4S1P) Li-ion',
        charging: '240W AC adapter; USB-C Power Delivery supported',
        fast_charging_w: 240,
      },
      camera: {
        front_camera: '720p HD camera',
      },
      connectivity: {
        bluetooth: '5.2',
        wlan: 'Wi-Fi 6 (802.11ax) dual-band 2x2',
        usb: '1x Thunderbolt 4 (DisplayPort, up to 40Gbps), 1x USB 3.2 Gen 2 Type-C (DisplayPort / Power Delivery / G-Sync, 10Gbps), 2x USB 3.2 Gen 1 Type-A (5Gbps), 1x HDMI 2.1 FRL, 1x RJ-45 LAN',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: '2-speaker system with Dolby Atmos',
        headphone_jack_35mm: true,
        audio_features:
          'AI noise-canceling technology, Hi-Res certification (for headphones), built-in array microphone, 3.5 mm combo audio jack',
      },
      regulatory: {
        certifications: 'MIL-STD-810H military-grade durability, ENERGY STAR',
      },
    },
    key_specs: {
      screen: '16.0" WUXGA (1920 x 1200) 16:10 IPS-level, 144Hz, G-Sync',
      chip: 'Intel Core 5 210H + NVIDIA GeForce RTX 4050 6GB (140W)',
      ram: '16GB DDR5-5600',
      storage: '512GB PCIe 4.0 NVMe SSD',
      camera: '720p HD webcam',
      battery: '56Wh, sạc 240W',
    },
    sources: {
      availability: ASUS_TUF_F16_FX607,
      design: ASUS_TUF_F16_FX607,
      display: ASUS_TUF_F16_FX607,
      hardware: ASUS_TUF_F16_FX607,
      battery: ASUS_TUF_F16_FX607,
      camera: ASUS_TUF_F16_FX607,
      connectivity: ASUS_TUF_F16_FX607,
      cellular: ASUS_TUF_F16_FX607,
      multimedia: ASUS_TUF_F16_FX607,
      regulatory: ASUS_TUF_F16_FX607,
      'regulatory.certifications': ASUS_TUF_F16_FX607,
    },
    aliases: [
      'Laptop Gaming ASUS TUF Gaming F16 FX607VU-RL045W',
      'Laptop ASUS TUF Gaming F16 FX607VU-RL045W 16GB/512GB',
      'ASUS TUF Gaming F16 (FX607VU-RL045W) Core 5 210H RTX 4050',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Acer',
    model: 'Aspire Lite 16 AL16-51P-55N7',
    variant_name: '512GB',
    model_key: 'acer:aspire-lite-16-al16-51p-55n7:512gb',
    name: 'Acer Aspire Lite 16 AL16-51P-55N7 512GB',
    slug: 'acer-aspire-lite-16-al16-51p-55n7-512gb',
    description:
      'Laptop Acer Aspire Lite 16 AL16-51P-55N7 (NX.KX0SV.001): vi xử lý Intel Core i5-1235U (10 nhân, 12 luồng, tới 4.4 GHz), RAM 16GB DDR5-4800 (nâng cấp tới 64GB), SSD 512GB PCIe NVMe, màn hình lớn 16.0 inch WUXGA (1920 x 1200) tỉ lệ 16:10 IPS 300 nit Acer ComfyView, camera FHD, pin 58Wh, trọng lượng 1.70 kg.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 16,
    battery_mah: null,
    has_5g: false,
    colors: ['Steel Gray'],
    images: [
      'https://www.acervietnam.com.vn/wp-content/uploads/2024/01/Acer-Aspire-Lite-16-AL16-51P.webp',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status: 'Listed on Acer Vietnam Store (part number NX.KX0SV.001)',
      },
      design: {
        weight_g: 1700,
        keys: 'Full-size keyboard with numeric keypad, multi-touch precision touchpad',
        colors: ['Steel Gray'],
      },
      display: {
        size_inch: 16,
        type: 'IPS LCD, 16:10, 300 nits, Acer ComfyView anti-glare',
        resolution: '1920 x 1200 pixels (WUXGA)',
        refresh_rate_hz: 60,
      },
      hardware: {
        chipset: 'Intel Core i5-1235U',
        cpu: '10 cores, 12 threads, up to 4.4 GHz, 12MB Intel Smart Cache',
        gpu: 'Intel UHD Graphics; 16GB DDR5-4800 MHz SO-DIMM RAM',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: 'DDR5 SO-DIMM expandable up to 64GB; M.2 PCIe NVMe SSD expandable up to 2TB',
        os: 'Windows 11 Home Single Language',
      },
      battery: {
        type: '58Wh, 3-cell Li-ion battery',
      },
      camera: {
        front_camera: 'FHD 1080p webcam',
      },
      connectivity: {
        bluetooth: '5.1',
        wlan: 'Wi-Fi 6 (802.11ax)',
        usb: '1x USB 3.2 Gen 2 Type-C (DisplayPort / Power Delivery), 3x USB 3.2 Gen 1 Type-A, 1x HDMI 1.4, microSD card reader',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Built-in stereo speakers',
        headphone_jack_35mm: true,
        audio_features: 'Built-in dual microphones, 3.5 mm audio combo jack',
      },
      regulatory: {
        certifications: 'Acer Vietnam official part number NX.KX0SV.001',
      },
    },
    key_specs: {
      screen: '16.0" WUXGA (1920 x 1200) 16:10 IPS, 60Hz, 300 nit',
      chip: 'Intel Core i5-1235U (10 nhân / 12 luồng, tới 4.4 GHz)',
      ram: '16GB DDR5-4800',
      storage: '512GB PCIe NVMe SSD',
      camera: 'FHD 1080p webcam',
      battery: '58Wh, 3-cell Li-ion',
    },
    sources: {
      availability: ACER_ASPIRELITE16_AL16,
      design: ACER_ASPIRELITE16_AL16,
      display: ACER_ASPIRELITE16_AL16,
      hardware: ACER_ASPIRELITE16_AL16,
      battery: ACER_ASPIRELITE16_AL16,
      camera: ACER_ASPIRELITE16_AL16,
      connectivity: ACER_ASPIRELITE16_AL16,
      cellular: ACER_ASPIRELITE16_AL16,
      multimedia: ACER_ASPIRELITE16_AL16,
      regulatory: ACER_ASPIRELITE16_AL16,
      'regulatory.certifications': ACER_ASPIRELITE16_AL16,
    },
    aliases: [
      'Laptop Acer Aspire Lite 16 AL16-51P-55N7',
      'Acer Aspire Lite 16 (AL16-51P-55N7) i5-1235U 16GB/512GB',
      'Máy tính xách tay Acer Aspire Lite 16 AL16-51P-55N7',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Acer',
    model: 'Nitro V 15 ANV15-51-76B9',
    variant_name: '512GB',
    model_key: 'acer:nitro-v-15-anv15-51-76b9:512gb',
    name: 'Acer Nitro V 15 ANV15-51-76B9 512GB',
    slug: 'acer-nitro-v-15-anv15-51-76b9-512gb',
    description:
      'Laptop Gaming Acer Nitro V 15 ProPanel ANV15-51-76B9: vi xử lý Intel Core i7-13620H (10 nhân, 16 luồng, tối đa 4.9 GHz), GPU NVIDIA GeForce RTX 4050 6GB GDDR6 (75W), RAM 16GB DDR5-5200, SSD 512GB PCIe Gen4 NVMe, màn hình 15.6 inch FHD IPS 180Hz 100% sRGB 300 nit, cổng Thunderbolt 4, pin 57Wh.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 15.6,
    battery_mah: null,
    has_5g: false,
    colors: ['Obsidian Black'],
    images: [
      'https://www.acervietnam.com.vn/wp-content/uploads/2024/07/acer-nitro-v-15-anv15-51-non-fingerprint-with-backlit-on-wp-logo-black-03-custom-1.png',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status: 'Listed on Acer Vietnam Store (Nitro V 15 ProPanel ANV15-51-76B9)',
      },
      design: {
        dimensions: '362.3 x 239.89 x 22.9-26.9 mm',
        weight_g: 2100,
        keys: 'Backlit keyboard with numeric keypad and NitroSense key, multi-gesture touchpad',
        colors: ['Obsidian Black'],
      },
      display: {
        size_inch: 15.6,
        type: 'IPS LCD, 100% sRGB, 300 nits, Acer ComfyView anti-glare',
        resolution: '1920 x 1080 pixels (Full HD)',
        refresh_rate_hz: 180,
      },
      hardware: {
        chipset: 'Intel Core i7-13620H',
        cpu: '10 cores (6P + 4E), 16 threads, up to 4.9 GHz, 24MB Intel Smart Cache',
        gpu: 'NVIDIA GeForce RTX 4050 6GB GDDR6 (75W); 16GB DDR5-5200 SO-DIMM RAM',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: '2x DDR5 SO-DIMM slots; 2x M.2 PCIe NVMe SSD slots',
        os: 'Windows 11 Home Single Language',
      },
      battery: {
        type: '57Wh, 4-cell Li-ion battery',
        charging: '135W AC power adapter',
        fast_charging_w: 135,
      },
      camera: {
        front_camera: '720p HD webcam with Acer PurifiedVoice dual microphones',
      },
      connectivity: {
        bluetooth: '5.1',
        wlan: 'Wi-Fi 6 (802.11ax 2x2)',
        usb: '1x USB Type-C Thunderbolt 4, 3x USB 3.2 Gen 1 Type-A, 1x HDMI 2.1, 1x RJ-45 Gigabit Ethernet',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Stereo speakers with DTS:X Ultra Audio',
        headphone_jack_35mm: true,
        audio_features: 'DTS:X Ultra, Acer TrueHarmony, Acer PurifiedVoice AI noise reduction, 3.5 mm combo jack',
      },
      regulatory: {
        certifications: 'Acer Vietnam official Nitro V 15 ProPanel series',
      },
    },
    key_specs: {
      screen: '15.6" FHD (1920 x 1080) IPS, 180Hz, 100% sRGB, 300 nit',
      chip: 'Intel Core i7-13620H + NVIDIA GeForce RTX 4050 6GB',
      ram: '16GB DDR5-5200',
      storage: '512GB PCIe Gen4 NVMe SSD',
      camera: '720p HD webcam',
      battery: '57Wh, sạc 135W',
    },
    sources: {
      availability: ACER_NITROV15_ANV15,
      design: ACER_NITROV15_ANV15,
      display: ACER_NITROV15_ANV15,
      hardware: ACER_NITROV15_ANV15,
      battery: ACER_NITROV15_ANV15,
      camera: ACER_NITROV15_ANV15,
      connectivity: ACER_NITROV15_ANV15,
      cellular: ACER_NITROV15_ANV15,
      multimedia: ACER_NITROV15_ANV15,
      regulatory: ACER_NITROV15_ANV15,
      'regulatory.certifications': ACER_NITROV15_ANV15,
    },
    aliases: [
      'Laptop Gaming Acer Nitro V 15 ProPanel ANV15-51-76B9',
      'Laptop Gaming Acer Nitro ProPanel ANV15-51-76B9',
      'Laptop Acer Nitro V ANV15-51-76B9 i7-13620H 16GB/512GB',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Lenovo',
    model: 'IdeaPad Slim 3 15IAH8 83ER000EVN',
    variant_name: '512GB',
    model_key: 'lenovo:ideapad-slim-3-15iah8-83er000evn:512gb',
    name: 'Lenovo IdeaPad Slim 3 15IAH8 83ER000EVN 512GB',
    slug: 'lenovo-ideapad-slim-3-15iah8-83er000evn-512gb',
    description:
      'Laptop Lenovo IdeaPad Slim 3 15IAH8 (83ER000EVN, Lenovo PSREF Vietnam): Intel Core i5-12450H (8 nhân, 12 luồng, tới 4.4 GHz), RAM 16GB LPDDR5-4800 kênh đôi hàn trên bo mạch, SSD 512GB PCIe 4.0x4, màn hình 15.6 inch FHD IPS 300 nit chống chói, cảm biến vân tay tích hợp nút nguồn, camera FHD 1080p có màn trập, pin 47Wh sạc 65W, nhẹ 1.62 kg.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 15.6,
    battery_mah: null,
    has_5g: false,
    colors: ['Arctic Grey'],
    images: [
      'https://psrefstuff.lenovo.com/syspool/Sys/Image/IdeaPad/IdeaPad_Slim_3_15IAH8/Compressedimage/IdeaPad_Slim_3_15IAH8_CT1_03.png',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        announced: '2023-07-25',
        status: 'Listed on Lenovo PSREF for Vietnam (Model 83ER000EVN, Machine Type 83ER)',
      },
      design: {
        dimensions: '359.3 x 235 x 17.9 mm',
        weight_g: 1620,
        materials: 'PC-ABS (top and bottom), IMR surface treatment',
        resistance: 'MIL-STD-810H military test passed (21 test items)',
        biometrics: 'Touch-style fingerprint reader integrated in power button',
        keys: 'Non-backlit keyboard with numeric keypad; buttonless Mylar multi-touch Precision Touchpad (69 x 104 mm)',
        colors: ['Arctic Grey'],
      },
      display: {
        size_inch: 15.6,
        type: 'IPS, 300 nits, anti-glare',
        resolution: '1920 x 1080 pixels (Full HD)',
        features: '88% active area ratio, TUV Rheinland Low Blue Light (Software Solution), non-touch',
      },
      hardware: {
        chipset: 'Intel Core i5-12450H (Intel SoC Platform)',
        cpu: '8 cores (4P + 4E) / 12 threads, P-core 2.0 / 4.4 GHz, E-core 1.5 / 3.3 GHz, 12MB Intel Smart Cache',
        gpu: 'Integrated Intel UHD Graphics; 16GB soldered LPDDR5-4800 dual-channel memory',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: 'One M.2 PCIe 4.0 x4 slot (up to 1TB M.2 2242 SSD); SD card reader',
        os: 'Windows 11 Home Single Language',
      },
      battery: {
        type: '47Wh integrated battery',
        charging: '65W round tip (3-pin) AC adapter; USB-C Power Delivery supported',
        fast_charging_w: 65,
      },
      camera: {
        front_camera: 'FHD 1080p camera with privacy shutter',
      },
      connectivity: {
        bluetooth: '5.2',
        wlan: 'Wi-Fi 6 (802.11ax 2x2)',
        usb: '1x USB-C 3.2 Gen 1 (data transfer, Power Delivery, DisplayPort 1.2), 2x USB 3.2 Gen 1, 1x HDMI 1.4, 1x SD card reader',
        other: 'Firmware TPM 2.0 enabled',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'User-facing stereo speakers, 1.5W x2, optimized with Dolby Audio',
        headphone_jack_35mm: true,
        audio_features: 'HD Audio, dual-microphone array, 3.5 mm headphone/microphone combo jack',
      },
      regulatory: {
        certifications:
          'ENERGY STAR 9.0, EPEAT Silver Registered, ErP Lot 6/26, RoHS compliant, MIL-STD-810H (21 test items), TUV Rheinland Low Blue Light',
      },
    },
    key_specs: {
      screen: '15.6" FHD (1920 x 1080) IPS, 300 nit, chống chói',
      chip: 'Intel Core i5-12450H (8 nhân / 12 luồng, tới 4.4 GHz)',
      ram: '16GB LPDDR5-4800',
      storage: '512GB PCIe 4.0x4 NVMe SSD',
      camera: 'FHD 1080p kèm màn trập riêng tư',
      battery: '47Wh, sạc 65W',
    },
    sources: {
      availability: LENOVO_SLIM3_15IAH8,
      design: LENOVO_SLIM3_15IAH8,
      'design.resistance': LENOVO_SLIM3_15IAH8_PDF,
      display: LENOVO_SLIM3_15IAH8,
      hardware: LENOVO_SLIM3_15IAH8,
      battery: LENOVO_SLIM3_15IAH8,
      camera: LENOVO_SLIM3_15IAH8,
      connectivity: LENOVO_SLIM3_15IAH8,
      cellular: LENOVO_SLIM3_15IAH8,
      multimedia: LENOVO_SLIM3_15IAH8,
      regulatory: LENOVO_SLIM3_15IAH8,
      'regulatory.certifications': LENOVO_SLIM3_15IAH8,
    },
    aliases: [
      'Laptop Lenovo IdeaPad Slim 3 15IAH8 83ER000EVN',
      'Lenovo IdeaPad Slim 3 15IAH8 (83ER000EVN) i5-12450H 16GB/512GB',
      'Laptop Lenovo IdeaPad Slim 3 15IAH8 - 83ER000EVN',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Lenovo',
    model: 'ThinkBook 14 G6 IRL 21KG00BQVN',
    variant_name: '512GB',
    model_key: 'lenovo:thinkbook-14-g6-irl-21kg00bqvn:512gb',
    name: 'Lenovo ThinkBook 14 G6 IRL 21KG00BQVN 512GB',
    slug: 'lenovo-thinkbook-14-g6-irl-21kg00bqvn-512gb',
    description:
      'Laptop doanh nhân Lenovo ThinkBook 14 G6 IRL (21KG00BQVN, Lenovo PSREF Vietnam): Intel Core i7-1355U (10 nhân, 12 luồng, tới 5.0 GHz), đồ họa Intel Iris Xe, RAM 16GB (2x8GB) DDR5-5200 nâng cấp tới 64GB, SSD 512GB PCIe 4.0x4 (2 khe M.2 2280), màn hình 14 inch WUXGA IPS 300 nit 100% sRGB, vỏ nhôm hai mặt đạt chuẩn MIL-STD-810H, cổng Thunderbolt 4 và RJ-45, nhẹ 1.38 kg.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 14,
    battery_mah: null,
    has_5g: false,
    colors: ['Arctic Grey'],
    images: [
      'https://psrefstuff.lenovo.com/syspool/Sys/Image/ThinkBook/ThinkBook_14_G6_IRL/Compressedimage/ThinkBook_14_G6_IRL_CT1_01.png',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        announced: '2023-11-10',
        status: 'Listed on Lenovo PSREF for Vietnam (Model 21KG00BQVN, Machine Type 21KG)',
      },
      design: {
        dimensions: '313.5 x 224 x 16.9 mm',
        weight_g: 1380,
        materials: 'Aluminium (top and bottom), anodizing sandblasting',
        resistance: 'MIL-STD-810H military test passed',
        biometrics: 'Touch-style fingerprint reader integrated in power button',
        keys: 'Backlit keyboard; buttonless Mylar multi-touch Precision Touchpad (75 x 120 mm)',
        colors: ['Arctic Grey'],
      },
      display: {
        size_inch: 14,
        type: 'IPS, 300 nits, anti-glare, 100% sRGB',
        resolution: '1920 x 1200 pixels (WUXGA)',
        features: '90% screen-to-body ratio, Eyesafe Certified 2.0, TUV Rheinland Low Blue Light (Hardware Solution)',
      },
      hardware: {
        chipset: 'Intel Core i7-1355U (Intel SoC Platform)',
        cpu: '10 cores (2P + 8E) / 12 threads, P-core up to 5.0 GHz, E-core up to 3.7 GHz, 12MB Intel Smart Cache',
        gpu: 'Integrated Intel Iris Xe Graphics; 2x 8GB SODIMM DDR5-5200 dual-channel memory',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion:
          '2x DDR5 SODIMM slots (up to 64GB DDR5-5200); 2x M.2 2280 PCIe 4.0 x4 slots (up to 2x 2TB M.2 2280 SSD); SD card reader',
        os: 'Windows 11 Home Single Language',
      },
      battery: {
        type: '45Wh integrated battery',
        charging: '65W USB-C (3-pin) AC power adapter',
        fast_charging_w: 65,
      },
      camera: {
        front_camera: 'FHD 1080p camera with privacy shutter',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 6E (802.11ax 2x2)',
        usb: '1x Thunderbolt 4 / USB4 40Gbps (USB PD 3.0, DisplayPort 1.4), 1x USB-C 3.2 Gen 2 (USB PD 3.0, DisplayPort 1.4), 2x USB-A 3.2 Gen 1 (one Always On), 1x HDMI 2.1 (4K/60Hz), 1x RJ-45 Gigabit Ethernet, 1x SD card reader',
        other: 'Firmware TPM 2.0 enabled, Kensington Nano Security Slot',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Stereo speakers, 2W x2, Dolby Audio',
        headphone_jack_35mm: true,
        audio_features: 'Realtek ALC3287 HD Audio codec, dual-microphone array, 3.5 mm combo jack',
      },
      regulatory: {
        certifications:
          'ENERGY STAR 9.0, EPEAT Gold Registered, ErP Lot 6/26, TCO Certified 9.0, RoHS compliant, MIL-STD-810H, Eyesafe Certified 2.0',
      },
    },
    key_specs: {
      screen: '14.0" WUXGA (1920 x 1200) IPS, 100% sRGB, 300 nit',
      chip: 'Intel Core i7-1355U (10 nhân / 12 luồng, tới 5.0 GHz) + Iris Xe',
      ram: '16GB DDR5-5200 (2x8GB, 2 khe SODIMM)',
      storage: '512GB PCIe 4.0x4 NVMe SSD',
      camera: 'FHD 1080p kèm màn trập riêng tư',
      battery: '45Wh, sạc USB-C 65W',
    },
    sources: {
      availability: LENOVO_TB14_G6_IRL,
      design: LENOVO_TB14_G6_IRL,
      'design.resistance': LENOVO_TB14_G6_IRL_PDF,
      display: LENOVO_TB14_G6_IRL,
      hardware: LENOVO_TB14_G6_IRL,
      battery: LENOVO_TB14_G6_IRL,
      camera: LENOVO_TB14_G6_IRL,
      connectivity: LENOVO_TB14_G6_IRL,
      cellular: LENOVO_TB14_G6_IRL,
      multimedia: LENOVO_TB14_G6_IRL,
      regulatory: LENOVO_TB14_G6_IRL,
      'regulatory.certifications': LENOVO_TB14_G6_IRL,
    },
    aliases: [
      'Laptop Lenovo ThinkBook 14 G6 IRL 21KG00BQVN',
      'Lenovo ThinkBook 14 G6 IRL (21KG00BQVN) i7-1355U 16GB/512GB',
      'Laptop Lenovo ThinkBook 14 G6 IRL - 21KG00BQVN',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Lenovo',
    model: 'LOQ 15ARP9 83JC007HVN',
    variant_name: '512GB',
    model_key: 'lenovo:loq-15arp9-83jc007hvn:512gb',
    name: 'Lenovo LOQ 15ARP9 83JC007HVN 512GB',
    slug: 'lenovo-loq-15arp9-83jc007hvn-512gb',
    description:
      'Laptop Gaming Lenovo LOQ 15ARP9 (83JC007HVN, Lenovo PSREF Vietnam): AMD Ryzen 5 7235HS kèm chip AI Lenovo LA1, GPU NVIDIA GeForce RTX 3050 6GB GDDR6 (TGP 95W), RAM 12GB DDR5-4800 (2 khe SODIMM nâng cấp tới 32GB), SSD 512GB PCIe 4.0x4, màn hình 15.6 inch FHD IPS 144Hz 100% sRGB hỗ trợ G-Sync, pin 60Wh sạc 170W.',
    ram_gb: 12,
    storage_gb: 512,
    screen_size_inch: 15.6,
    battery_mah: null,
    has_5g: false,
    colors: ['Luna Grey'],
    images: [
      'https://psrefstuff.lenovo.com/syspool/Sys/Image/LOQ/LOQ_15ARP9/Compressedimage/LOQ_15ARP9_CT1_10.png',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        announced: '2024-05-03',
        status: 'Listed on Lenovo PSREF for Vietnam (Model 83JC007HVN, Machine Type 83JC)',
      },
      design: {
        dimensions: '359.86 x 258.7 x 21.9-23.9 mm',
        weight_g: 2380,
        materials: 'PC-ABS (top and bottom)',
        keys: 'White backlit keyboard with numeric keypad; buttonless Mylar Precision Touchpad (75 x 120 mm)',
        colors: ['Luna Grey'],
      },
      display: {
        size_inch: 15.6,
        type: 'IPS, 300 nits, anti-glare, 100% sRGB',
        resolution: '1920 x 1080 pixels (Full HD)',
        refresh_rate_hz: 144,
        features: 'NVIDIA G-Sync, 88% active area ratio, TUV Rheinland Low Blue Light (Software Solution)',
      },
      hardware: {
        chipset: 'AMD Ryzen 5 7235HS + Lenovo LA1 AI Chip (AMD SoC Platform)',
        cpu: '4 cores / 8 threads, 3.2 / 4.2 GHz, 2MB L2 / 8MB L3 Cache',
        gpu: 'NVIDIA GeForce RTX 3050 6GB GDDR6, Boost Clock 1732 MHz, TGP 95W; 1x 12GB SODIMM DDR5-4800',
        ram_gb: 12,
        storage_gb: 512,
        storage_expansion:
          '2x DDR5 SODIMM slots (dual-channel, up to 32GB DDR5-4800); 2x M.2 2280 PCIe 4.0 x4 slots',
        os: 'Windows 11 Home Single Language',
      },
      battery: {
        type: '60Wh integrated battery',
        charging: '170W Slim Tip (3-pin) AC adapter; USB-C supports Lenovo PD 140W',
        fast_charging_w: 170,
      },
      camera: {
        front_camera: 'HD 720p camera with E-shutter',
      },
      connectivity: {
        bluetooth: '5.2',
        wlan: 'Wi-Fi 6 (802.11ax 2x2)',
        usb: '1x USB-C (10Gbps / USB 3.2 Gen 2, Lenovo PD 140W, DisplayPort 1.4), 3x USB-A (5Gbps / USB 3.2 Gen 1), 1x HDMI 2.1 (up to 8K/60Hz), 1x RJ-45 Gigabit Ethernet (100/1000M)',
        other: 'Firmware TPM 2.0 enabled, E-shutter',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Stereo speakers, 2W x2, optimized with Nahimic Audio',
        headphone_jack_35mm: true,
        audio_features: 'Realtek ALC3287 HD Audio codec, dual-microphone array, 3.5 mm combo jack',
      },
      regulatory: {
        certifications:
          'ErP Lot 3, RoHS compliant, TUV Rheinland Low Blue Light (Software Solution)',
      },
    },
    key_specs: {
      screen: '15.6" FHD (1920 x 1080) IPS, 144Hz, 100% sRGB, G-Sync',
      chip: 'AMD Ryzen 5 7235HS + NVIDIA GeForce RTX 3050 6GB (95W)',
      ram: '12GB DDR5-4800 (2 khe SODIMM)',
      storage: '512GB PCIe 4.0x4 NVMe SSD',
      camera: 'HD 720p kèm E-shutter',
      battery: '60Wh, sạc 170W',
    },
    sources: {
      availability: LENOVO_LOQ_15ARP9,
      design: LENOVO_LOQ_15ARP9,
      display: LENOVO_LOQ_15ARP9,
      hardware: LENOVO_LOQ_15ARP9,
      battery: LENOVO_LOQ_15ARP9,
      camera: LENOVO_LOQ_15ARP9,
      connectivity: LENOVO_LOQ_15ARP9,
      cellular: LENOVO_LOQ_15ARP9,
      multimedia: LENOVO_LOQ_15ARP9,
      regulatory: LENOVO_LOQ_15ARP9_PDF,
      'regulatory.certifications': LENOVO_LOQ_15ARP9_PDF,
    },
    aliases: [
      'Laptop Gaming Lenovo LOQ 15ARP9 83JC007HVN',
      'Lenovo LOQ 15ARP9 (83JC007HVN) R5-7235HS 12GB/512GB RTX 3050',
      'Laptop Lenovo LOQ 15ARP9 - 83JC007HVN',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'HP',
    model: 'OmniBook 7 14-fr0033TU',
    variant_name: '512GB',
    model_key: 'hp:omnibook-7-14-fr0033tu:512gb',
    name: 'HP OmniBook 7 14-fr0033TU 512GB',
    slug: 'hp-omnibook-7-14-fr0033tu-512gb',
    description:
      'Laptop AI HP OmniBook 7 14-fr0033TU (C1MN2PA): Intel Core Ultra 5 225U (12 nhân, 14 luồng, tới 4.8 GHz), RAM 16GB LPDDR5-5200 onboard, SSD 512GB PCIe Gen4 NVMe, màn hình 14 inch 2K (1920 x 1200) IPS chống chói 300 nit, webcam 5MP IR kèm màn trập, cổng Thunderbolt 4, Wi-Fi 6E, pin 68Wh dùng đến 16 giờ, vỏ nhôm Glacier Silver nhẹ 1.41 kg.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 14,
    battery_mah: null,
    has_5g: false,
    colors: ['Glacier silver aluminum'],
    images: ['https://hp.widen.net/content/ewckkyzor7/png/ewckkyzor7.png'],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status: 'Listed on HP Vietnam (HP OmniBook 7 Laptop AI 14-fr0033TU, SKU C1MN2PA)',
      },
      design: {
        dimensions: '314 x 226.5 x 14.9 mm',
        weight_g: 1410,
        materials: 'Glacier silver aluminum cover, keyboard frame and base with recycled metal',
        biometrics: '5MP IR camera for Windows Hello facial recognition with privacy shutter',
        keys: 'Full-size backlit soft gray keyboard with mic mute key, HP Imagepad',
        colors: ['Glacier silver aluminum'],
      },
      display: {
        size_inch: 14,
        type: 'IPS, micro-edge, anti-glare, 300 nits, 62.5% sRGB',
        resolution: '1920 x 1200 pixels (2K / WUXGA)',
        features: '88% screen-to-body ratio (without speakers), non-touch',
      },
      hardware: {
        chipset: 'Intel Core Ultra 5 225U (Intel integrated SoC)',
        cpu: '12 cores, 14 threads, up to 4.8 GHz with Intel Turbo Boost, 12MB L3 Cache',
        gpu: 'Integrated Intel Graphics; 16GB LPDDR5-5200 MT/s onboard memory',
        ram_gb: 16,
        storage_gb: 512,
        os: 'Windows 11 Home Single Language',
      },
      battery: {
        type: '68Wh, 4-cell Li-ion polymer; up to 16 hours battery life',
        charging: '65W USB Type-C power adapter; fast charge approximately 50% in 45 minutes',
        fast_charging_w: 65,
      },
      camera: {
        front_camera:
          '5MP IR camera with temporal noise reduction, camera privacy shutter and dual array digital microphones',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Intel Wi-Fi 6E AX211 (2x2)',
        usb: '1x Thunderbolt 4 with USB Type-C 40Gbps (USB PD 3.1, DisplayPort 2.1, HP Sleep and Charge), 1x USB Type-C 10Gbps (USB PD 3.1, DisplayPort 1.4a), 1x USB Type-A 10Gbps, 1x USB Type-A 5Gbps, 1x HDMI-out 2.1',
        other: 'Firmware TPM support',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Dual speakers tuned by Poly Studio',
        headphone_jack_35mm: true,
        audio_features: 'DTS:X Ultra, HP Audio Boost, Poly Studio, 3.5 mm headphone/microphone combo',
      },
      regulatory: {
        certifications:
          'HP Vietnam official SKU C1MN2PA; ocean-bound plastic in speaker enclosures and bezel, recycled metal chassis',
      },
    },
    key_specs: {
      screen: '14" 2K (1920 x 1200) IPS chống chói, 300 nit',
      chip: 'Intel Core Ultra 5 225U (12 nhân / 14 luồng, tới 4.8 GHz)',
      ram: '16GB LPDDR5-5200',
      storage: '512GB PCIe Gen4 NVMe SSD',
      camera: '5MP IR kèm màn trập riêng tư',
      battery: '68Wh (đến 16 giờ), sạc nhanh USB-C 65W',
    },
    sources: {
      availability: HP_OMNIBOOK7_PAGE,
      design: HP_OMNIBOOK7_SPEC,
      display: HP_OMNIBOOK7_SPEC,
      hardware: HP_OMNIBOOK7_SPEC,
      battery: HP_OMNIBOOK7_SPEC,
      camera: HP_OMNIBOOK7_SPEC,
      connectivity: HP_OMNIBOOK7_SPEC,
      cellular: HP_OMNIBOOK7_SPEC,
      multimedia: HP_OMNIBOOK7_SPEC,
      regulatory: HP_OMNIBOOK7_SPEC,
      'regulatory.certifications': HP_OMNIBOOK7_SPEC,
    },
    aliases: [
      'HP OmniBook 7 Laptop AI 14-fr0033TU (C1MN2PA)',
      'Laptop HP OmniBook 7 AI 14-fr0033TU C1MN2PA',
      'Laptop HP OmniBook 7 14 fr0033TU Ultra 5 225U 16GB/512GB',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'HP',
    model: 'Victus 15-fa2731TX',
    variant_name: '512GB',
    model_key: 'hp:victus-15-fa2731tx:512gb',
    name: 'HP Victus 15-fa2731TX 512GB',
    slug: 'hp-victus-15-fa2731tx-512gb',
    description:
      'Laptop Gaming HP Victus 15-fa2731TX (B85LNPA): Intel Core i5-13420H (8 nhân, 12 luồng, tới 4.6 GHz), GPU NVIDIA GeForce RTX 3050 6GB GDDR6, RAM 16GB DDR4-3200, SSD 512GB PCIe Gen4 NVMe (2 khe M.2), màn hình 15.6 inch FHD IPS 144Hz chống chói 300 nit, Wi-Fi 6 và Bluetooth 5.4, pin 52.5Wh sạc nhanh 50% trong 30 phút.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 15.6,
    battery_mah: null,
    has_5g: false,
    colors: ['Mica silver'],
    images: ['https://hp.widen.net/content/mvxymilc3s/png/mvxymilc3s.png'],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status: 'Listed on HP Vietnam (Victus Gaming Laptop 15-fa2731TX, SKU B85LNPA)',
      },
      design: {
        dimensions: '357.9 x 255 x 23.5 mm',
        weight_g: 2290,
        keys: 'Full-size backlit moonstone gray keyboard with numeric keypad, HP Imagepad',
        colors: ['Mica silver'],
      },
      display: {
        size_inch: 15.6,
        type: 'IPS, micro-edge, anti-glare, 300 nits, 62.5% sRGB',
        resolution: '1920 x 1080 pixels (Full HD)',
        refresh_rate_hz: 144,
        features: '82.23% screen-to-body ratio (without speakers), non-touch',
      },
      hardware: {
        chipset: 'Intel Core i5-13420H (Intel integrated SoC)',
        cpu: '8 cores, 12 threads, up to 4.6 GHz with Intel Turbo Boost, 12MB L3 Cache',
        gpu: 'NVIDIA GeForce RTX 3050 Laptop GPU (6GB GDDR6 dedicated); 16GB DDR4-3200 MT/s (1 x 16GB)',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: '2x M.2 SSD expansion slots',
        os: 'Windows 11 Home Single Language',
      },
      battery: {
        type: '52.5Wh, 3-cell Li-ion polymer',
        charging: '120W AC power adapter; supports fast charge approximately 50% in 30 minutes',
        fast_charging_w: 120,
      },
      camera: {
        front_camera:
          'HP Wide Vision 720p HD camera with temporal noise reduction and integrated dual array digital microphones',
      },
      connectivity: {
        bluetooth: '5.4',
        wlan: 'Realtek Wi-Fi 6 (2x2), HP Extended Range Wireless LAN',
        usb: '1x USB Type-C 5Gbps (DisplayPort 1.4a, HP Sleep and Charge), 2x USB Type-A 5Gbps (one HP Sleep and Charge), 1x HDMI 2.1, 1x RJ-45 Gigabit LAN (10/100/1000 GbE)',
        other: 'Firmware TPM support',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Dual speakers',
        headphone_jack_35mm: true,
        audio_features: 'DTS:X Ultra, HP Audio Boost, 3.5 mm headphone/microphone combo',
      },
      regulatory: {
        certifications:
          'HP Vietnam official SKU B85LNPA; ocean-bound plastic in speaker enclosures and bezel, post-consumer recycled keycaps',
      },
    },
    key_specs: {
      screen: '15.6" FHD (1920 x 1080) IPS, 144Hz, 300 nit',
      chip: 'Intel Core i5-13420H + NVIDIA GeForce RTX 3050 6GB',
      ram: '16GB DDR4-3200',
      storage: '512GB PCIe Gen4 NVMe SSD',
      camera: 'HP Wide Vision 720p HD',
      battery: '52.5Wh, sạc 120W (50% trong 30 phút)',
    },
    sources: {
      availability: HP_VICTUS15_PAGE,
      design: HP_VICTUS15_SPEC,
      display: HP_VICTUS15_SPEC,
      hardware: HP_VICTUS15_SPEC,
      battery: HP_VICTUS15_SPEC,
      camera: HP_VICTUS15_SPEC,
      connectivity: HP_VICTUS15_SPEC,
      cellular: HP_VICTUS15_SPEC,
      multimedia: HP_VICTUS15_SPEC,
      regulatory: HP_VICTUS15_SPEC,
      'regulatory.certifications': HP_VICTUS15_SPEC,
    },
    aliases: [
      'Victus Gaming Laptop 15-fa2731TX (B85LNPA)',
      'Laptop Gaming HP Victus 15-fa2731TX B85LNPA',
      'Laptop HP Victus 15 fa2731TX i5-13420H 16GB/512GB RTX 3050',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'Dell',
    model: 'Inspiron 15 3530 N5I5407W1',
    variant_name: '512GB',
    model_key: 'dell:inspiron-15-3530-n5i5407w1:512gb',
    name: 'Dell Inspiron 15 3530 N5I5407W1 512GB',
    slug: 'dell-inspiron-15-3530-n5i5407w1-512gb',
    description:
      'Laptop Dell Inspiron 15 3530 (N5I5407W1): vi xử lý Intel Core i5-1334U thế hệ 13 (10 nhân, 12 luồng, tối đa 4.6 GHz), RAM 8GB DDR4 (2 khe SO-DIMM nâng cấp tới 16GB), SSD 512GB M.2 PCIe NVMe, màn hình 15.6 inch FHD (1920 x 1080) WVA 120Hz chống chói 250 nit, Wi-Fi 6, pin 41Wh kèm sạc 65W, trọng lượng từ 1.62 kg.',
    ram_gb: 8,
    storage_gb: 512,
    screen_size_inch: 15.6,
    battery_mah: null,
    has_5g: false,
    colors: ['Platinum Silver'],
    images: [
      'https://i.dell.com/is/image/DellContent/content/dam/images/products/laptops-and-2-in-1s/inspiron/15-3530-non-touch/in3530nt-cnb-05000ff090-sl-plastic.psd?qlt=95&fit=constrain,1&hei=3009&wid=4535&fmt=png-alpha',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status:
          'Series specification matrix documented in Dell Inspiron 15 3530 Owner Manual (covers Vietnam retail configuration N5I5407W1)',
      },
      design: {
        dimensions: '358.50 x 235.56 x 16.96-18.99 mm (plastic chassis)',
        weight_g: 1620,
        materials: 'Plastic chassis (Platinum Silver)',
        keys: 'Full-size keyboard with numeric keypad, multi-touch Precision Touchpad',
        colors: ['Platinum Silver'],
      },
      display: {
        size_inch: 15.6,
        type: 'WVA (Wide Viewing Angle), anti-glare, 250 nits, 45% NTSC',
        resolution: '1920 x 1080 pixels (Full HD)',
        refresh_rate_hz: 120,
      },
      hardware: {
        chipset: '13th Gen Intel Core i5-1334U',
        cpu: '10 cores (2P + 8E), 12 threads, up to 4.6 GHz, 12MB Intel Smart Cache',
        gpu: 'Intel UHD Graphics (single-channel) / Intel Iris Xe Graphics (dual-channel); 8GB DDR4 SO-DIMM',
        ram_gb: 8,
        storage_gb: 512,
        storage_expansion: '2x DDR4 SO-DIMM slots (up to 16GB); 1x M.2 2230/2280 PCIe NVMe SSD slot; SD card slot',
        os: 'Windows 11 Home Single Language',
      },
      battery: {
        type: '41Wh, 3-cell "smart" lithium-ion integrated battery',
        charging: '65W AC adapter with Dell ExpressCharge',
        fast_charging_w: 65,
      },
      camera: {
        front_camera: 'HD 720p RGB camera at 30 fps with single integrated microphone',
      },
      connectivity: {
        wlan: 'Realtek RTL8852BE Wi-Fi 6 (802.11ax, 2x2 MIMO, 2.4GHz / 5GHz)',
        usb: '1x USB 3.2 Gen 1 Type-C, 1x USB 3.2 Gen 1 Type-A, 1x USB 2.0 Type-A, 1x HDMI 1.4 (up to 1920x1080 at 60Hz), 1x SD-card slot',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: 'Stereo speakers (2W x 2 = 4W peak) with Realtek ALC3204 controller',
        headphone_jack_35mm: true,
        audio_features: '3.5 mm universal audio headset jack',
      },
      regulatory: {
        certifications: 'ENERGY STAR qualified configuration (Dell Inspiron 15 3530 specification sheet)',
      },
    },
    key_specs: {
      screen: '15.6" FHD (1920 x 1080) WVA, 120Hz, 250 nit',
      chip: 'Intel Core i5-1334U (10 nhân / 12 luồng, tới 4.6 GHz)',
      ram: '8GB DDR4 (2 khe SO-DIMM)',
      storage: '512GB M.2 PCIe NVMe SSD',
      camera: 'HD 720p webcam',
      battery: '41Wh, sạc 65W ExpressCharge',
    },
    sources: {
      availability: DELL_3530_SPEC,
      design: DELL_3530_SPEC,
      display: DELL_3530_SPEC,
      hardware: DELL_3530_SPEC,
      battery: DELL_3530_SPEC,
      camera: DELL_3530_SPEC,
      connectivity: DELL_3530_WIRELESS,
      'connectivity.usb': DELL_3530_SPEC,
      cellular: DELL_3530_SPEC,
      multimedia: DELL_3530_SPEC,
      regulatory: DELL_3530_SPEC,
      'regulatory.certifications': DELL_3530_SPEC,
    },
    aliases: [
      'Laptop Dell Inspiron 15 3530 N5I5407W1',
      'Laptop Dell Inspiron 15 3530 i5 1334U/8GB/512GB/Win11 (N5I5407W1)',
      'Dell Inspiron 3530 N5I5407W1 8GB 512GB',
    ],
  },
  {
    categorySlug: 'laptops',
    brand: 'MSI',
    model: 'Modern 15 B12MO-628VN',
    variant_name: '512GB',
    model_key: 'msi:modern-15-b12mo-628vn:512gb',
    name: 'MSI Modern 15 B12MO-628VN 512GB',
    slug: 'msi-modern-15-b12mo-628vn-512gb',
    description:
      'Laptop MSI Modern 15 B12MO-628VN: vi xử lý Intel Core i5-1235U (10 nhân, 12 luồng, tới 4.4 GHz), đồ họa Intel Iris Xe, RAM 16GB DDR4-3200 onboard kênh đôi, SSD 512GB NVMe PCIe Gen3x4, màn hình 15.6 inch FHD IPS-Level 60Hz chống chói, bản lề mở 180 độ, Wi-Fi 6 + Bluetooth 5.2, pin 39.3Wh sạc 65W, đạt độ bền MIL-STD-810G, nhẹ 1.70 kg.',
    ram_gb: 16,
    storage_gb: 512,
    screen_size_inch: 15.6,
    battery_mah: null,
    has_5g: false,
    colors: ['Classic Black'],
    images: [
      'https://pl-store.msi.com/cdn/shop/files/1024_f602be1f-5bef-479e-ad32-56553c76a031_1024x.png?v=1725027885',
    ],
    specifications: {
      category_slug: 'laptops',
      availability: {
        status:
          'Series specification matrix listed on official MSI Modern 15 B12M specification page (covers Vietnam retail configuration B12MO-628VN)',
      },
      design: {
        dimensions: '359 x 241 x 19.9 mm',
        weight_g: 1700,
        resistance: 'MIL-STD-810G reliability and durability standard',
        keys: 'Single backlit keyboard (white) with numeric keypad, 1.5 mm key travel, multi-touch touchpad',
        colors: ['Classic Black'],
      },
      display: {
        size_inch: 15.6,
        type: 'IPS-Level, anti-glare, 45% NTSC',
        resolution: '1920 x 1080 pixels (Full HD)',
        refresh_rate_hz: 60,
        features: '180-degree lay-flat and Flip-n-Share design',
      },
      hardware: {
        chipset: '12th Gen Intel Core i5-1235U',
        cpu: '10 cores (2P + 8E), 12 threads, up to 4.4 GHz, 12MB Intel Smart Cache',
        gpu: 'Intel Iris Xe Graphics; 16GB DDR4-3200 onboard dual-channel memory',
        ram_gb: 16,
        storage_gb: 512,
        storage_expansion: '1x M.2 SSD slot (NVMe PCIe Gen3), 1x microSD card reader',
        os: 'Windows 11 Home',
      },
      battery: {
        type: '39.3Wh, 3-cell Li-Polymer battery',
        charging: '65W AC power adapter; USB-C PD charging supported',
        fast_charging_w: 65,
      },
      camera: {
        front_camera: 'HD type (30fps at 720p) webcam',
      },
      connectivity: {
        bluetooth: '5.2',
        wlan: 'Intel Wi-Fi 6 AX201 (802.11ax 2x2)',
        usb: '1x Type-C USB 3.2 Gen 2 with PD charging, 1x Type-A USB 3.2 Gen 2, 2x Type-A USB 2.0, 1x HDMI (4K at 30Hz), 1x microSD card reader',
      },
      cellular: { has_5g: false },
      multimedia: {
        loudspeaker: '2x 2W stereo speakers',
        headphone_jack_35mm: true,
        audio_features: 'Hi-Res Audio Ready, 1x Mic-in/Headphone-out combo jack',
      },
      regulatory: {
        certifications: 'MIL-STD-810G military standard durability (MSI Modern 15 B12X specification)',
      },
    },
    key_specs: {
      screen: '15.6" FHD (1920 x 1080) IPS-Level, 60Hz, chống chói',
      chip: 'Intel Core i5-1235U (10 nhân / 12 luồng, tới 4.4 GHz) + Iris Xe',
      ram: '16GB DDR4-3200',
      storage: '512GB NVMe PCIe SSD',
      camera: 'HD 720p webcam',
      battery: '39.3Wh, sạc 65W',
    },
    sources: {
      availability: MSI_MODERN15_SPEC,
      design: MSI_MODERN15_SPEC,
      display: MSI_MODERN15_SPEC,
      hardware: MSI_MODERN15_SPEC,
      battery: MSI_MODERN15_SPEC,
      camera: MSI_MODERN15_SPEC,
      connectivity: MSI_MODERN15_SPEC,
      cellular: MSI_MODERN15_SPEC,
      multimedia: MSI_MODERN15_SPEC,
      regulatory: MSI_MODERN15_SPEC,
      'regulatory.certifications': MSI_MODERN15_SPEC,
    },
    aliases: [
      'Laptop MSI Modern 15 B12MO-628VN',
      'Laptop MSI Modern 15 B12MO-628VN i5-1235U 16GB/512GB',
      'MSI Modern 15 (B12MO-628VN) 16GB 512GB',
    ],
  },
];
