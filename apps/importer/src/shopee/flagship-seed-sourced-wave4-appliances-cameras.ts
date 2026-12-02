import type { FlagshipDeviceSeed } from './flagship-seed-data.js';
import { AVAILABLE, seed } from './flagship-seed-sourced-wave3-appliances.js';

/**
 * Wave 4 sourced seeds (DOS/Rate#2292): three washing machines, two air conditioners and five
 * cameras that sell on two or more Vietnamese chains (read-only census of `rate.products`,
 * 2026-12-02: washing machines 4 models, air conditioners 5, cameras 6). Spec-only, like every
 * seed: no listing, price, merchant or review, and no `images`.
 *
 * Every spec group is cited in `sources` (a whole group -> URL), the manufacturer's own page.
 * Researched on 2026-12-02 from pages read that day:
 *
 * - Toshiba Lifestyle Vietnam: the product page's "Thong So Ky Thuat" table (three top-load
 *   washers).
 * - Casper Vietnam (casper-electric.com): the product page's "Thong so ki thuat" table (two
 *   one-way inverter air conditioners).
 * - Sony Vietnam: the ZV-1 support page's "Thong so ky thuat" table (it answers 403 to a plain
 *   request but loads in a browser).
 * - DJI: the global product "Specs" pages for the Osmo Action 4 and Osmo Pocket 4. DJI runs no
 *   Vietnam-specific specs page (the `/vn/` paths answer 404), so the manufacturer's global page
 *   is the source. A Combo names a bundle of accessories the specs page does not list, so the
 *   Standard and Creator or Adventure seeds of one camera carry the same camera specs and no
 *   claim about what is in the box.
 *
 * What a page does not state is left out, never filled from a template (DOS/Rate#1858): no
 * inverter flag on a washer whose page does not say it, no camera type on the Pocket 4, no
 * price. Values that do not fit a spec field (a washer's 32 kg exceeds `design.weight_g`)
 * sit in `custom_fields`, using the existing normalizer vocabulary (`capacity_kg`, `drum_type`,
 * `inverter`, `cooling_ways`, `hp_rating`, `btu`, `camera_type`, `sensor_format`, `megapixels`,
 * `video_resolution`). Bluetooth is the version only (DOS/Rate#1955).
 *
 * Not seeded although they sell on 2 or more chains, because no readable manufacturer page
 * exists today: LG IDC09M1 (lg.com/vn has only the IEC09M1 page), Lenson LF-09CX1 (no
 * manufacturer page; retailers write LV-09CX1), Daikin ATKB25YVMV (daikin.com.vn lists no page
 * for it), Aqua AQD-A852J.BK (aquavietnam.vn lists none) and DJI Osmo Nano 128GB (the page
 * answers 404). They stay for a later wave rather than filled from a retailer page.
 */

const TOSHIBA_M905 =
  'https://www.toshiba-lifestyle.com/vn/laundry/washer/top-load/toshiba-top-load-washer-aw-m905bv-mk';
const TOSHIBA_M1100 =
  'https://www.toshiba-lifestyle.com/vn/laundry/washer/top-load/toshiba-top-load-washer-aw-m1100pv-mk';
const TOSHIBA_DM1100 =
  'https://www.toshiba-lifestyle.com/vn/laundry/washer/top-load/toshiba-top-load-washer-aw-dm1100pv-kk';
const CASPER_QC09 =
  'https://casper-electric.com/dieu-hoa/dieu-hoa-inverter-1-chieu-1hp-qc-09iu36a/';
const CASPER_JC09 = 'https://casper-electric.com/dieu-hoa/dieu-hoa-inverter-1-chieu-1hp-jc-09iu36/';
const SONY_ZV1 =
  'https://www.sony.com.vn/electronics/support/compact-cameras-zv-series/zv-1/specifications';
const DJI_ACTION4 = 'https://www.dji.com/global/osmo-action-4/specs';
const DJI_POCKET4 = 'https://www.dji.com/global/osmo-pocket-4/specs';

type Specs = FlagshipDeviceSeed['specifications'];

