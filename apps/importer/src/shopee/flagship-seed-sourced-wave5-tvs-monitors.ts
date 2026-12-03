import type { FlagshipDeviceSeed } from './flagship-seed-data.js';
import { AVAILABLE, seed } from './flagship-seed-sourced-wave3-appliances.js';

/**
 * Wave 5 sourced seeds, televisions and monitors (DOS/Rate#2432): the 13 televisions and 4
 * monitors, of the 20 TV and 5 monitor keys the 2026-12-03 catalog completeness report named,
 * whose manufacturer has a readable Vietnam page. Spec-only, like every seed: no listing, price,
 * merchant or review, and no `images`.
 *
 * Every spec group is cited in `sources` (a whole group -> URL), the manufacturer's page for
 * that model. Researched on 2026-12-03 from pages fetched that day:
 *
 * - Samsung Vietnam: the product page's "Thong so ky thuat" table, rendered in the page HTML
 *   (UA55M1EH, 55M77H, UA65M8XHA, QA65S90H, QA77S90H, QA43Q5FA, QA65QN70H, UA65U8500H and the
 *   monitors G3 G32H and Odyssey G3 G30H). The U8500H page states no weight, so none is seeded.
 * - LG Vietnam: the product page's "Tat ca thong so" table (65QNED70BSA, 65QNED80BSA,
 *   75NU855BPSA, and the 27U631A-B monitor).
 * - Sony Vietnam: the BRAVIA 2 II "Thong so ky thuat" comparison table, the K-50S25VM2 column
 *   (the page answers 403 to a plain request but loads in a browser). Its VESA row has two
 *   values for five columns, so no VESA claim is made.
 * - Lenovo Vietnam: the Legion Y27qf-30 model page's "Tech Specs" (the page covers the model, not
 *   the 67A7GAC3VN SKU, and is written in English).
 *
 * What a page does not state is left out, never filled from a template (DOS/Rate#1858): no
 * panel technology on the LG 75NU855BPSA ("4K UHD" only) or the Samsung UA65U8500H (a Crystal UHD
 * line, no panel row), no certification list, no price. A TV `chip` is only the processor
 * name the page itself prints; none is invented. The Samsung Q5F pages print only "Hyper Real",
 * a picture-engine name and not a SoC, so those two seeds carry no `chip`. Values that do not fit a spec field sit in
 * `custom_fields`, using the wording the Production masters already carry (`panel_tech`,
 * `resolution`, `panel_type`, `refresh_rate_hz`, `response_time_ms`), so the backfill only fills
 * empty fields. Bluetooth is the version only (DOS/Rate#1955).
 *
 * Keys are the keys the live masters already carry. Samsung's `55M77H`, `QA43Q5FA` and
 * `QA43Q5FAAKXXV` masters predate the normalizer's size-first and region-code rules, so each is
 * its own key next to the `UA55M77H` and `QA43Q5FA` masters; merging those duplicates is
 * separate work.
 *
 * Not seeded (no readable manufacturer Vietnam page today): TCL 43S5K (tcl.com/vn lists no
 * S5K), Toshiba 32V35RP, Sharp 2T-C32BD1X, HKC MB24V39, Coocaa 32Z85 and 55V75 (the Vietnam
 * sites do not answer), Coex 55UT7002XG (coex.vn is an exhibition organiser, not a TV maker),
 * and Sony K-55S20VM2 (absent from the Sony Vietnam BRAVIA 2 II table, which lists K-55S20M2).
 */

// Manufacturer pages (Vietnam).
const SS = 'https://www.samsung.com/vn/';
const SS_M1EH_55 = `${SS}tvs/mini-led-tv/m1eh-55-inch-4k-smart-tv-ua55m1ehakxxv/`;
const SS_M77H_55 = `${SS}tvs/mini-led-tv/m77h-55-inch-4k-smart-tv-ua55m77hakxxv/`;
const SS_M8XH_65 = `${SS}tvs/mini-led-tv/m8xh-65-inch-4k-smart-tv-ua65m8xhakxxv/`;
const SS_S90H_65 = `${SS}tvs/oled-tv/s90h-65-inch-4k-smart-tv-qa65s90hakxxv/`;
const SS_S90H_77 = `${SS}tvs/oled-tv/s90h-77-inch-4k-smart-tv-qa77s90hakxxv/`;
const SS_Q5F_43 = `${SS}tvs/qled-tv/q5f-43-inch-qled-full-hd-smart-tv-qa43q5faakxxv/`;
const SS_QN70H_65 = `${SS}tvs/qled-tv/qn70h-65-inch-neo-qled-4k-mini-led-smart-tv-qa65qn70hakxxv/`;
const SS_U8500H_65 = `${SS}tvs/uhd-4k-tv/u8500h-65-inch-crystal-uhd-4k-smart-tv-ua65u8500hkxxv/`;
const SS_G3_27 = `${SS}monitors/full-hd-1080p/essential-monitor-g3-g32h-27-inch-fhd-1080p-144hz-ls27hg320eexxv/`;
const SS_G30_24 = `${SS}monitors/gaming/odyssey-g3-g30h-24-inch-200hz-fhd-ls24hg300eexxv/`;
const LG_65QNED70 = 'https://www.lg.com/vn/tv-va-loa-thanh/tv-qned-mini-led/65qned70bsa/';
const LG_65QNED80 = 'https://www.lg.com/vn/tv-va-loa-thanh/qned-evo/65qned80bsa/';
// The LG page for this key is titled "75NU855BPSB" (suffix B); the Production key and the seed
// keep BPSA, the code the listings carry. The specs are the page's for the 75NU855 model.
const LG_75NU855 = 'https://www.lg.com/vn/tv-va-loa-thanh/tv-nano-uhd-4k/75nu855bpsa/';
const LG_27U631A =
  'https://www.lg.com/vn/man-hinh-may-tinh/man-hinh-pho-thong-full-hd-qhd/27u631a-b/';
