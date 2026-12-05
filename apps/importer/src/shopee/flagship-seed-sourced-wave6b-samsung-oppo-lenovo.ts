import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * Wave 6b sourced seeds (DOS/Rate#2608 part 2) for two hand-written seeds: oppo:find-x8:256gb and
 * lenovo:thinkpad-x1-carbon-gen-12:512gb. Spec-only, like every seed: no listing, price,
 * merchant or review. Every spec group is cited in `sources` (a whole group, or a field path
 * where the page is narrower, -> URL). The `images` are the hand seeds' single image, unchanged.
 * Researched on 2026-12-04 from the manufacturer pages named below, fetched that day.
 *
 * What the pages do not state is left out and retracted (DOS/Rate#1858): no announcement date,
 * price, FCC ID or SAR anywhere.
 *
 * Not seeded: samsung:galaxy-a55:256gb. samsung.com/vn no longer serves any Galaxy A55 page
 * (every SM-A556 product URL redirects to the Galaxy A56 or to the Galaxy A listing, and the
 * /specs/ and /buy/ variants answer 404 or redirect too), samsung.com/global and samsung.com/us
 * hold no A55 page, and the Samsung support page for SM-A556ELVDXXV carries no specification
 * table. The only samsung.com A55 spec pages left are other regions (nz, in, uk, sg ...), which
 * are not Samsung Vietnam, US or global pages, so no spec group can be cited and the hand seed
 * stays as it is.
 *
 * OPPO Find X8: the hand seed was wrong in several numbers. The OPPO Vietnam spec page lists
 * 12GB + 256GB and 16GB + 512GB (the hand seed's 16GB + 256GB does not exist), 157.35 x 74.33 x
 * 7.85 mm (not 157.4 x 74.3), 2780 x 1256 (not 1256 x 2760), a 94.30% screen-to-body ratio,
 * 5630 mAh (a 5490 mAh value is printed beside it and the spec page and the product page footnote
 * give the two figures opposite rated/typical labels, so the seed states both), a 2-axis OIS on
 * the wide and the telephoto camera, the telephoto at f/2.6 with a 33 degree field of view and
 * no Sony/Samsung sensor name on any page, Bluetooth 5.4, ColorOS 15.0 (the page does not name
 * Android 15), Gorilla Glass 7i with IP68 and IP69 only on the product page, and the colours
 * Den Vu Tru / Xam Tinh Tu / Hong Xa Cu (the hand seed's "Den Khong Gian" appears once on the
 * spec page, in the thickness row; the colour header and the product page say Den Vu Tru, and
 * "Hong Vo So" is on neither). Dropped because no page states them: LTPO, HDR10+, Dolby Vision
 * for the display, the LED flash, reverse wireless charging, the loudspeaker layout, Hi-Res/
 * OReality audio, memory-card support (only "USB OTG supported" is printed), VoLTE/VoWiFi and
 * the "LTE-A" band text.
 *
 * Lenovo ThinkPad X1 Carbon Gen 12: the Lenovo PSREF spec sheet (PDF, dated May 06 2026) is a
 * family sheet: processors Core Ultra 5 125U / 125H / 135U and Core Ultra 7 155U / 155H / 165U /
 * 165H, soldered LPDDR5X-6400 in 16, 32 or 64GB, WUXGA IPS or 2.8K OLED displays, optional
 * WWAN. The model key states storage only, so (like the A37 and A27 seeds and the tablets) every
 * value that differs between configurations is stated as the option list, `ram_gb` is null,
 * `has_5g` is null with an empty `cellular` group (WWAN is a 4G/5G option), and the single-value
 * hand fields are retracted: 4900 mAh, 120 Hz, 243 ppi, 1090 g (the sheet says "starting at
 * 1.08 kg" with a trackpad and 1.09 kg with the haptic touchpad), NFC (mutually exclusive with
 * the haptic touchpad), Wi-Fi positioning, the 1080p@30fps video line, reverse charging, the
 * ENERGY STAR 8.0 claim (the sheet says 9.0), the "recycled magnesium-aluminium" bottom (the sheet
 * says carbon fiber top, aluminium bottom), 180 degree hinge, and the FCC ID.
 */

// OPPO Vietnam pages.
const OPPO_X8_SPEC = 'https://www.oppo.com/vn/smartphones/series-find-x/find-x8/specs/';
const OPPO_X8_PAGE = 'https://www.oppo.com/vn/smartphones/series-find-x/find-x8/';
// Lenovo PSREF spec sheet.
const PSREF_X1C12 =
  'https://psref.lenovo.com/syspool/Sys/PDF/ThinkPad/ThinkPad_X1_Carbon_Gen_12/ThinkPad_X1_Carbon_Gen_12_Spec.PDF';

const UNSOURCED_REGULATORY = ['fcc_approval', 'sar_head', 'sar_body', 'sar_simultaneous'].map(
  field => `regulatory.${field}`
);

const FIND_X8_RETRACTIONS: readonly string[] = [
  ...UNSOURCED_REGULATORY,
  'availability.announced',
  'availability.prices_msrp',
  'camera.flash',
  'battery.reverse_charging',
  'hardware.storage_expansion',
  'cellular.data_speed',
  'cellular.volte',
  'cellular.vowifi',
  'multimedia.loudspeaker',
];

const THINKPAD_X1C12_RETRACTIONS: readonly string[] = [
  ...UNSOURCED_REGULATORY,
  'availability.announced',
  'availability.prices_msrp',
  'design.weight_g',
  'display.refresh_rate_hz',
  'display.ppi',
  'display.protection',
  'hardware.ram_gb',
  'key_specs.ram',
  'battery.capacity_mah',
  'battery.reverse_charging',
  // A laptop has no rear camera; the sheet states no video recording.
  ...[
    'rear_setup',
    'main_camera',
    'second_camera',
    'third_camera',
    'fourth_camera',
    'flash',
    'video_recording',
  ].map(field => `camera.${field}`),
  'connectivity.nfc',
  'connectivity.location',
  // WWAN is an option, so no cellular value is true for every configuration.
  ...[
    'has_5g',
    'bands_5g',
    'bands_4g',
    'bands_3g',
    'bands_2g',
    'technology',
    'data_speed',
    'sim_type',
    'volte',
    'vowifi',
  ].map(field => `cellular.${field}`),
];

const oppoFindX8: FlagshipDeviceSeed = {
  categorySlug: 'smartphones',
  brand: 'OPPO',
  model: 'Find X8',
  variant_name: '12GB/256GB',
  model_key: 'oppo:find-x8:256gb',
  name: 'OPPO Find X8 256GB',
  slug: 'oppo-find-x8-256gb',
  description:
    'OPPO Find X8 (CPH2651) 12GB + 256GB: màn hình AMOLED 6.59 inch 2780 x 1256 đến 4500 nit, chip MediaTek Dimensity 9400 (3nm), bộ ba camera 50MP hợp tác phát triển cùng Hasselblad với tele tiềm vọng 3x, pin silicon-carbon 5630 mAh, sạc 80W SUPERVOOC và 50W AIRVOOC, kháng nước bụi IP68 và IP69.',
  ram_gb: 12,
  storage_gb: 256,
  screen_size_inch: 6.59,
  battery_mah: 5630,
  has_5g: true,
  colors: ['Xám Tinh Tú', 'Đen Vũ Trụ', 'Hồng Xà Cừ'],
  images: [
    'https://image.oppo.com/content/dam/oppo/common/mkt/v2-2/find-x8-series/navigation/find-x8-grey-440-440.png',
  ],
  specifications: {
    category_slug: 'smartphones',
    availability: {
      status:
        'Listed on the OPPO Vietnam site as model CPH2651, 12GB + 256GB and 16GB + 512GB, with a retailer list ("Mua ở đâu")',
    },
    design: {
      dimensions: '157.35 x 74.33 x 7.85 mm (7.95 mm in Hồng Xà Cừ)',
      weight_g: 193,
      materials: 'Corning Gorilla Glass 7i front; body protected by an Armour Shield layer',
      build: 'Ultra-thin 1.45mm bezels evenly on all four sides; ultra-thin 7.85 mm body',
      resistance:
        'IP68 and IP69 (IEC 60529 / GB/T 4208-2017); Splash Touch algorithm for wet hands',
      biometrics: 'Optical fingerprint sensor, face recognition',
      keys: 'Alert Slider (silent / vibrate / ring)',
      colors: ['Xám Tinh Tú', 'Đen Vũ Trụ', 'Hồng Xà Cừ'],
    },
    display: {
      size_inch: 6.59,
      type: 'AMOLED (flexible), up to 120Hz, 10-bit (1.07 billion colours), 800 nits typical, 1600 nits HBM, up to 4500 nits peak (typical, 1% APL)',
      resolution: '2780 x 1256 pixels (FHD+), 460 PPI',
      refresh_rate_hz: 120,
      ppi: 460,
      protection: 'Corning Gorilla Glass 7i',
      features:
        '94.30% screen-to-body ratio, 100% DCI-P3 in Auto, Enhanced and Vivid modes, touch sampling up to 240Hz (120Hz default), 3840Hz PWM dimming',
    },
    hardware: {
      chipset: 'MediaTek Dimensity 9400 (3 nm)',
      cpu: '8-core',
      gpu: 'Immortalis G925 MC12',
      ram_gb: 12,
      storage_gb: 256,
      os: 'ColorOS 15.0',
    },
    battery: {
      capacity_mah: 5630,
      type: 'Silicon-carbon battery; page lists 5630 mAh / 21.79 Wh and 5490 mAh / 21.25 Wh (the spec page labels 5630 as rated, the product page footnote labels it typical)',
      charging:
        'Wired 80W SUPERVOOC (also SUPERVOOC 2.0, VOOC 4.0, PD 9V/1.3A, PPS 11V/5A in the EU and 11V/3A elsewhere); wireless 50W AIRVOOC',
      fast_charging_w: 80,
    },
    camera: {
      rear_setup: 'Triple: 50MP wide, 50MP ultra-wide, 50MP periscope telephoto 3x (Hasselblad)',
      main_camera:
        '50 MP wide, f/1.8, 1/1.56" sensor, 24 mm, 84° FOV, 6P lens, autofocus, 2-axis OIS',
      second_camera: '50 MP ultra-wide, f/2.0, 1/2.75" sensor, 15 mm, 120° FOV, 6P lens, autofocus',
      third_camera:
        '50 MP periscope telephoto 3x, f/2.6, 1/1.95" sensor, 73 mm, 33° FOV, 1G3P lens, autofocus, 2-axis OIS',
      video_recording:
        'Rear: 4K at 30/60fps, 1080p at 30/60fps, 720p at 30fps; slow-motion 1080p 240fps, 720p 240/480fps; Cinematic 4K 30fps; time-lapse 4K/1080p 30fps; dual-view 1080p 30fps; EIS/OIS; Dolby Vision 4K 60fps on every camera; optical zoom up to 3x, digital up to 18x',
      front_camera:
        '32 MP, f/2.4, 90° FOV, 5P lens; 4K at 30/60fps, 1080p at 30/60fps, 720p at 30fps',
    },
    connectivity: {
      bluetooth: '5.4',
      wlan: 'Wi-Fi 7 (802.11be), Wi-Fi 6 (802.11ax), Wi-Fi 5 (802.11ac), 802.11a/b/g/n; simultaneous dual band, 2x2 MIMO, MU-MIMO',
      usb: 'USB Type-C, OTG',
      nfc: true,
      location:
        'GPS (L1+L5), GLONASS (G1), BDS (B1I+B1C+B2a+B2b), Galileo (E1+E5a+E5b), QZSS (L1+L5), NavIC (L5); A-GNSS, WLAN and mobile network positioning',
      sensors:
        'Proximity, ambient light, colour temperature, electronic compass, accelerometer, gyroscope, optical fingerprint, Hall, laser autofocus, spectral',
      other: 'Infrared remote control; Bluetooth LE',
    },
    cellular: {
      has_5g: true,
      bands_5g: 'n1/n2/n3/n5/n7/n8/n12/n20/n28/n38/n40/n41/n66/n77/n78',
      bands_4g: 'FDD 1/2/3/4/5/7/8/12/17/18/19/20/26/28/66; TDD 38/39/40/41/42',
      bands_3g: 'WCDMA 1/2/4/5/6/8/19',
      bands_2g: 'GSM 850/900/1800/1900MHz',
      technology: 'GSM / WCDMA / LTE / 5G NR',
      sim_type: 'Dual SIM: Nano-SIM / Nano-USIM + eSIM',
    },
    multimedia: {
      headphone_jack_35mm: false,
      audio_features:
        'Bluetooth codecs SBC, AAC, aptX, aptX HD, LDAC, LHDC 5.0; USB-C supports digital headphones only; 4-microphone system',
    },
    regulatory: {
      certifications: 'Model number CPH2651 (OPPO Vietnam spec page)',
    },
  },
  key_specs: {
    screen: '6.59" AMOLED 2780 x 1256, 120Hz, 4500 nit',
    chip: 'MediaTek Dimensity 9400 (3 nm)',
    ram: '12GB LPDDR5X',
    storage: '256GB UFS 4.0',
    camera: 'Sau: 50MP chính + 50MP góc siêu rộng + 50MP tele tiềm vọng 3x; trước 32MP',
    battery: '5630 mAh, sạc 80W SUPERVOOC, không dây 50W AIRVOOC',
  },
  sources: {
    availability: OPPO_X8_SPEC,
    design: OPPO_X8_SPEC,
    'design.materials': OPPO_X8_PAGE,
    'design.build': OPPO_X8_PAGE,
    'design.resistance': OPPO_X8_PAGE,
    'design.keys': OPPO_X8_PAGE,
    display: OPPO_X8_SPEC,
    'display.features': OPPO_X8_PAGE,
    hardware: OPPO_X8_SPEC,
    'hardware.chipset': OPPO_X8_PAGE,
    battery: OPPO_X8_SPEC,
    'battery.type': OPPO_X8_PAGE,
    camera: OPPO_X8_SPEC,
    'camera.main_camera': OPPO_X8_PAGE,
    'camera.second_camera': OPPO_X8_PAGE,
    'camera.third_camera': OPPO_X8_PAGE,
    'camera.rear_setup': OPPO_X8_PAGE,
    'camera.video_recording': OPPO_X8_PAGE,
    connectivity: OPPO_X8_SPEC,
    cellular: OPPO_X8_SPEC,
    multimedia: OPPO_X8_SPEC,
    regulatory: OPPO_X8_SPEC,
  },
  aliases: [
    'OPPO Find X8 5G 12GB/256GB',
    'Điện thoại OPPO Find X8 256GB',
    'OPPO Find X8 (12GB/256GB)',
  ],
  retract_spec_fields: FIND_X8_RETRACTIONS,
};

const thinkpadX1Carbon12: FlagshipDeviceSeed = {
  categorySlug: 'laptops',
  brand: 'Lenovo',
  model: 'ThinkPad X1 Carbon Gen 12',
  variant_name: '512GB',
  model_key: 'lenovo:thinkpad-x1-carbon-gen-12:512gb',
  name: 'Lenovo ThinkPad X1 Carbon Gen 12 512GB',
  slug: 'lenovo-thinkpad-x1-carbon-gen-12-512gb',
  description:
    'Lenovo ThinkPad X1 Carbon Gen 12 (PSREF): laptop doanh nhân 14 inch 16:10, màn hình WUXGA IPS hoặc 2.8K OLED 120Hz, Intel Core Ultra 5 / 7 (Series 1) kèm Intel AI Boost NPU, RAM LPDDR5X hàn trên bo mạch 16/32/64GB, SSD M.2 PCIe 4.0 x4 512GB, pin 57Wh sạc nhanh 80% trong 1 giờ với bộ sạc 65W, vỏ sợi carbon và nhôm, bàn phím TrackPoint, đạt MIL-STD-810H.',
  ram_gb: null,
  storage_gb: 512,
  screen_size_inch: 14,
  battery_mah: null,
  has_5g: null,
  colors: ['Black Paint', 'Black Weave'],
  images: [
    'https://p1-ofp.static.pub/fes/cms/2023/12/13/1d45h8m10c9c6b6y5f8e1a2z3x4v5b6n7m892512.png',
  ],
  specifications: {
    category_slug: 'laptops',
    availability: {
      status: 'Listed on Lenovo PSREF as ThinkPad X1 Carbon Gen 12 (spec sheet dated May 06 2026)',
    },
    design: {
      dimensions: '312.80 x 214.75 x 14.96 mm',
      materials: 'Carbon fiber (top), aluminium (bottom)',
      build:
        'Weight starting at 1.08 kg (models with Trackpad) or 1.09 kg (models with Haptic Touchpad); dimensions and weight vary by configuration',
      resistance: 'MIL-STD-810H military test passed',
      biometrics:
        'Touch-style match-on-chip fingerprint reader in a keyboard key; IR camera for Windows Hello facial recognition',
      keys: '6-row spill-resistant keyboard with LED backlight, key travel 1.5mm / 1.35mm (Fn row and G/H/B), TrackPoint; Haptic Touchpad 70.5 x 120 mm or 3-button Trackpad 56.2 x 120 mm',
      colors: ['Black Paint', 'Black Weave'],
    },
    display: {
      size_inch: 14,
      type: '14" WUXGA IPS, 400 nits or 500 nits, 60Hz, anti-glare; or 14" 2.8K OLED, 400 nits, 120Hz, anti-glare, anti-reflection, anti-smudge',
      resolution: '1920 x 1200 (WUXGA) or 2880 x 1800 (2.8K), 16:10',
      features:
        'Non-touch, on-cell touch (WUXGA) or add-on film touch (OLED) options; 100% sRGB (WUXGA) or 100% DCI-P3 (OLED); 85° viewing angles; DisplayHDR True Black 500 and Dolby Vision on OLED; ThinkPad Privacy Guard on the 500 nits WUXGA; Eyesafe Certified 2.0; 89.2% screen-to-body ratio',
    },
    hardware: {
      chipset:
        'Intel Core Ultra 5 (125U, 125H, 135U) or Core Ultra 7 (155U, 155H, 165U, 165H), Series 1; Intel SoC platform; Intel AI Boost NPU',
      cpu: '12 to 16 cores (2, 4 or 6 P-core + 8 E-core + 2 LP E-core), up to 5.0 GHz (Core Ultra 7 165H), 12MB to 24MB Intel Smart Cache; memory: soldered LPDDR5X-6400, 16GB, 32GB or 64GB',
      gpu: 'Intel Graphics (U-series) or Intel Arc Graphics (H-series), integrated, shared memory',
      storage_gb: 512,
      storage_expansion: 'No card reader; one M.2 2280 PCIe 4.0 x4 slot, up to 2TB',
      os: 'Windows 11 Pro, Windows 11 Home, Windows 11 Home Single Language, Windows 11 DG Windows 10 Pro 64, Fedora Linux, Ubuntu Linux, Linux or no preloaded OS (by configuration)',
    },
    battery: {
      type: '57Wh rechargeable Li-ion; up to 16.0 h MobileMark 25 (WUXGA 400 nits, Core Ultra 5 125U, 16GB)',
      charging:
        'Rapid Charge (up to 80% in 1 hour) with the 65W AC adapter; 45W or 65W USB-C adapters (PD 3.0) by country',
      fast_charging_w: 65,
    },
    camera: {
      front_camera:
        'FHD 1080p + IR, privacy shutter, fixed focus; or UHD 8.0MP + IR (MIPI, computer vision) on Privacy Guard or 2.8K OLED touch models',
    },
    connectivity: {
      bluetooth: '5.3',
      wlan: 'Intel Wi-Fi 6E AX211 (802.11ax 2x2) or Wi-Fi 7 BE200 (802.11be 2x2, special bid), vPro support',
      usb: '2x USB-C Thunderbolt 4 / USB4 40Gbps (USB PD 3.0, DisplayPort 2.1), 2x USB-A 5Gbps (one Always On), 1x HDMI 2.1 up to 4K/60Hz',
      sensors:
        'Ultrasonic human presence detection (FHD + IR camera models) or computer-vision human presence detection (UHD 8.0MP + IR camera models)',
      other:
        'Discrete TPM 2.0 (FIPS 140-2), Kensington Nano Security Slot, camera privacy shutter; optional WWAN: Quectel EM160R-GL 4G LTE CAT16 or RM520N-GL 5G Sub-6 GHz with eSIM (Nano-SIM slot on WWAN models); no onboard Ethernet',
    },
    // Empty on purpose: WWAN is an option, so no cellular value is true for every configuration.
    cellular: {},
    multimedia: {
      loudspeaker: 'Stereo speakers, 2W x2, Dolby Atmos',
      headphone_jack_35mm: true,
      audio_features:
        'Realtek ALC3306 HD Audio codec; dual-microphone array, far-field, Dolby Voice',
    },
    regulatory: {
      certifications:
        'ENERGY STAR 9.0, EPEAT Gold registered, ErP Lot 6/26, RoHS compliant, TCO Certified generation 10, MIL-STD-810H military test passed',
    },
  },
  key_specs: {
    screen: '14" WUXGA IPS hoặc 2.8K OLED 120Hz, 16:10',
    chip: 'Intel Core Ultra 5 / 7 (Series 1) + Intel AI Boost NPU',
    camera: 'FHD 1080p + IR hoặc UHD 8.0MP + IR, màn trập riêng tư',
    battery: '57Wh, sạc nhanh 80% trong 1 giờ (65W)',
    storage: '512GB PCIe 4.0 x4 NVMe SSD',
  },
  sources: {
    availability: PSREF_X1C12,
    design: PSREF_X1C12,
    display: PSREF_X1C12,
    hardware: PSREF_X1C12,
    battery: PSREF_X1C12,
    camera: PSREF_X1C12,
    connectivity: PSREF_X1C12,
    cellular: PSREF_X1C12,
    multimedia: PSREF_X1C12,
    regulatory: PSREF_X1C12,
  },
  aliases: [
    'Laptop Lenovo ThinkPad X1 Carbon Gen 12 512GB',
    'Lenovo ThinkPad X1 Carbon Gen 12 (512GB)',
    'Lenovo ThinkPad X1 Carbon Gen 12 Core Ultra 7 512GB',
  ],
  retract_spec_fields: THINKPAD_X1C12_RETRACTIONS,
};

export const SOURCED_SEEDS_WAVE6B_SAMSUNG_OPPO_LENOVO: FlagshipDeviceSeed[] = [
  oppoFindX8,
  thinkpadX1Carbon12,
];