// ---------------------------------------------------------------------------------------
// Washing machines (Toshiba Lifestyle Vietnam product pages)
// ---------------------------------------------------------------------------------------

const TOSHIBA_PROGRAMS = [
  'Quick wash',
  'Tub clean',
  'Bedding',
  'Heavy items',
  'Light items',
  'Memorised program',
  'Jeans',
  'Standard',
];

interface ToshibaWasherInput {
  readonly model: string;
  readonly itemSlug: string;
  readonly url: string;
  readonly capacityKg: number;
  readonly series?: string;
  readonly dimensions: string;
  readonly packedDimensions: string;
  readonly washTech?: string;
  readonly cycleMinutes: number;
  readonly lintFilter: string;
  readonly spinRpm: number;
  readonly waterLiters?: number;
  readonly whPerKg: number;
  readonly powerW?: number;
  readonly weightKg: number;
  readonly aliases: readonly string[];
}

function toshibaWasher(input: ToshibaWasherInput): FlagshipDeviceSeed {
  const specs: Specs = {
    category_slug: 'washing-machines',
    availability: AVAILABLE,
    design: {
      dimensions: `${input.dimensions} mm (width x depth x height)`,
      materials: 'Galvanized steel cabinet, stainless steel drum',
      build: `Top load. Packed size ${input.packedDimensions} mm. Fuzzy Logic Control, Crystal Star drum, resume of an interrupted wash, tub clean, child lock, anti-rat mesh underneath, delay finish timer`,
      colors: ['Xám Sậm'],
    },
    connectivity: {},
    regulatory: {},
    custom_fields: {
      capacity_kg: input.capacityKg,
      drum_type: 'top_load',
      spin_rpm: input.spinRpm,
      cycle_minutes: input.cycleMinutes,
      energy_wh_per_kg: input.whPerKg,
      weight_kg: input.weightKg,
      power_supply: '220-240 V, 50 Hz',
      origin: 'Thailand',
      programs: TOSHIBA_PROGRAMS,
      control: 'Fuzzy Logic Control',
      lint_filter: input.lintFilter,
      ...(input.series ? { series: input.series } : {}),
      ...(input.washTech ? { wash_technology: input.washTech } : {}),
      ...(input.waterLiters ? { water_liters: input.waterLiters } : {}),
      ...(input.powerW ? { power_w: input.powerW } : {}),
    },
  };
  return seed({
    categorySlug: 'washing-machines',
    brand: 'Toshiba',
    model: input.model,
    itemSlug: input.itemSlug,
    screenSizeInch: null,
    url: input.url,
    description: `Máy giặt cửa trên Toshiba ${input.model}, khối lượng giặt ${input.capacityKg} kg, lồng giặt thép không gỉ, điều khiển Fuzzy Logic, chu trình giặt tiêu chuẩn ${input.cycleMinutes} phút, tốc độ vắt ${input.spinRpm} vòng/phút, hiệu suất năng lượng ${input.whPerKg} Wh/kg, màu Xám Sậm, sản xuất tại Thái Lan.`,
    colors: ['Xám Sậm'],
    specifications: specs,
    keySpecs: {},
    aliases: input.aliases,
  });
}

// ---------------------------------------------------------------------------------------
// Air conditioners (Casper Vietnam product pages)
// ---------------------------------------------------------------------------------------

interface CasperAcInput {
  readonly model: string;
  readonly itemSlug: string;
  readonly url: string;
  readonly btu: number;
  readonly cspf: number;
  readonly powerW: number;
  readonly refrigerant: string;
  readonly refrigerantCharge?: string;
  readonly airflow: string;
  readonly features: string;
  readonly powerSupply: string;
  readonly maxHeightM: number;
  readonly aliases: readonly string[];
}