const SONY_K50S25VM2 = 'https://www.sony.com.vn/bravia/products/bravia-2m2/spec?sku=k-50s25vm2';
const LENOVO_Y27QF = 'https://www.lenovo.com/vn/vi/monitors/y27qf-30/';

type Specs = FlagshipDeviceSeed['specifications'];

interface TvInput {
  /** Model code as the live master writes it, e.g. `UA65M8XHA`. */
  readonly model: string;
  readonly inch: number;
  readonly url: string;
  readonly description: string;
  readonly colors: string[];
  /** `custom_fields.panel_tech`, only when the page names the panel technology. */
  readonly panelTech?: string;
  /** `custom_fields.resolution`, the wording the live masters use (`4K`, `Full HD`). */
  readonly resolutionLabel: string;
  readonly displayType: string;
  readonly resolution: string;
  readonly refreshHz: number;
  readonly features: string;
  /** Only a processor/SoC name the page prints; omitted when the page names none. */
  readonly chipset?: string;
  readonly os: string;
  readonly loudspeaker: string;
  readonly audioFeatures?: string;
  readonly bluetooth: string;
  readonly wlan: string;
  readonly usb: string;
  readonly other: string;
  readonly dimensions: string;
  readonly weightG?: number;
  /** A weight above the 25 kg `design.weight_g` limit goes to `custom_fields.weight_kg`. */
  readonly weightKg?: number;
  readonly materials: string;
  readonly build: string;
  readonly hdmiPorts: number;
  readonly tuner: string;
  readonly aliases: readonly string[];
}

function samsungTv(input: TvInput): FlagshipDeviceSeed {
  const design: NonNullable<Specs['design']> = {
    dimensions: input.dimensions,
    materials: input.materials,
    build: input.build,
    colors: input.colors,
  };
  if (input.weightG !== undefined) design.weight_g = input.weightG;
  const multimedia: NonNullable<Specs['multimedia']> = { loudspeaker: input.loudspeaker };
  if (input.audioFeatures) multimedia.audio_features = input.audioFeatures;
  const customFields: Record<string, string | number> = {};
  if (input.panelTech) customFields.panel_tech = input.panelTech;
  customFields.resolution = input.resolutionLabel;
  customFields.screen_size_inch = input.inch;
  customFields.hdmi_ports = input.hdmiPorts;
  customFields.tuner = input.tuner;
  if (input.weightKg !== undefined) customFields.weight_kg = input.weightKg;
  return seed({
    categorySlug: 'tvs',
    brand: 'Samsung',
    model: input.model,
    itemSlug: input.model.toLowerCase(),
    screenSizeInch: input.inch,
    url: input.url,
    description: input.description,
    colors: input.colors,
    specifications: {
      category_slug: 'tvs',
      availability: AVAILABLE,
      display: {
        size_inch: input.inch,
        type: input.displayType,
        resolution: input.resolution,
        refresh_rate_hz: input.refreshHz,
        features: input.features,
      },
      hardware: input.chipset ? { chipset: input.chipset, os: input.os } : { os: input.os },
      multimedia,
      connectivity: {
        bluetooth: input.bluetooth,
        wlan: input.wlan,
        usb: input.usb,
        other: input.other,
      },
      design,
      regulatory: {},
      custom_fields: customFields,
    },
    keySpecs: input.chipset
      ? { screen: `${input.inch}"`, chip: input.chipset }
      : { screen: `${input.inch}"` },
    aliases: input.aliases,
  });
}

/** Samsung's page words, shared by every Samsung TV below. */
const SAMSUNG_OS = 'Tizen Smart TV';
const SAMSUNG_TUNER = 'DVB-T2 (DVB-T2C in Vietnam)';

// ---------------------------------------------------------------------------------------
// Samsung televisions (Vietnam product pages)
// ---------------------------------------------------------------------------------------

function samsung(input: Omit<TvInput, 'os' | 'tuner'>): FlagshipDeviceSeed {
  return samsungTv({ ...input, os: SAMSUNG_OS, tuner: SAMSUNG_TUNER });
}

