import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * Wave 3 sourced seeds, home appliances (DOS/Rate#2190): three televisions, three
 * refrigerators and three air purifiers that sell on two or more Vietnamese chains
 * (dienmayxanh, mediamart, nguyenkim, pico, tiki in the 2026-12-02 read-only census of
 * `rate.products`). Spec-only, like every seed: no listing, price, merchant or review.
 *
 * Every spec group is cited in `sources` (a whole group -> URL), the manufacturer's Vietnam
 * page. Researched on 2026-12-02 from pages fetched that day:
 *
 * - LG Vietnam: the product page's "Tat ca thong so" table (TV 43UA7350PSB, refrigerators
 *   F50BG and F40BG).
 * - Samsung Vietnam: the product page's "Thong so ky thuat" table, one page per size.
 * - Sony Vietnam: the BRAVIA 2 II "Thong so ky thuat" comparison table, the K-55S25VM2 column
 *   (DOS/Rate#2277; the page answers 403 to a plain request but loads in a browser).
 * - Toshiba Lifestyle Vietnam: the product page's "Thong So Ky Thuat" table.
 * - Philips Vietnam: the "Thong so ky thuat" table of each product page.
 *
 * What a page does not state is left out, never filled from a template (DOS/Rate#1858): no
 * panel technology on the LG TV (the page says "4K UHD" only), no certification list, no
 * price, no `images` (Rate holds no licensed picture of these yet). A group the page says
 * nothing about stays `{}` so the group exists for the spec audit, as the Wave 2 seeds do.
 * Bluetooth is the version only (DOS/Rate#1955). Values that do not fit a spec field (the
 * 94 kg of a refrigerator exceeds `design.weight_g`) sit in `custom_fields`.
 *
 * Keys are the keys the live masters already carry: appliances are sizeless, so the variant
 * is `unknown` and the backfill updates the existing master instead of adding a second one.
 *
 * Not seeded although they sell on two or more chains (no readable manufacturer page today):
 * Sony Bravia K-55S25VM2 (sony.com.vn answers 403), Toshiba 32V35RP, LG 75NU855BPSA, the Sharp
 * purifiers (sharp.com.vn does not answer), the LG AS60GHWG0 purifier (the Vietnam page is for
 * the AS60GHHG0 model), and the Samsung RT20HAR8DBU-SV refrigerator and UA65U8500H TV (the
 * specification table is rendered by script). Samsung's `UA55M77HAKXXV` and `UA65M77HAKXXV`
 * masters carry the Vietnam region code in the key; the normalizer now drops it
 * (`stripSamsungTvRegionSuffix`), so a listing of either spelling reaches the seeds below.
 */

// Manufacturer pages (Vietnam).
const SONY_K55S25VM2 = 'https://www.sony.com.vn/bravia/products/bravia-2m2/spec?sku=k-55s25vm2';
const LG_TV_43UA7350 = 'https://www.lg.com/vn/tv-va-loa-thanh/tv-uhd-4k/43ua7350psb/';
const SS_M77H_55 =
  'https://www.samsung.com/vn/tvs/mini-led-tv/m77h-55-inch-4k-smart-tv-ua55m77hakxxv/';
const SS_M77H_65 =
  'https://www.samsung.com/vn/tvs/mini-led-tv/m77h-65-inch-4k-smart-tv-ua65m77hakxxv/';
const LG_F50BG = 'https://www.lg.com/vn/tu-lanh/tu-lanh-french-door/f50bg/';
const LG_F40BG = 'https://www.lg.com/vn/tu-lanh/tu-lanh-french-door/f40bg/';
const TOSHIBA_RS696 =
  'https://www.toshiba-lifestyle.com/vn/refrigerator/side-by-side/toshiba-smart-refrigerator-555l-gr-rs696wi-pmv-60-ag';
const SS_S70D_27 =
  'https://www.samsung.com/vn/monitors/high-resolution/viewfinity-s7-27-inch-uhd-hdr10-easysetupstand-ls27d700eaexxv/';
const SS_RT31CB56248ASV =
  'https://www.samsung.com/vn/refrigerators/top-mount-freezer/rt5300c-top-mount-freezer-bespoke-305l-rt31cb56248asv/';
const PHILIPS_AC0650 = 'https://www.philips.com.vn/c-p/AC0650_10/600i-series-air-purifier';
const PHILIPS_AC2220 =
  'https://www.philips.com.vn/c-p/AC2220_10/cobra-pureprotect-quiet-2200-series';
const PHILIPS_AC3420 = 'https://www.philips.com.vn/c-p/AC3420_10/pureprotect-water-3400-series';

type Specs = FlagshipDeviceSeed['specifications'];
type KeySpecs = FlagshipDeviceSeed['key_specs'];
type Sources = Readonly<Record<string, string>>;
export type ApplianceCategory =
  | 'tvs'
  | 'refrigerators'
  | 'air-purifiers'
  | 'washing-machines'
  | 'air-conditioners'
  | 'monitors'
  | 'cameras';

export interface SeedInput {
  readonly categorySlug: ApplianceCategory;
  readonly brand: string;
  /** The model code as the manufacturer writes it, e.g. `UA55M77H`. */
  readonly model: string;
  /** Item key without the brand, e.g. `ua55m77h`. */
  readonly itemSlug: string;
  readonly screenSizeInch: number | null;
  readonly description: string;
  readonly colors: string[];
  readonly specifications: Specs;
  readonly keySpecs: KeySpecs;
  readonly url: string;
  readonly aliases: readonly string[];
}

/** Every group the seed fills cites the one manufacturer page. */
function sourcesFor(specifications: Specs, url: string): Sources {
  const out: Record<string, string> = {};
  for (const group of Object.keys(specifications)) {
    if (group !== 'category_slug') out[group] = url;
  }
  return out;
}

export function seed(input: SeedInput): FlagshipDeviceSeed {
  const brandKey = input.brand.toLowerCase();
  return {
    categorySlug: input.categorySlug,
    brand: input.brand,
    model: input.model,
    variant_name: 'Standard',
    model_key: `${brandKey}:${input.itemSlug}:unknown`,
    name: `${input.brand} ${input.model}`,
    slug: `${brandKey}-${input.itemSlug}`,
    description: input.description,
    ram_gb: null,
    storage_gb: null,
    screen_size_inch: input.screenSizeInch,
    battery_mah: null,
    has_5g: false,
    colors: input.colors,
    images: [],
    specifications: input.specifications,
    key_specs: input.keySpecs,
    sources: sourcesFor(input.specifications, input.url),
    aliases: input.aliases,
  };
}

export const AVAILABLE: NonNullable<Specs['availability']> = { status: 'Available' };

// ---------------------------------------------------------------------------------------
// Televisions
// ---------------------------------------------------------------------------------------

function lg43ua7350psb(): FlagshipDeviceSeed {
  return seed({
    categorySlug: 'tvs',
    brand: 'LG',
    model: '43UA7350PSB',
    itemSlug: '43ua7350psb',
    screenSizeInch: 43,
    url: LG_TV_43UA7350,
    description:
      'Smart tivi LG UHD AI UA73 43 inch, độ phân giải 4K (3840 x 2160), bộ xử lý Alpha 7 AI 4K thế hệ 8, HDR10 và HLG, hệ điều hành webOS 25, loa 2.0 kênh, 3 cổng HDMI (HDMI 2 hỗ trợ eARC), Bluetooth 5.1 và Wi-Fi 5.',
    colors: [],
    specifications: {
      category_slug: 'tvs',
      availability: AVAILABLE,
      display: {
        size_inch: 43,
        type: '4K UHD, direct backlight',
        resolution: '3840 x 2160 (4K Ultra HD)',
        refresh_rate_hz: 60,
        features:
          'HDR10 / HLG, FILMMAKER MODE, Dynamic Tone Mapping, 4K Super Upscaling, 10 picture modes, auto calibration, ALLM, VRR up to 60 Hz, HGIG mode',
      },
      hardware: { chipset: 'Alpha 7 AI Processor 4K Gen8', os: 'webOS 25' },
      multimedia: {
        loudspeaker: '2.0 channel, down-firing speakers',
        audio_features:
          'Alpha 7 AI Sound Pro (virtual 9.1.2 up-mix), Clear Voice Pro, LG Sound Sync, WOW Orchestra, Bluetooth Surround Ready',
      },
      connectivity: {
        bluetooth: '5.1',
        wlan: 'Wi-Fi 5',
        usb: '2 x USB 2.0',
        other:
          'HDMI x3 (HDMI 2 eARC, ALLM), Ethernet x1, RF input x2, optical S/PDIF out x1, Apple AirPlay, Apple Home, Google Cast, LG ThinQ',
      },
      design: {
        dimensions: '957 x 559 x 58.3 mm without stand; 957 x 607 x 237 mm with stand',
        weight_g: 6100,
        build: 'Weight 6.2 kg with stand, 8.2 kg packed. VESA 200 x 300 mm',
      },
      regulatory: {},
      custom_fields: {
        resolution: '4K',
        screen_size_inch: 43,
        hdmi_ports: 3,
        tuner: 'DVB-T2/T, DVB-C',
      },
    },
    keySpecs: { screen: '43"', chip: 'Alpha 7 AI Processor 4K Gen8' },
    aliases: [
      'Smart Tivi LG 43 inch 43UA7350PSB',
      'Smart Tivi 43 Inch LG UHD AI 4K 43UA7350PSB',
      'Tivi thông minh LG AI 4K 43 Inch 43UA7350PSB',
    ],
  });
}

function sonyK55s25vm2(): FlagshipDeviceSeed {
  return seed({
    categorySlug: 'tvs',
    brand: 'Sony',
    model: 'K-55S25VM2',
    itemSlug: 'k-55s25vm2',
    screenSizeInch: 55,
    url: SONY_K55S25VM2,
    description:
      'Google TV Sony BRAVIA 2 II 55 inch (K-55S25VM2), màn hình LCD đèn nền LED, độ phân giải 4K (3840 x 2160), bộ xử lý 4K X1, HDR10 và HLG, Google TV, loa 10 W + 10 W Dolby Atmos và DTS:X, 4 cổng HDMI (eARC), Wi-Fi 6 và Bluetooth 5.3.',
    colors: ['Đen'],
    specifications: {
      category_slug: 'tvs',
      availability: AVAILABLE,
      display: {
        size_inch: 55,
        type: 'LCD, LED backlight, frame dimming',
        resolution: '3840 x 2160 (4K Ultra HD)',
        refresh_rate_hz: 50,
        features:
          'HDR10 / HLG, Dynamic Contrast Enhancer, Live Colour, Rich Color Enhancer, 4K X-Reality PRO, Motionflow XR 200 (native 50 Hz), ALLM, 7 picture modes, light sensor',
      },
      hardware: { chipset: '4K Processor X1', os: 'Google TV' },
      multimedia: {
        loudspeaker: 'Open baffle speakers, full range x 2, 10 W + 10 W',
        audio_features:
          'Dolby Audio, Dolby Atmos, DTS Digital Surround, DTS Express, DTS-HD Master Audio, DTS:X',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 6 (2.4 GHz / 5 GHz)',
        usb: '2 x USB',
        other:
          'HDMI x4 (eARC/ARC, ALLM), Ethernet x1, RF input x1, digital audio out x1, Chromecast built-in, Apple AirPlay, Apple HomeKit, BRAVIA Sync',
      },
      design: {
        dimensions: '1227 x 724 x 82 mm without stand; 1227 x 782 x 288 mm with stand',
        weight_g: 13200,
        materials: 'Flat bezel, black, T-shaped slim stand',
        build: 'Weight 13.5 kg with stand, 20 kg packed. VESA 300 x 300 mm. Stand width 1019 mm',
        colors: ['Đen'],
      },
      regulatory: {},
      custom_fields: {
        panel_tech: 'LED',
        resolution: '4K',
        screen_size_inch: 55,
        hdmi_ports: 4,
        tuner: 'DVB-T/T2',
      },
    },
    keySpecs: { screen: '55"', chip: '4K Processor X1' },
    aliases: [
      'Sony Google TV BRAVIA 2 II K-55S25VM2',
      'Google Tivi Sony BRAVIA 2 II LED Nền 4K 55 inch K-55S25VM2',
      'Smart Tivi Sony Bravia 4K 55 inch K-55S25VM2',
    ],
  });
}

interface SamsungM77hInput {
  readonly inch: 55 | 65;
  readonly url: string;
  readonly dimensions: string;
  readonly weightWithoutStandG: number;
  readonly build: string;
}

function samsungM77h(input: SamsungM77hInput): FlagshipDeviceSeed {
  const code = `UA${input.inch}M77H`;
  return seed({
    categorySlug: 'tvs',
    brand: 'Samsung',
    model: code,
    itemSlug: code.toLowerCase(),
    screenSizeInch: input.inch,
    url: input.url,
    description: `Smart tivi Samsung Mini LED M77H ${input.inch} inch (${code}), độ phân giải 4K (3840 x 2160), bộ xử lý Mini LED Processor 4K, Mini LED HDR và HDR10+, Tizen Smart TV, loa 2 kênh 20 W, 3 cổng HDMI, Bluetooth 5.3 và Wi-Fi 5.`,
    colors: ['Titan Black'],
    specifications: {
      category_slug: 'tvs',
      availability: AVAILABLE,
      display: {
        size_inch: input.inch,
        type: 'Mini LED (LED)',
        resolution: '3840 x 2160',
        refresh_rate_hz: 50,
        features:
          'Mini LED HDR, HDR10+, Supreme Mini LED Dimming, Micro Dimming, Contrast Enhancer, Color Booster, Filmmaker Mode, Motion Xcelerator, DLG 120 Hz, 4K Upscaling, ALLM, VRR, HGiG',
      },
      hardware: { chipset: 'Mini LED Processor 4K', os: 'Tizen Smart TV' },
      multimedia: {
        loudspeaker: '2ch, 20 W (RMS)',
        audio_features: 'OTS Lite, Q-Symphony, Dolby 5.1 decoder (MS12 2ch), Adaptive Sound',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 5',
        usb: '1 x USB-A',
        other:
          'HDMI x3 (4K 60 Hz on HDMI 1/2/3, eARC), Ethernet x1, RF input x1, Anynet+ (HDMI-CEC), Apple AirPlay, Google Cast, Bixby',
      },
      design: {
        dimensions: input.dimensions,
        weight_g: input.weightWithoutStandG,
        materials: 'Metal Stream design, 3 bezel-less, Titan Black front',
        build: input.build,
        colors: ['Titan Black'],
      },
      regulatory: {},
      custom_fields: {
        panel_tech: 'Mini LED',
        resolution: '4K',
        screen_size_inch: input.inch,
        hdmi_ports: 3,
        tuner: 'DVB-T2 (DVB-T2C in Vietnam)',
      },
    },
    keySpecs: { screen: `${input.inch}"`, chip: 'Mini LED Processor 4K' },
    aliases: [
      `Smart AI Tivi Samsung Mini LED 4K ${input.inch} Inch ${code}`,
      `Smart Tivi MiniLED Samsung Vision AI 4K ${input.inch} inch ${code}AKXXV`,
      `Smart Tivi Samsung ${input.inch} inch ${code}`,
    ],
  });
}

// ---------------------------------------------------------------------------------------
// Refrigerators
// ---------------------------------------------------------------------------------------

interface LgFridgeInput {
  readonly model: 'F50BG' | 'F40BG';
  readonly url: string;
  readonly usableL: number;
  readonly totalL: number;
  readonly freezerL: number;
  readonly freshL: number;
  readonly dimensions: string;
  readonly weightKg: number;
  readonly kwhPerYear: number;
}

function lgFridge(input: LgFridgeInput): FlagshipDeviceSeed {
  return seed({
    categorySlug: 'refrigerators',
    brand: 'LG',
    model: input.model,
    itemSlug: input.model.toLowerCase(),
    screenSizeInch: null,
    url: input.url,
    description: `Tủ lạnh LG Inverter nhiều cửa ${input.model}, dung tích sử dụng ${input.usableL} lít (tổng ${input.totalL} lít: ngăn đông ${input.freezerL} lít, ngăn mát ${input.freshL} lít), máy nén biến tần, mặt cửa kính màu đen, tay nắm chìm, môi chất lạnh R600a.`,
    colors: ['Đen'],
    specifications: {
      category_slug: 'refrigerators',
      availability: AVAILABLE,
      design: {
        dimensions: input.dimensions,
        materials: 'Glass door, black finish',
        build:
          'Recessed handle, 4 transparent door bins, 2 tempered glass shelves, 2 vegetable boxes, 6 transparent freezer drawers, LED light',
        colors: ['Đen'],
      },
      connectivity: {},
      regulatory: {},
      custom_fields: {
        inverter: true,
        capacity_liters: input.usableL,
        total_capacity_liters: input.totalL,
        freezer_liters: input.freezerL,
        fresh_food_liters: input.freshL,
        fridge_style: 'multi_door',
        refrigerant: 'R600a',
        energy_kwh_per_year: input.kwhPerYear,
        energy_label: '3 sao',
        weight_kg: input.weightKg,
      },
    },
    keySpecs: {},
    aliases: [
      `Tủ lạnh LG Inverter ${input.usableL} lít ${input.model}`,
      `Tủ lạnh LG ${input.model}, 4 cửa, ${input.usableL} lít, mặt kính đen`,
      `Tủ lạnh LG Inverter ${input.usableL} lít Multi Door ${input.model}`,
    ],
  });
}

/** Samsung Bespoke 305 L top-freezer (DOS/Rate#2383), the "Thong so ky thuat" table of the Vietnam page. */
function samsungRt31cb56248asv(): FlagshipDeviceSeed {
  return seed({
    categorySlug: 'refrigerators',
    brand: 'Samsung',
    model: 'RT31CB56248ASV',
    itemSlug: 'rt31cb56248asv',
    screenSizeInch: null,
    url: SS_RT31CB56248ASV,
    description:
      'Tủ lạnh Samsung Bespoke AI ngăn đông trên RT31CB56248ASV, dung tích sử dụng 305 lít (ngăn đông 68 lít, ngăn mát 237 lít), máy nén Digital Inverter, công nghệ No Frost và làm lạnh đa chiều Multi Flow, ngăn đông mềm Optimal Fresh+, kết nối Wi-Fi, môi chất lạnh R-600a, màu Trắng Thạch Anh/Xanh Navy.',
    colors: ['Trắng Thạch Anh/Xanh Navy'],
    specifications: {
      category_slug: 'refrigerators',
      availability: AVAILABLE,
      design: {
        dimensions: '600 x 1715 x 647 mm (width x height x depth)',
        materials: 'Tempered glass shelves',
        build:
          'Recess handle, internal control panel, 3 tempered glass shelves, 4 door bins, 1 vegetable drawer, egg tray, LED light, deodorizing filter, twist ice maker. Packed 638 x 1810 x 683 mm, 62.5 kg packed',
        colors: ['Trắng Thạch Anh/Xanh Navy'],
      },
      connectivity: { wlan: 'Wi-Fi' },
      regulatory: {},
      custom_fields: {
        inverter: true,
        capacity_liters: 305,
        freezer_liters: 68,
        fresh_food_liters: 237,
        fridge_style: 'top_freezer',
        refrigerant: 'R600a',
        energy_label: '5 sao',
        weight_kg: 57,
      },
    },
    keySpecs: {},
    aliases: [
      'Tủ lạnh Samsung Inverter 305 lít RT31CB56248ASV',
      'Tủ lạnh Samsung Bespoke AI Inverter 305 lít RT31CB56248ASV',
      'Tủ lạnh Samsung Inverter Bespoke 305 lít RT31CB56248ASV',
    ],
  });
}

function toshibaGrRs696(): FlagshipDeviceSeed {
  return seed({
    categorySlug: 'refrigerators',
    brand: 'Toshiba',
    model: 'GR-RS696WI-PMV(60)-AG',
    itemSlug: 'gr-rs696wi-pmv60-ag',
    screenSizeInch: null,
    url: TOSHIBA_RS696,
    description:
      'Tủ lạnh thông minh Toshiba Side By Side 555 lít GR-RS696WI-PMV(60)-AG, ngăn lạnh 349 lít và ngăn đông 206 lít, máy nén Origin Inverter, khử mùi diệt khuẩn PureBio, điều khiển cảm ứng bên ngoài, tích hợp Wi-Fi (TSmartLife), màu Xám Andes, gas R600a.',
    colors: ['Xám Andes'],
    specifications: {
      category_slug: 'refrigerators',
      availability: AVAILABLE,
      design: {
        dimensions: '897 x 706 x 1765 mm',
        build:
          'Side by side, 2 doors, LED light, AlloyCooling plate, multi-directional cold air flow, Max-humid Fresh and Moisture drawers, 12 storage compartments',
        keys: 'External touch control panel with button lock',
        colors: ['Xám Andes'],
      },
      connectivity: { wlan: 'Wi-Fi (TSmartLife app)' },
      regulatory: {},
      custom_fields: {
        inverter: true,
        capacity_liters: 555,
        freezer_liters: 206,
        fresh_food_liters: 349,
        fridge_style: 'side_by_side',
        door_count: 2,
        refrigerant: 'R600a',
        deodorizing: 'PureBio',
        weight_kg: 79,
        power_supply: '220-240 V, 50 Hz',
      },
    },
    keySpecs: {},
    aliases: [
      'Tủ lạnh Toshiba Inverter 555 lít Side By Side GR-RS696WI-PMV(60)-AG',
      'Tủ lạnh 2 cánh Toshiba 555 lít GR-RS696WI-PMV(60)-AG',
      'Tủ lạnh thông minh Toshiba 555L GR-RS696WI-PMV(60)-AG',
    ],
  });
}

// ---------------------------------------------------------------------------------------
// Air purifiers (Philips Vietnam product pages)
// ---------------------------------------------------------------------------------------

interface PhilipsPurifierInput {
  readonly model: string;
  readonly itemSlug: string;
  readonly url: string;
  readonly description: string;
  readonly colors: string[];
  readonly design: NonNullable<Specs['design']>;
  readonly connectivity: NonNullable<Specs['connectivity']>;
  readonly customFields: NonNullable<Specs['custom_fields']>;
  readonly aliases: readonly string[];
}

function philipsPurifier(input: PhilipsPurifierInput): FlagshipDeviceSeed {
  return seed({
    categorySlug: 'air-purifiers',
    brand: 'Philips',
    model: input.model,
    itemSlug: input.itemSlug,
    screenSizeInch: null,
    url: input.url,
    description: input.description,
    colors: input.colors,
    specifications: {
      category_slug: 'air-purifiers',
      availability: AVAILABLE,
      design: { ...input.design, colors: input.colors },
      connectivity: input.connectivity,
      regulatory: {},
      custom_fields: input.customFields,
    },
    keySpecs: {},
    aliases: input.aliases,
  });
}

function philipsAc0650(): FlagshipDeviceSeed {
  return philipsPurifier({
    model: 'AC0650/10',
    itemSlug: 'ac0650',
    url: PHILIPS_AC0650,
    description:
      'Máy lọc không khí Philips Series 600i AC0650/10, CADR 170 m³/giờ, phòng tối đa 44 m², bộ lọc HEPA NanoProtect giữ 99,97% hạt 0,003 micron, công suất tối đa 12 W, độ ồn 19-49 dB(A), kết nối Wi-Fi 2,4 GHz với ứng dụng Philips Air+.',
    colors: ['Trắng', 'Be'],
    design: {
      dimensions: '23.7 x 24.3 x 34.1 cm (width x length x height)',
      weight_g: 2200,
      materials: 'Plastic',
      build: 'Digital touch interface. Power cord 1.6 m. Packed weight 3.2 kg',
    },
    connectivity: { wlan: 'Wi-Fi 2.4 GHz (Philips Air+ app)' },
    customFields: {
      cadr_m3h: 170,
      coverage_m2: 44,
      hepa_grade: 'HEPA',
      particle_filtration: '99.97% of particles of 0.003 micron',
      filter_layers: ['Pre-filter', 'HEPA'],
      filter_replacement: '1 year',
      noise_db_min: 19,
      noise_db_max: 49,
      max_power_w: 12,
      sleep_mode: true,
      speed_settings: 'Sleep, Medium, Turbo',
      power_supply: '100-240 V, 50/60 Hz',
      warranty: '2 years',
      origin: 'China',
    },
    aliases: [
      'Máy lọc không khí Philips AC0650/10 12W',
      'Lọc không khí Philips AC0650/10',
      'Máy lọc không khí Philips AC0650/10 -Lọc hạt mịn, Nhỏ gọn, Dành cho phòng 44m²',
    ],
  });
}

function philipsAc2220(): FlagshipDeviceSeed {
  return philipsPurifier({
    model: 'AC2220',
    itemSlug: 'ac2220',
    url: PHILIPS_AC2220,
    description:
      'Máy lọc không khí thông minh Philips PureProtect Quiet Series 2200 AC2220/10, CADR 420 m³/giờ, phòng tối đa 109 m², bộ lọc HEPA kết hợp than hoạt tính, cảm biến PM2.5, công suất tối đa 28 W, độ ồn 13-45 dB, điều khiển giọng nói Alexa và Google Home.',
    colors: ['Trắng'],
    design: {
      dimensions: 'Length 28 cm, width 48.6 cm, height 28 cm (as the page states them)',
      weight_g: 4100,
      materials: 'Plastic',
      build:
        'Digital touch interface, auto-dimming display, night light. Power cord 1.5 m. Packed weight 5.72 kg',
    },
    connectivity: { wlan: 'Wi-Fi (Philips Air+ app), voice control with Alexa and Google Home' },
    customFields: {
      cadr_m3h: 420,
      coverage_m2: 109,
      hepa_grade: 'HEPA',
      particle_filtration: '99.97% of particles of 0.003 micron',
      filter_layers: ['Pre-filter', 'HEPA', 'Activated carbon'],
      filter_replacement: '3 years',
      noise_db_min: 13,
      noise_db_max: 45,
      max_power_w: 28,
      air_quality_sensor: 'PM2.5',
      auto_mode: true,
      sleep_mode: true,
      child_lock: true,
      speed_settings: '5 levels',
      power_supply: '100-240 V, 50/60 Hz',
      warranty: '2 years (global)',
      origin: 'China',
    },
    aliases: [
      'Lọc không khí PHILIPS DTSD 109m2, AC2220',
      'Máy lọc không khí PHILIPS DTSD 109m2 AC2220',
      'Máy lọc không khí thông minh Philips AC2220',
    ],
  });
}

function philipsAc3420(): FlagshipDeviceSeed {
  return philipsPurifier({
    model: 'AC3420/10',
    itemSlug: 'ac3420',
    url: PHILIPS_AC3420,
    description:
      'Máy lọc không khí và tạo ẩm 2 trong 1 Philips PureProtect Water Series 3400 AC3420/10, CADR 300 m³/giờ, phòng tối đa 78 m², tạo ẩm 650 ml/giờ, ngăn nước 3,2 lít, cảm biến PM2.5, nhiệt độ và độ ẩm, công suất tối đa 43 W, điều khiển giọng nói Google và Alexa.',
    colors: ['Trắng'],
    design: {
      dimensions: '28.5 x 28.5 x 52 cm (width x length x height)',
      weight_g: 6500,
      materials: 'Plastic, about 30% recycled plastic',
      build:
        'Digital touch interface, night light, water tank 3.2 L. Power cord 1.8 m. Packed weight 8.1 kg',
    },
    connectivity: { wlan: 'Wi-Fi 2.4 GHz (Philips Air+ app), voice control with Google and Alexa' },
    customFields: {
      cadr_m3h: 300,
      coverage_m2: 78,
      hepa_grade: 'HEPA',
      particle_filtration: '99.97% of particles of 0.003 micron',
      filter_layers: ['Pre-filter', 'HEPA', 'Activated carbon'],
      filter_replacement: '1 year / 6 months',
      noise_db_min: 16.5,
      noise_db_max: 51,
      max_power_w: 43,
      humidifier: true,
      humidification_ml_per_hour: 650,
      water_tank_liters: 3.2,
      air_quality_sensor: 'PM2.5, temperature, humidity',
      auto_mode: true,
      sleep_mode: true,
      child_lock: true,
      speed_settings: '5 levels',
      power_supply: '100-240 V, 50/60 Hz',
      warranty: '2 years',
      origin: 'China',
    },
    aliases: [
      'Máy lọc không khí tạo ẩm Philips AC3420/10 43W',
      'Máy lọc không khí Philips AC3420/10 Hàng chính hãng',
      'Máy lọc không khí và tạo ẩm thông minh 2 trong 1 Philips AC3420/10',
    ],
  });
}

export const SOURCED_SEEDS_WAVE3_TVS: FlagshipDeviceSeed[] = [
  lg43ua7350psb(),
  sonyK55s25vm2(),
  samsungM77h({
    inch: 55,
    url: SS_M77H_55,
    dimensions: '1224.6 x 707.8 x 76.6 mm without stand; 1224.6 x 760 x 199 mm with stand',
    weightWithoutStandG: 10000,
    build:
      'Weight 10.3 kg with stand, 14.5 kg packed. Basic stand 812.6 x 199 mm. VESA 200 x 200 mm',
  }),
  samsungM77h({
    inch: 65,
    url: SS_M77H_65,
    dimensions: '1444.1 x 831.2 x 76.8 mm without stand; 1444.1 x 882.2 x 222 mm with stand',
    weightWithoutStandG: 14200,
    build:
      'Weight 14.5 kg with stand, 19.9 kg packed. Basic stand 1004.6 x 222 mm. VESA 200 x 200 mm',
  }),
];

// ---------------------------------------------------------------------------------------
// Monitors (Samsung Vietnam product page)
// ---------------------------------------------------------------------------------------

/** Samsung ViewFinity S7 S70D 27" (DOS/Rate#2383), the "Thong so ky thuat" table of the Vietnam page. */
function samsungLs27d700eaexxv(): FlagshipDeviceSeed {
  return seed({
    categorySlug: 'monitors',
    brand: 'Samsung',
    model: 'LS27D700EAEXXV',
    itemSlug: 'ls27d700eaexxv',
    screenSizeInch: 27,
    url: SS_S70D_27,
    description:
      'Màn hình Samsung ViewFinity S7 S70D 27 inch phẳng, tấm nền IPS, độ phân giải 4K UHD (3840 x 2160), tần số quét tối đa 60 Hz, thời gian phản hồi 5 ms, độ sáng 350 cd/m2, HDR10, 1,07 tỷ màu, phủ 99% sRGB, chân đế Easy Setup, 1 cổng HDMI 2.0 và 1 cổng DisplayPort 1.2.',
    colors: [],
    specifications: {
      category_slug: 'monitors',
      availability: AVAILABLE,
      display: {
        size_inch: 27,
        type: 'IPS, flat, active display 596.736 x 335.664 mm',
        resolution: '3840 x 2160 (4K UHD)',
        refresh_rate_hz: 60,
        features:
          'HDR10, brightness 350 cd/m2 (280 cd/m2 minimum), max 1.07 billion colors, 99% sRGB (typ), contrast 1000:1 (typ), viewing angle 178/178 degrees, response time 5 ms, Eye Saver Mode, Flicker Free, Picture-in-Picture, Picture-by-Picture, Adaptive Picture, factory calibration',
      },
      connectivity: {
        other: 'HDMI 2.0 x1 (HDCP 2.2), DisplayPort 1.2 x1 (HDCP 2.2), headphone jack',
      },
      multimedia: {},
      design: { build: 'Flat panel, Easy Setup stand' },
      regulatory: {},
      custom_fields: {
        size_inch: 27,
        panel_type: 'IPS',
        resolution: '4K UHD',
        refresh_rate_hz: 60,
        response_time_ms: 5,
      },
    },
    keySpecs: { screen: '27"' },
    aliases: [
      'Màn hình Samsung 27 inch LS27D700EAEXXV',
      'Màn hình Samsung LS27D700EAEXXV 27 inch 4K IPS',
    ],
  });
}

export const SOURCED_SEEDS_WAVE3_MONITORS: FlagshipDeviceSeed[] = [samsungLs27d700eaexxv()];

export const SOURCED_SEEDS_WAVE3_REFRIGERATORS: FlagshipDeviceSeed[] = [
  lgFridge({
    model: 'F50BG',
    url: LG_F50BG,
    usableL: 502,
    totalL: 550,
    freezerL: 176,
    freshL: 326,
    dimensions: '830 x 1855 x 698 mm (width x height x depth)',
    weightKg: 94,
    kwhPerYear: 557,
  }),
  lgFridge({
    model: 'F40BG',
    url: LG_F40BG,
    usableL: 400,
    totalL: 434,
    freezerL: 148,
    freshL: 252,
    dimensions: '755 x 1835 x 620 mm (width x height x depth)',
    weightKg: 77,
    kwhPerYear: 506,
  }),
  toshibaGrRs696(),
  samsungRt31cb56248asv(),
];

export const SOURCED_SEEDS_WAVE3_AIR_PURIFIERS: FlagshipDeviceSeed[] = [
  philipsAc0650(),
  philipsAc2220(),
  philipsAc3420(),
];

export const SOURCED_SEEDS_WAVE3_APPLIANCES: FlagshipDeviceSeed[] = [
  ...SOURCED_SEEDS_WAVE3_TVS,
  ...SOURCED_SEEDS_WAVE3_REFRIGERATORS,
  ...SOURCED_SEEDS_WAVE3_AIR_PURIFIERS,
  ...SOURCED_SEEDS_WAVE3_MONITORS,
];