function casperAc(input: CasperAcInput): FlagshipDeviceSeed {
  const specs: Specs = {
    category_slug: 'air-conditioners',
    availability: AVAILABLE,
    design: { build: `Technologies: ${input.features}` },
    connectivity: {},
    regulatory: {},
    custom_fields: {
      inverter: true,
      cooling_ways: 1,
      hp_rating: 1,
      btu: input.btu,
      room_area_max_m2: 15,
      power_w: input.powerW,
      energy_stars: 3,
      cspf: input.cspf,
      refrigerant: input.refrigerant,
      ...(input.refrigerantCharge ? { refrigerant_charge: input.refrigerantCharge } : {}),
      indoor_airflow_m3h: input.airflow,
      liquid_pipe_mm: 6.35,
      gas_pipe_mm: 9.52,
      standard_pipe_length_m: 5,
      max_height_difference_m: input.maxHeightM,
      power_supply: input.powerSupply,
    },
  };
  return seed({
    categorySlug: 'air-conditioners',
    brand: 'Casper',
    model: input.model,
    itemSlug: input.itemSlug,
    screenSizeInch: null,
    url: input.url,
    description: `Điều hòa Casper Inverter 1 chiều 1 HP ${input.model}, công suất làm lạnh ${input.btu} BTU/h, phòng dưới 15 m², hiệu suất năng lượng 3 sao (CSPF ${input.cspf}), điện năng tiêu thụ ${input.powerW} W, môi chất lạnh ${input.refrigerant}.`,
    colors: [],
    specifications: specs,
    keySpecs: {},
    aliases: input.aliases,
  });
}

// ---------------------------------------------------------------------------------------
// Cameras
// ---------------------------------------------------------------------------------------

function sonyZv1(): FlagshipDeviceSeed {
  return seed({
    categorySlug: 'cameras',
    brand: 'Sony',
    model: 'ZV-1',
    itemSlug: 'zv-1',
    screenSizeInch: null,
    url: SONY_ZV1,
    description:
      'Máy ảnh Sony ZV-1 dành cho vlog, cảm biến Exmor RS CMOS loại 1.0 (13,2 x 8,8 mm) 20,1 megapixel, ống kính ZEISS Vario-Sonnar T* 24-70 mm F1.8-2.8, quay 4K XAVC S, màn hình cảm ứng 3,0 inch xoay lật, Wi-Fi và Bluetooth 4.1, pin NP-BX1.',
    colors: [],
    specifications: {
      category_slug: 'cameras',
      availability: AVAILABLE,
      design: {
        dimensions: '105.5 x 60.0 x 43.5 mm (width x height x depth)',
        weight_g: 294,
        build:
          'Weight 294 g with battery and memory card, 267 g body only. Operating temperature 0 to 40 C',
      },
      display: {
        size_inch: 3,
        type: 'LCD TFT, touch panel, vari-angle (about 176 degrees open, 270 degrees rotation)',
        resolution: '921,600 dots (4:3)',
        features: 'Touch focus and touch panel, manual focus magnifier 5.3x and 10.7x',
      },
      battery: {
        type: 'NP-BX1 rechargeable battery pack',
        charging: 'USB charging and USB power supply while shooting and playback',
      },
      connectivity: {
        bluetooth: '4.1',
        wlan: 'Wi-Fi IEEE 802.11 b/g/n (2.4 GHz)',
        usb: 'Micro USB (USB 2.0 Hi-Speed)',
        other:
          'Micro HDMI, 3.5 mm microphone jack, multi interface accessory port, SDXC/SDHC and Memory Stick cards',
      },
      regulatory: {},
      custom_fields: {
        camera_type: 'vlog',
        sensor_format: '1_inch',
        megapixels: 20.1,
        video_resolution: '4K 30fps',
        sensor: '1.0-type Exmor RS CMOS, 13.2 x 8.8 mm, 3:2',
        lens: 'ZEISS Vario-Sonnar T*, 9.4-25.7 mm (24-70 mm equivalent), F1.8 (W) to F2.8 (T)',
        optical_zoom: 2.7,
        nd_filter: 'Auto / On (3 steps) / Off',
        autofocus: 'Fast Hybrid AF, 315 phase-detection points',
        stabilization:
          'Optical (still), optical with electronic compensation and anti-rotation (movie)',
        microphone: '3-capsule directional microphone with windscreen',
        iso_video: '125-12800',
        continuous_shooting_fps: 24,
        battery_life_video_min: 45,
        video_formats: 'XAVC S 4K 30p (100 Mbps), XAVC S HD, AVCHD',
      },
    },
    keySpecs: { screen: '3.0"', camera: '20.1 MP 1.0-type sensor', battery: 'NP-BX1' },
    aliases: [
      'Máy ảnh kỹ thuật số Sony ZV-1',
      'Máy ảnh Sony kỹ thuật số ZV-1',
      'Máy Ảnh Sony ZV-1 - Chính Hãng',
    ],
  });
}