const SAMSUNG_TVS: FlagshipDeviceSeed[] = [
  samsung({
    model: 'UA55M1EH',
    inch: 55,
    url: SS_M1EH_55,
    description:
      'Smart tivi Samsung Mini LED M1EH 55 inch (UA55M1EH), độ phân giải 4K (3840 x 2160), bộ xử lý Mini LED Processor 4K, Mini LED HDR và HDR10+, Tizen Smart TV, loa 2 kênh 20 W, 3 cổng HDMI, Bluetooth 5.3 và Wi-Fi 5.',
    colors: ['Black'],
    panelTech: 'Mini LED',
    resolutionLabel: '4K',
    displayType: 'Mini LED (LED)',
    resolution: '3840 x 2160',
    refreshHz: 50,
    features:
      'Mini LED HDR, HDR10+, Supreme Mini LED Dimming, Contrast Enhancer, Color Booster, Filmmaker Mode, Motion Xcelerator, DLG 120 Hz, 4K Upscaling, ALLM, VRR, HGiG',
    chipset: 'Mini LED Processor 4K',
    loudspeaker: '2ch, 20 W (RMS)',
    audioFeatures: 'OTS Lite, Q-Symphony, Dolby 5.1 decoder (MS12 2ch), Adaptive Sound',
    bluetooth: '5.3',
    wlan: 'Wi-Fi 5',
    usb: '1 x USB-A',
    other:
      'HDMI x3 (4K 60 Hz on HDMI 1/2/3, eARC), Ethernet x1, RF input x1, Anynet+ (HDMI-CEC), Apple AirPlay, Google Cast, Bixby',
    dimensions: '1224.6 x 707.8 x 76.6 mm without stand; 1224.6 x 760 x 199 mm with stand',
    weightG: 10000,
    materials: 'Metal Stream design, 3 bezel-less, black front',
    build:
      'Weight 10.3 kg with stand, 14.5 kg packed. Basic stand 812.6 x 199 mm. VESA 200 x 200 mm',
    hdmiPorts: 3,
    aliases: [
      'Smart Tivi Samsung Mini LED 4K 55 inch UA55M1EH',
      'Smart Tivi Samsung Vision AI 4K 55 inch UA55M1EHAKXXV',
    ],
  }),
  samsung({
    model: '55M77H',
    inch: 55,
    url: SS_M77H_55,
    description:
      'Smart tivi Samsung Mini LED M77H 55 inch (UA55M77H), độ phân giải 4K (3840 x 2160), bộ xử lý Mini LED Processor 4K, Mini LED HDR và HDR10+, Tizen Smart TV, loa 2 kênh 20 W, 3 cổng HDMI, Bluetooth 5.3 và Wi-Fi 5.',
    colors: ['Titan Black'],
    panelTech: 'Mini LED',
    resolutionLabel: '4K',
    displayType: 'Mini LED (LED)',
    resolution: '3840 x 2160',
    refreshHz: 50,
    features:
      'Mini LED HDR, HDR10+, Supreme Mini LED Dimming, Micro Dimming, Contrast Enhancer, Color Booster, Filmmaker Mode, Motion Xcelerator, DLG 120 Hz, 4K Upscaling, ALLM, VRR, HGiG',
    chipset: 'Mini LED Processor 4K',
    loudspeaker: '2ch, 20 W (RMS)',
    audioFeatures: 'OTS Lite, Q-Symphony, Dolby 5.1 decoder (MS12 2ch), Adaptive Sound',
    bluetooth: '5.3',
    wlan: 'Wi-Fi 5',
    usb: '1 x USB-A',
    other:
      'HDMI x3 (4K 60 Hz on HDMI 1/2/3, eARC), Ethernet x1, RF input x1, Anynet+ (HDMI-CEC), Apple AirPlay, Google Cast, Bixby',
    dimensions: '1224.6 x 707.8 x 76.6 mm without stand; 1224.6 x 760 x 199 mm with stand',
    weightG: 10000,
    materials: 'Metal Stream design, 3 bezel-less, Titan Black front',
    build:
      'Weight 10.3 kg with stand, 14.5 kg packed. Basic stand 812.6 x 199 mm. VESA 200 x 200 mm',
    hdmiPorts: 3,
    aliases: [],
  }),
  samsung({
    model: 'UA65M8XHA',
    inch: 65,
    url: SS_M8XH_65,
    description:
      'Smart tivi Samsung Mini LED M8XH 65 inch (UA65M8XH), độ phân giải 4K (3840 x 2160), bộ xử lý NQ4 AI Gen2, Mini LED HDR và HDR10+, tần số quét 144 Hz VRR (100 Hz gốc), Tizen Smart TV, loa 2 kênh 20 W, 3 cổng HDMI, Bluetooth 5.3 và Wi-Fi 5.',
    colors: ['Đen'],
    panelTech: 'Mini LED',
    resolutionLabel: '4K',
    displayType: 'Mini LED (LED)',
    resolution: '3840 x 2160',
    refreshHz: 100,
    features:
      'Mini LED HDR, HDR10+, HDR Brightness Optimizer, Supreme Mini LED Dimming, Motion Xcelerator 144 Hz, 144 Hz VRR (100 Hz native), DLG 240 Hz, 4K AI Upscaling, Auto HDR Remastering, Filmmaker Mode, ALLM, VRR, FreeSync Premium, HGiG, Game Bar',
    chipset: 'NQ4 AI Gen2 Processor',
    loudspeaker: '2ch, 20 W (RMS)',
    audioFeatures: 'Q-Symphony, Active Voice Amplifier',
    bluetooth: '5.3',
    wlan: 'Wi-Fi 5',
    usb: '1 x USB-A',
    other:
      'HDMI x3 (4K 144 Hz on HDMI 1/2/3, eARC), Ethernet x1, Anynet+ (HDMI-CEC), Apple AirPlay, Google Cast, Bixby',
    dimensions: '1444.1 x 831.2 x 76.8 mm without stand; 1444.1 x 882.2 x 222 mm with stand',
    weightG: 14000,
    materials: 'Black front, grey stand',
    build: 'Weight 14.3 kg with stand, 19.8 kg packed. VESA 200 x 200 mm',
    hdmiPorts: 3,
    aliases: [],
  }),
  samsung({
    model: 'QA65S90H',
    inch: 65,
    url: SS_S90H_65,
    description:
      'Smart tivi Samsung OLED S90H 65 inch (QA65S90H), độ phân giải 4K (3840 x 2160), bộ xử lý NQ4 AI Gen3, OLED HDR+ và HDR10+, tần số quét 165 Hz VRR (100 Hz gốc), Tizen Smart TV, loa 2.1 kênh 40 W Dolby Atmos, 4 cổng HDMI, Bluetooth 5.3 và Wi-Fi 6.',
    colors: ['Graphite Black'],
    panelTech: 'OLED',
    resolutionLabel: '4K',
    displayType: 'OLED',
    resolution: '3840 x 2160',
    refreshHz: 100,
    features:
      'OLED HDR+, HDR10+, HDR Brightness Optimizer, Motion Xcelerator 165 Hz, 165 Hz VRR (100 Hz native), 4K AI Upscaling Pro, AI Motion Enhancer Pro, Auto HDR Remastering Pro, EyeComfort Mode, Filmmaker Mode, ALLM, VRR, FreeSync Premium Pro, HGiG, Game Bar',
    chipset: 'NQ4 AI Gen3 Processor',
    loudspeaker: '2.1ch, 40 W (RMS)',
    audioFeatures: 'Dolby Atmos, Q-Symphony, Active Voice Amplifier Pro',
    bluetooth: '5.3',
    wlan: 'Wi-Fi 6',
    usb: '2 x USB-A',
    other:
      'HDMI x4 (4K 165 Hz on HDMI 1/2/3/4, eARC), Ethernet x1, optical digital audio out x1, Anynet+ (HDMI-CEC), Apple AirPlay, Google Cast, Bixby',
    dimensions: '1444.3 x 831.7 x 39.9 mm without stand; 1444.3 x 896.7 x 265.2 mm with stand',
    weightG: 21200,
    materials: 'Graphite Black front, Space Titan stand',
    build: 'Weight 22.5 kg with stand, 27.3 kg packed. VESA 300 x 200 mm',
    hdmiPorts: 4,
    aliases: [
      'Smart Tivi OLED Samsung 4K 65 inch QA65S90H',
      'Smart Tivi OLED Samsung Vision AI 4K 65 inch QA65S90HAKXXV',
    ],
  }),
  samsung({
    model: 'QA77S90H',
    inch: 77,
    url: SS_S90H_77,
    description:
      'Smart tivi Samsung OLED S90H 77 inch (QA77S90H), độ phân giải 4K (3840 x 2160), bộ xử lý NQ4 AI Gen3, OLED HDR+ và HDR10+, tần số quét 165 Hz VRR (100 Hz gốc), Tizen Smart TV, loa 2.1 kênh 40 W Dolby Atmos, 4 cổng HDMI, Bluetooth 5.3 và Wi-Fi 6.',
    colors: ['Graphite Black'],
    panelTech: 'OLED',
    resolutionLabel: '4K',
    displayType: 'OLED',
    resolution: '3840 x 2160',
    refreshHz: 100,
    features:
      'OLED HDR+, HDR10+, HDR Brightness Optimizer, Motion Xcelerator 165 Hz, 165 Hz VRR (100 Hz native), 4K AI Upscaling Pro, AI Motion Enhancer Pro, Auto HDR Remastering Pro, EyeComfort Mode, Filmmaker Mode, ALLM, VRR, FreeSync Premium Pro, HGiG, Game Bar',
    chipset: 'NQ4 AI Gen3 Processor',
    loudspeaker: '2.1ch, 40 W (RMS)',
    audioFeatures: 'Dolby Atmos, Q-Symphony, Active Voice Amplifier Pro',
    bluetooth: '5.3',
    wlan: 'Wi-Fi 6',
    usb: '2 x USB-A',
    other:
      'HDMI x4 (4K 165 Hz on HDMI 1/2/3/4, eARC), Ethernet x1, optical digital audio out x1, Anynet+ (HDMI-CEC), Apple AirPlay, Google Cast, Bixby',
    dimensions: '1718.5 x 987.6 x 44.9 mm without stand; 1718.5 x 1058.6 x 359 mm with stand',
    weightKg: 34.8,
    materials: 'Graphite Black front, Space Titan stand',
    build: 'Weight 36.6 kg with stand, 45.9 kg packed. Stand 366 x 359 mm. VESA 400 x 300 mm',
    hdmiPorts: 4,
    aliases: [
      'Smart Tivi OLED Samsung 4K 77 inch QA77S90H',
      'Smart Tivi OLED Samsung Vision AI 4K 77 inch QA77S90HAKXXV',
    ],
  }),
  ...['QA43Q5FA', 'QA43Q5FAAKXXV'].map(model =>
    samsung({
      model,
      inch: 43,
      url: SS_Q5F_43,
      description: `Smart tivi Samsung QLED Q5F 43 inch (${model}), độ phân giải Full HD (1920 x 1080), Quantum HDR và HDR10+, Tizen Smart TV, loa 2 kênh 20 W, 2 cổng HDMI (eARC), Bluetooth 5.2 và Wi-Fi 5.`,
      colors: ['Black'],
      panelTech: 'QLED',
      resolutionLabel: 'Full HD',
      displayType: 'QLED',
      resolution: '1920 x 1080',
      refreshHz: 50,
      features: 'Quantum HDR, HDR10+, Micro Dimming Pro',
      loudspeaker: '2ch, 20 W (RMS)',
      audioFeatures: 'Q-Symphony',
      bluetooth: '5.2',
      wlan: 'Wi-Fi 5',
      usb: '1 x USB-A',
      other: 'HDMI x2 (eARC), Ethernet x1, Anynet+ (HDMI-CEC), Apple AirPlay, Bixby (voice ready)',
      dimensions: '965.9 x 563.3 x 75.8 mm without stand; 965.9 x 590 x 157.6 mm with stand',
      weightG: 6800,
      materials: 'Black front, low black stand',
      build: 'Weight 6.9 kg with stand, 9.5 kg packed. VESA 200 x 200 mm',
      hdmiPorts: 2,
      aliases: model === 'QA43Q5FA' ? [`Smart Tivi Samsung QLED Full HD 43 inch ${model}`] : [],
    })
  ),
  samsung({
    model: 'QA65QN70H',
    inch: 65,
    url: SS_QN70H_65,
    description:
      'Smart tivi Samsung Neo QLED QN70H 65 inch (QA65QN70H), độ phân giải 4K (3840 x 2160), bộ xử lý NQ4 AI, NQ HDR và HDR10+, Tizen Smart TV, loa 2 kênh 20 W, 3 cổng HDMI, Bluetooth 5.3 và Wi-Fi 5.',
    colors: ['Black'],
    panelTech: 'Neo QLED',
    resolutionLabel: '4K',
    displayType: 'Neo QLED (Mini LED)',
    resolution: '3840 x 2160',
    refreshHz: 50,
    features:
      'NQ HDR, HDR10+ (Adaptive), HDR Brightness Optimizer, Supreme Mini LED Dimming, Motion Xcelerator, DLG 120 Hz, 4K Upscaling, EyeComfort Mode, Filmmaker Mode, ALLM, HGiG, Game Bar',
    chipset: 'NQ4 AI Processor',
    loudspeaker: '2ch, 20 W (RMS)',
    audioFeatures: 'Q-Symphony, Dolby 5.1 decoder (MS12 2ch), Active Voice Amplifier',
    bluetooth: '5.3',
    wlan: 'Wi-Fi 5',
    usb: '2 x USB-A',
    other:
      'HDMI x3 (4K 60 Hz on HDMI 1/2/3, eARC), Ethernet x1, optical digital audio out x1, Anynet+ (HDMI-CEC), Apple AirPlay, Google Cast, Bixby',
    dimensions: '1450.9 x 831.8 x 25.7 mm without stand; 1450.9 x 890 x 270.4 mm with stand',
    weightG: 20800,
    materials: 'Black front, Titan Gray Aero Linear stand',
    build: 'Weight 21.3 kg with stand, 27.3 kg packed. VESA 400 x 300 mm',
    hdmiPorts: 3,
    aliases: [
      'Smart Tivi Neo QLED Samsung 4K 65 inch QA65QN70H',
      'Smart Tivi Neo QLED Samsung Vision AI 4K 65 inch QA65QN70HAKXXV',
    ],
  }),
  samsung({
    model: 'UA65U8500H',
    inch: 65,
    url: SS_U8500H_65,
    description:
      'Smart tivi Samsung Crystal UHD U8500H 65 inch (UA65U8500H), độ phân giải 4K (3840 x 2160), bộ xử lý Crystal Processor 4K, HDR và HDR10+, Tizen Smart TV, loa 2 kênh 20 W, 3 cổng HDMI (eARC), Bluetooth 5.3 và Wi-Fi 5.',
    colors: ['Đen'],
    resolutionLabel: '4K',
    displayType: 'Crystal UHD',
    resolution: '3840 x 2160',
    refreshHz: 50,
    features:
      'HDR, HDR10+, UHD Dimming, Motion Xcelerator, DLG 120 Hz, 4K Upscaling, Filmmaker Mode, ALLM, VRR, HGiG',
    chipset: 'Crystal Processor 4K',
    loudspeaker: '2ch, 20 W (RMS)',
    audioFeatures: 'Q-Symphony',
    bluetooth: '5.3',
    wlan: 'Wi-Fi 5',
    usb: '1 x USB-A',
    other:
      'HDMI x3 (4K 60 Hz on HDMI 1/2/3, eARC), Ethernet x1, Anynet+ (HDMI-CEC), Apple AirPlay, Google Cast, Bixby',
    dimensions: '1444.1 x 831.2 x 76.8 mm without stand; 1444.1 x 882.2 x 222 mm with stand',
    materials: 'Black front, Titan Gray basic stand',
    build: 'Basic stand 1004.6 x 222 mm. VESA 200 x 200 mm',
    hdmiPorts: 3,
    aliases: [
      'Smart Tivi Samsung Crystal UHD 4K 65 inch UA65U8500H',
      'Smart Tivi Samsung Vision AI 4K 65 inch UA65U8500HKXXV',
    ],
  }),
];

// ---------------------------------------------------------------------------------------
// LG and Sony televisions
// ---------------------------------------------------------------------------------------

interface LgTvInput {
  readonly model: string;
  readonly inch: number;
  readonly url: string;
  readonly description: string;
  readonly panelTech?: string;
  readonly displayType: string;
  readonly features: string;
  readonly dimensions: string;
  readonly weightG: number;
  readonly build: string;
  readonly usb: string;
  readonly other: string;
  readonly aliases: readonly string[];
}

function lgTv(input: LgTvInput): FlagshipDeviceSeed {
  const customFields: Record<string, string | number> = {};
  if (input.panelTech) customFields.panel_tech = input.panelTech;
  customFields.resolution = '4K';
  customFields.screen_size_inch = input.inch;
  customFields.hdmi_ports = 3;
  customFields.tuner = 'DVB-T2/T, DVB-C';
  return seed({
    categorySlug: 'tvs',
    brand: 'LG',
    model: input.model,
    itemSlug: input.model.toLowerCase(),
    screenSizeInch: input.inch,
    url: input.url,
    description: input.description,
    colors: [],
    specifications: {
      category_slug: 'tvs',
      availability: AVAILABLE,
      display: {
        size_inch: input.inch,
        type: input.displayType,
        resolution: '3840 x 2160 (4K Ultra HD)',
        refresh_rate_hz: 60,
        features: input.features,
      },
      hardware: { chipset: 'Alpha 7 AI Processor 4K Gen9', os: 'webOS 26' },
      multimedia: {
        loudspeaker: '2.0 channel, 20 W, down-firing speakers',
        audio_features:
          'AI Sound Pro (virtual 9.1.2 up-mix), Clear Voice Pro, LG Sound Sync, WOW Orchestra',
      },
      connectivity: {
        bluetooth: '5.3',
        wlan: 'Wi-Fi 5',
        usb: input.usb,
        other: input.other,
      },
      design: {
        dimensions: input.dimensions,
        weight_g: input.weightG,
        build: input.build,
      },
      regulatory: {},
      custom_fields: customFields,
    },
    keySpecs: { screen: `${input.inch}"`, chip: 'Alpha 7 AI Processor 4K Gen9' },
    aliases: input.aliases,
  });
}