interface DjiCameraInput {
  readonly model: string;
  readonly itemSlug: string;
  readonly url: string;
  readonly description: string;
  readonly specifications: Specs;
  readonly aliases: readonly string[];
}

function djiCamera(input: DjiCameraInput): FlagshipDeviceSeed {
  return seed({
    categorySlug: 'cameras',
    brand: 'DJI',
    model: input.model,
    itemSlug: input.itemSlug,
    screenSizeInch: null,
    url: input.url,
    description: input.description,
    colors: [],
    specifications: input.specifications,
    keySpecs: {},
    aliases: input.aliases,
  });
}

const ACTION4_SPECS: Specs = {
  category_slug: 'cameras',
  availability: AVAILABLE,
  design: {
    dimensions: '70.5 x 44.2 x 32.8 mm (length x width x height)',
    weight_g: 145,
    resistance:
      'IP68: waterproof to 18 m without the Waterproof Case, to 60 m with the Waterproof Case',
    build: 'Dual touchscreens, 3 microphones. Operating temperature -20 to 45 C',
  },
  display: {
    size_inch: 2.25,
    type: 'Rear 2.25-inch touchscreen; front 1.4-inch touchscreen (320 x 320, 323 ppi)',
    resolution: '360 x 640',
    ppi: 326,
    features: 'Front and rear brightness 750 cd/m2',
  },
  battery: {
    capacity_mah: 1770,
    type: 'LiPo 1S, 3.85 V, 6.8 Wh',
  },
  connectivity: {
    bluetooth: '5.0',
    wlan: 'Wi-Fi 802.11 a/b/g/n/ac (2.4 GHz and 5 GHz)',
    usb: 'USB-C',
    other: 'microSD card up to 512 GB, no built-in storage',
  },
  regulatory: {},
  custom_fields: {
    camera_type: 'action_cam',
    sensor_format: '1_1_3_inch',
    megapixels: 10,
    video_resolution: '4K 120fps',
    sensor: '1/1.3-inch CMOS',
    lens: 'FOV 155 degrees, f/2.8, focus 0.4 m to infinity',
    iso_video: '100-12800',
    stabilization: 'RockSteady 3.0 and 3.0+, HorizonBalancing, HorizonSteady',
    max_video_bitrate_mbps: 130,
    video_formats: 'MP4 (H.264/HEVC)',
    photo_formats: 'JPEG, RAW',
    battery_life_video_min: 160,
    slow_motion: '4K 120fps, 1080p 240fps',
    waterproof_depth_m: 18,
  },
};