const LG_COMMON_OTHER =
  'HDMI x3 (HDMI 2 eARC, ALLM), Ethernet x1, RF input x1, Apple AirPlay, Apple Home, Google Cast, LG ThinQ';

const LG_TVS: FlagshipDeviceSeed[] = [
  lgTv({
    model: '65QNED70BSA',
    inch: 65,
    url: LG_65QNED70,
    description:
      'Smart tivi LG QNED AI QNED70 Mini LED 65 inch (65QNED70BSA), độ phân giải 4K (3840 x 2160), bộ xử lý Alpha 7 AI 4K thế hệ 9, HDR10 và HLG, hệ điều hành webOS 26, loa 2.0 kênh 20 W, 3 cổng HDMI (HDMI 2 hỗ trợ eARC), Bluetooth 5.3 và Wi-Fi 5.',
    panelTech: 'QNED',
    displayType: '4K QNED, direct backlight',
    features:
      'HDR10 / HLG, Dynamic QNED Color Pro (100% color volume), FILMMAKER MODE, Dynamic Tone Mapping, AI HDR Remastering, 4K Super Upscaling, 9 picture modes, auto calibration, ALLM, VRR up to 60 Hz, HGIG mode',
    dimensions: '1447 x 838 x 70.8 mm without stand; 1447 x 901 x 269 mm with stand',
    weightG: 13900,
    build: 'Weight 14.1 kg with stand, 19.9 kg packed. VESA 300 x 200 mm',
    usb: '1 x USB 2.0',
    other: LG_COMMON_OTHER,
    aliases: ['Smart Tivi LG QNED AI Mini LED 4K 65 inch 65QNED70BSA'],
  }),
  lgTv({
    model: '65QNED80BSA',
    inch: 65,
    url: LG_65QNED80,
    description:
      'Smart tivi LG QNED evo AI QNED80 Mini LED 65 inch (65QNED80BSA), độ phân giải 4K (3840 x 2160), bộ xử lý Alpha 7 AI 4K thế hệ 9, đèn nền Mini LED, HDR10 và HLG, hệ điều hành webOS 26, loa 2.0 kênh 20 W, 3 cổng HDMI (HDMI 2 hỗ trợ eARC), Bluetooth 5.3 và Wi-Fi 5.',
    panelTech: 'QNED Mini LED',
    displayType: '4K QNED Mini LED',
    features:
      'HDR10 / HLG, Dynamic QNED Color Pro (100% color volume), Motion Booster 120, FILMMAKER MODE, Dynamic Tone Mapping, AI HDR Remastering, 4K Super Upscaling, 9 picture modes, auto calibration, ALLM, VRR up to 60 Hz, HGIG mode',
    dimensions: '1455 x 841 x 67.9 mm without stand; 1455 x 904 x 269 mm with stand',
    weightG: 16500,
    build: 'Weight 16.7 kg with stand, 22.4 kg packed. VESA 300 x 200 mm',
    usb: '1 x USB 2.0',
    other: `${LG_COMMON_OTHER}, optical S/PDIF out x1`,
    aliases: ['Smart Tivi LG QNED evo AI Mini LED 4K 65 inch 65QNED80BSA'],
  }),
  lgTv({
    model: '75NU855BPSA',
    inch: 75,
    url: LG_75NU855,
    description:
      'Smart tivi LG NANO AI NU85 75 inch (75NU855BPSA), độ phân giải 4K (3840 x 2160), bộ xử lý Alpha 7 AI 4K thế hệ 9, HDR10 và HLG, hệ điều hành webOS 26, loa 2.0 kênh 20 W, 3 cổng HDMI (HDMI 2 hỗ trợ eARC), Bluetooth 5.3 và Wi-Fi 5.',
    displayType: '4K UHD, direct backlight',
    features:
      'HDR10 / HLG, FILMMAKER MODE, Dynamic Tone Mapping, AI HDR Remastering, 4K Super Upscaling, 9 picture modes, auto calibration, ALLM, VRR up to 60 Hz, HGIG mode',
    dimensions: '1669 x 963 x 72.1 mm without stand; 1669 x 1026 x 361 mm with stand',
    weightG: 22100,
    build: 'Weight 22.5 kg with stand, 30.1 kg packed. VESA 300 x 300 mm',
    usb: '1 x USB 2.0',
    other: LG_COMMON_OTHER,
    aliases: ['Smart Tivi LG NANO AI 4K 75 inch 75NU855BPSA', 'Tivi LG NU85 75 inch 75NU855BPSA'],
  }),
];

const SONY_TVS: FlagshipDeviceSeed[] = [
  seed({
    categorySlug: 'tvs',
    brand: 'Sony',
    model: 'K-50S25VM2',
    itemSlug: 'k-50s25vm2',
    screenSizeInch: 50,
    url: SONY_K50S25VM2,
    description:
      'Google TV Sony BRAVIA 2 II 50 inch (K-50S25VM2), màn hình LCD đèn nền LED, độ phân giải 4K (3840 x 2160), bộ xử lý 4K X1, HDR10 và HLG, Google TV, loa 10 W + 10 W Dolby Atmos và DTS:X, 4 cổng HDMI (eARC), Wi-Fi 6 và Bluetooth 5.3.',
    colors: ['Đen'],
    specifications: {
      category_slug: 'tvs',
      availability: AVAILABLE,
      display: {
        size_inch: 50,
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
        dimensions: '1111 x 655 x 80 mm without stand; 1111 x 714 x 255 mm with stand',
        weight_g: 9800,
        materials: 'Flat bezel, black, T-shaped slim stand',
        build: 'Weight 10 kg with stand, 14 kg packed. Stand width 886 mm',
        colors: ['Đen'],
      },
      regulatory: {},
      custom_fields: {
        panel_tech: 'LED',
        resolution: '4K',
        screen_size_inch: 50,
        hdmi_ports: 4,
        tuner: 'DVB-T/T2',
      },
    },
    keySpecs: { screen: '50"', chip: '4K Processor X1' },
    aliases: [
      'Google Tivi Sony BRAVIA 2 II LED Nền 4K 50 inch K-50S25VM2',
      'Smart Tivi Sony Bravia 4K 50 inch K-50S25VM2',
    ],
  }),
];