const POCKET4_SPECS: Specs = {
  category_slug: 'cameras',
  availability: AVAILABLE,
  design: {
    dimensions: '144.2 x 44.4 x 33.5 mm (length x width x height)',
    weight_g: 190.5,
    build: '3 microphones. Three-axis gimbal. Operating temperature 0 to 40 C',
  },
  display: {
    size_inch: 2,
    type: 'Touchscreen',
    resolution: '556 x 314',
    features: 'Brightness 1000 nits',
  },
  battery: {
    capacity_mah: 1545,
    type: 'Li-ion, 7.74 V, 11.95 Wh',
    charging:
      '18 minutes to 80% and 32 minutes to 100% with the DJI 65W Portable Charger (sold separately)',
  },
  connectivity: {
    bluetooth: '5.4',
    wlan: 'Wi-Fi 802.11 a/b/g/n/ac/ax (2.4 GHz and 5 GHz)',
    other: '107 GB built-in storage, microSD card up to 1 TB',
  },
  regulatory: {},
  custom_fields: {
    sensor_format: '1_inch',
    megapixels: 37,
    video_resolution: '4K 240fps',
    sensor: '1-inch CMOS',
    lens: '20 mm equivalent, f/2.0, focus 0.2 m to infinity',
    iso_video: '50-12800',
    gimbal: 'Controllable range: pan -235 to 58, tilt -120 to 70, roll -45 to 45 degrees',
    max_video_bitrate_mbps: 180,
    video_formats: 'MP4 (HEVC)',
    photo_formats: 'JPEG, DNG',
    battery_life_video_min: 240,
    slow_motion: '4K 240fps, 1080p 240fps',
    storage_builtin_gb: 107,
  },
};

function djiAction4(combo: 'Standard' | 'Adventure'): FlagshipDeviceSeed {
  return djiCamera({
    model: `Osmo Action 4 ${combo} Combo`,
    itemSlug: `osmo-action-4-${combo.toLowerCase()}-combo`,
    url: DJI_ACTION4,
    description: `Camera hành động DJI Osmo Action 4 ${combo} Combo, cảm biến CMOS 1/1,3 inch, góc nhìn 155 độ f/2.8, quay 4K tối đa 120 khung hình/giây, chống rung RockSteady 3.0, chống nước 18 m (60 m với vỏ chống nước), pin 1770 mAh.`,
    specifications: ACTION4_SPECS,
    aliases:
      combo === 'Standard'
        ? [
            'Camera hành động DJI Osmo Action 4 Standard Combo',
            'DJI Osmo Action 4 Standard Combo',
            'Camera Hành Động DJI Osmo Action 4 Standard Combo 4K Góc Rộng | Chính Hãng | Bảo Hành 12 Tháng',
          ]
        : [
            'Camera hành động DJI Osmo Action 4 Adventure Combo',
            'DJI Osmo Action 4 Adventure Combo',
          ],
  });
}

function djiPocket4(combo: 'Standard' | 'Creator'): FlagshipDeviceSeed {
  return djiCamera({
    model: `Osmo Pocket 4 ${combo} Combo`,
    itemSlug: `osmo-pocket-4-${combo.toLowerCase()}-combo`,
    url: DJI_POCKET4,
    description: `Camera DJI Osmo Pocket 4 ${combo} Combo, gimbal ba trục, cảm biến CMOS 1 inch, ống kính tương đương 20 mm f/2.0, quay 4K tối đa 240 khung hình/giây, ảnh khoảng 37 MP, màn hình cảm ứng 2,0 inch, bộ nhớ trong 107 GB, pin 1545 mAh.`,
    specifications: POCKET4_SPECS,
    aliases:
      combo === 'Standard'
        ? ['DJI Osmo Pocket 4 Standard Combo', 'Camera hành động DJI Osmo Pocket 4 Standard Combo']
        : [
            'DJI Osmo Pocket 4 Creator Combo',
            '[CameraMall] [Hoả Tốc] DJI Osmo Pocket 4 Creator Combo - Camera 4K 240fps Gimbal Chống Rung Quay Vlog BH 12 Tháng',
          ],
  });
}

// ---------------------------------------------------------------------------------------
// Seed lists
// ---------------------------------------------------------------------------------------