export const SOURCED_SEEDS_WAVE5_TVS: FlagshipDeviceSeed[] = [
  ...SAMSUNG_TVS,
  ...LG_TVS,
  ...SONY_TVS,
];

// ---------------------------------------------------------------------------------------
// Monitors
// ---------------------------------------------------------------------------------------

interface MonitorInput {
  readonly brand: string;
  readonly model: string;
  readonly itemSlug: string;
  readonly inch: number;
  readonly url: string;
  readonly description: string;
  readonly displayType: string;
  readonly resolution: string;
  readonly resolutionLabel: string;
  readonly refreshHz: number;
  readonly responseMs: number;
  readonly features: string;
  readonly connectivityOther: string;
  readonly multimedia: NonNullable<Specs['multimedia']>;
  readonly design: NonNullable<Specs['design']>;
  readonly aliases: readonly string[];
}

function monitor(input: MonitorInput): FlagshipDeviceSeed {
  return seed({
    categorySlug: 'monitors',
    brand: input.brand,
    model: input.model,
    itemSlug: input.itemSlug,
    screenSizeInch: input.inch,
    url: input.url,
    description: input.description,
    colors: [],
    specifications: {
      category_slug: 'monitors',
      availability: AVAILABLE,
      display: {
        size_inch: input.inch,
        type: input.displayType,
        resolution: input.resolution,
        refresh_rate_hz: input.refreshHz,
        features: input.features,
      },
      connectivity: { other: input.connectivityOther },
      multimedia: input.multimedia,
      design: input.design,
      regulatory: {},
      custom_fields: {
        size_inch: input.inch,
        panel_type: 'IPS',
        resolution: input.resolutionLabel,
        refresh_rate_hz: input.refreshHz,
        response_time_ms: input.responseMs,
      },
    },
    keySpecs: { screen: `${input.inch}"` },
    aliases: input.aliases,
  });
}