export const SOURCED_SEEDS_WAVE4_WASHERS: FlagshipDeviceSeed[] = [
  toshibaWasher({
    model: 'AW-M905BV(MK)',
    itemSlug: 'aw-m905bvmk',
    url: TOSHIBA_M905,
    capacityKg: 8,
    dimensions: '515 x 525 x 940',
    packedDimensions: '575 x 585 x 990',
    cycleMinutes: 52,
    lintFilter: 'Filter bag',
    spinRpm: 700,
    waterLiters: 137,
    whPerKg: 4.15,
    powerW: 400,
    weightKg: 32,
    aliases: ['Máy giặt Toshiba 8 kg AW-M905BV(MK)', 'Máy giặt TOSHIBA 8kg AW-M905BV(MK) màu đen'],
  }),
  toshibaWasher({
    model: 'AW-M1100PV(MK)',
    itemSlug: 'aw-m1100pvmk',
    url: TOSHIBA_M1100,
    capacityKg: 10,
    series: 'T06',
    dimensions: '550 x 565 x 960',
    packedDimensions: '621 x 630 x 1020',
    washTech: 'GreatWaves',
    cycleMinutes: 59,
    lintFilter: 'Cloth bag',
    spinRpm: 700,
    waterLiters: 164,
    whPerKg: 5.12,
    weightKg: 41,
    aliases: [
      'Máy giặt Toshiba 10 kg AW-M1100PV(MK)',
      'Máy giặt Toshiba 10kg AW-M1100PV(MK) cửa trên',
    ],
  }),
  toshibaWasher({
    model: 'AW-DM1100PV(KK)',
    itemSlug: 'aw-dm1100pvkk',
    url: TOSHIBA_DM1100,
    capacityKg: 10,
    series: 'T06',
    dimensions: '550 x 565 x 960',
    packedDimensions: '621 x 630 x 1020',
    washTech: 'Great Waves',
    cycleMinutes: 59,
    lintFilter: 'Bag',
    spinRpm: 700,
    whPerKg: 2.46,
    powerW: 450,
    weightKg: 37,
    aliases: [
      'Máy giặt cửa trên Toshiba Inverter 10 kg AW-DM1100PV(KK)',
      'Máy giặt Toshiba 10 kg AW-DM1100PV(KK)',
    ],
  }),
];

export const SOURCED_SEEDS_WAVE4_AIR_CONDITIONERS: FlagshipDeviceSeed[] = [
  casperAc({
    model: 'QC-09IU36A',
    itemSlug: 'qc-09iu36a',
    url: CASPER_QC09,
    btu: 9500,
    cspf: 4.27,
    powerW: 1030,
    refrigerant: 'R32',
    refrigerantCharge: '360 g',
    airflow: '660/525/335',
    features: 'BabyCare, iClean, iFeel, SilkAir soft airflow, Turbo fast cooling, EasyCare design',
    powerSupply: '220-240 V, 50 Hz',
    maxHeightM: 10,
    aliases: [
      'Máy lạnh Casper Inverter 1 HP QC-09IU36A',
      'Điều hòa 1 chiều CASPER Inverter PrimeAir QC-09IU36A 9.000 BTU',
      'Máy lạnh Casper Inverter 1 HP QC-09IU36A - HÀNG CHÍNH HÃNG - CHỈ GIAO HCM',
    ],
  }),
  casperAc({
    model: 'JC-09IU36',
    itemSlug: 'jc-09iu36',
    url: CASPER_JC09,
    btu: 9250,
    cspf: 4.05,
    powerW: 1040,
    refrigerant: 'R32',
    airflow: '540',
    features: 'BabyCare, iClean, iFeel, Turbo fast cooling',
    powerSupply: '220-240 V, 50 Hz',
    maxHeightM: 5,
    aliases: [
      'Điều hòa CASPER JC-09IU36, 9.000 BTU, Inverter, 1 chiều, BabyCare, iClean, iFeel, XX Thái Lan',
      'Điều hòa 1 chiều CASPER Inverter 9.250BTU JC-09IU36',
    ],
  }),
];

export const SOURCED_SEEDS_WAVE4_CAMERAS: FlagshipDeviceSeed[] = [
  sonyZv1(),
  djiAction4('Standard'),
  djiAction4('Adventure'),
  djiPocket4('Standard'),
  djiPocket4('Creator'),
];

export const SOURCED_SEEDS_WAVE4: FlagshipDeviceSeed[] = [
  ...SOURCED_SEEDS_WAVE4_WASHERS,
  ...SOURCED_SEEDS_WAVE4_AIR_CONDITIONERS,
  ...SOURCED_SEEDS_WAVE4_CAMERAS,
];