export const SOURCED_SEEDS_WAVE5_MONITORS: FlagshipDeviceSeed[] = [
  monitor({
    brand: 'Samsung',
    model: 'G3 G32H LS27HG320EEXXV',
    itemSlug: 'g3-g32h-ls27hg320eexxv',
    inch: 27,
    url: SS_G3_27,
    description:
      'Màn hình Samsung Essential Monitor G3 G32H 27 inch phẳng, tấm nền IPS, độ phân giải Full HD (1920 x 1080), tần số quét tối đa 144 Hz, thời gian phản hồi 1 ms (MPRT), độ sáng 250 cd/m2, FreeSync, 1 cổng HDMI 1.4, 1 cổng DisplayPort 1.2 và chân đế xoay chỉnh độ cao.',
    displayType: 'IPS, flat, active display 597.888 x 336.312 mm',
    resolution: '1920 x 1080 (Full HD)',
    resolutionLabel: 'Full HD',
    refreshHz: 144,
    responseMs: 1,
    features:
      'Brightness 250 cd/m2 (200 cd/m2 minimum), contrast 1000:1, viewing angle 178/178 degrees, response time 1 ms (MPRT), max 16.7 million colors, FreeSync, Eye Saver Mode, Flicker Free, Eco Saving Plus, Auto Source Switch',
    connectivityOther:
      'HDMI 1.4 x1 (HDCP 2.2), DisplayPort 1.2 x1 (HDCP 2.2), D-Sub x1, USB-A 3.2 Gen1 downstream x4',
    multimedia: {},
    design: {
      dimensions: '611.6 x 361.9 x 57.2 mm without stand; 611.6 x 539.2 x 219.7 mm with stand',
      weight_g: 3700,
      build:
        'Flat panel, HAS pivot stand (height 130 mm, tilt -5 to 24 degrees, swivel +/-45 degrees). Weight 5.6 kg with stand. VESA 100 x 100 mm',
    },
    aliases: [],
  }),
  monitor({
    brand: 'Samsung',
    model: 'Odyssey G3 G30H LS24HG300EEXXV',
    itemSlug: 'odyssey-g3-g30h-ls24hg300eexxv',
    inch: 24,
    url: SS_G30_24,
    description:
      'Màn hình gaming Samsung Odyssey G3 G30H 24 inch phẳng, tấm nền IPS, độ phân giải Full HD (1920 x 1080), tần số quét tối đa 200 Hz, thời gian phản hồi 1 ms (MPRT), độ sáng 250 cd/m2, HDR10, FreeSync Premium, 1 cổng HDMI 2.0 và 1 cổng DisplayPort 1.4.',
    displayType: 'IPS, flat, active display 527.04 x 296.46 mm',
    resolution: '1920 x 1080 (Full HD)',
    resolutionLabel: 'Full HD',
    refreshHz: 200,
    responseMs: 1,
    features:
      'HDR10, brightness 250 cd/m2 (200 cd/m2 minimum), contrast 1000:1, viewing angle 178/178 degrees, response time 1 ms (MPRT), max 16.7 million colors, 95% sRGB, FreeSync Premium, Eye Saver Mode',
    connectivityOther: 'HDMI 2.0 x1 (HDCP 2.2), DisplayPort 1.4 x1 (HDCP 2.2)',
    multimedia: {},
    design: {
      dimensions: '539.5 x 324.7 x 50.7 mm without stand; 539.5 x 420.8 x 217.4 mm with stand',
      weight_g: 2400,
      build:
        'Flat panel, simple stand (tilt -2 to 20 degrees), no speakers. Weight 2.8 kg with stand. VESA 75 x 75 mm',
    },
    aliases: [],
  }),
  monitor({
    brand: 'LG',
    model: '27U631A-B.ATVQ',
    itemSlug: '27u631a-batvq',
    inch: 27,
    url: LG_27U631A,
    description:
      'Màn hình LG 27U631A-B 27 inch IPS, độ phân giải QHD (2560 x 1440), tần số quét tối đa 100 Hz, thời gian phản hồi 5 ms (GtG), độ sáng 250 cd/m2, phủ 99% sRGB, HDR10, cổng USB-C (15 W), HDMI và thiết kế 3 cạnh không viền.',
    displayType: 'IPS, anti-glare, 3-side borderless',
    resolution: '2560 x 1440 (QHD)',
    resolutionLabel: '2K QHD',
    refreshHz: 100,
    responseMs: 5,
    features:
      'HDR10, brightness 250 cd/m2 typical (200 cd/m2 minimum), contrast 1000:1 typical, sRGB 99% (typ), viewing angle 178/178 degrees, 16.7M colors (8 bit), Flicker Safe, Reader Mode, Black Stabilizer, Super Resolution+, factory color calibration',
    connectivityOther: 'HDMI x1, USB-C x1 (100 Hz, 15 W power delivery), headphone out',
    multimedia: {},
    design: {
      dimensions: '613.2 x 362.5 x 43.7 mm without stand; 613.2 x 454.8 x 215 mm with stand',
      weight_g: 3600,
      build: 'Tilt-adjustable stand. Weight 4.4 kg with stand, 5.7 kg packed. VESA 100 x 100 mm',
    },
    aliases: ['Màn hình LG 27U631A-B.ATVQ 27 inch QHD IPS'],
  }),
  monitor({
    brand: 'Lenovo',
    model: 'Legion Y27qf-30 67A7GAC3VN',
    itemSlug: 'legion-y27qf-30-67a7gac3vn',
    inch: 27,
    url: LENOVO_Y27QF,
    description:
      'Màn hình gaming Lenovo Legion Y27qf-30 27 inch IPS, độ phân giải QHD (2560 x 1440), tần số quét 240 Hz (ép xung 250 Hz), thời gian phản hồi 0,5 ms (MPRT), độ sáng 400 cd/m2, phủ 99% sRGB và 90% DCI-P3, AMD FreeSync Premium, 2 cổng HDMI 2.0 và 1 cổng DisplayPort 1.4.',
    displayType: 'IPS, anti-glare, 3-side NearEdgeless',
    resolution: '2560 x 1440 (QHD)',
    resolutionLabel: '2K',
    refreshHz: 240,
    responseMs: 0.5,
    features:
      'Refresh rate 240 Hz (overclock to 250 Hz), response time 0.5 ms (MPRT) / 1 ms (Level 4), brightness 400 cd/m2 typical, dynamic contrast 3M:1, 99% sRGB and 90% DCI-P3, AMD FreeSync Premium, Adaptive Sync, Natural Low Blue Light, factory calibration, TUV Rheinland Eye Comfort',
    connectivityOther:
      'HDMI 2.0 x2, DisplayPort 1.4 x1, audio out 3.5 mm x1, USB 3.2 Gen 1 hub (1 upstream Type-B, 3 downstream Type-A)',
    multimedia: { loudspeaker: 'Integrated speakers, 2 x 3 W' },
    design: {
      dimensions: '613.7 x 536.5 x 258.8 mm with stand, highest position',
      build:
        'Stand with lift 135 mm, tilt -5 to 25 degrees, swivel +/-30 degrees, pivot +/-90 degrees. VESA 100 x 100 mm',
    },
    aliases: [],
  }),
];

export const SOURCED_SEEDS_WAVE5_TVS_MONITORS: FlagshipDeviceSeed[] = [
  ...SOURCED_SEEDS_WAVE5_TVS,
  ...SOURCED_SEEDS_WAVE5_MONITORS,
];
