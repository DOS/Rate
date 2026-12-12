import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * Wave 2 sourced seeds, smartwatches and earbuds (DOS/Rate#2046): nine smartwatches and five
 * earbuds that the 2026-11-29 Rate Services listing census (run 46214455900) found on two or
 * more chains with no master and no seed. Spec-only, like every seed: no listing, price,
 * merchant or review. Every spec group is cited in `sources` (a whole group, or a field path
 * where the page is narrower, -> URL), the manufacturer's Vietnam page first. Researched on
 * 2026-11-30 from pages fetched that day.
 *
 * What the pages do not state is left out, never filled from a template (DOS/Rate#1858): no
 * RAM or storage on the Huawei watches, no chipset on Huawei and the Samsung Watch8, no audio
 * chip on the earbuds, no CE, FCC or QCVN list, no Bluetooth profile list (Bluetooth is the
 * version only, DOS/Rate#1955), no camera group, no 5G flag, no listing price and no `images`
 * (Rate holds no licensed picture of these yet). A group the page says nothing about stays
 * `{}` so the spec audit finds it, exactly as the Wave 1 Samsung buds do for `hardware`.
 *
 * Keys follow the current normalizer (DOS/Rate#2030, PR #2035): Huawei and Samsung watches
 * are sizeless lines (the title's `40mm` / `46mm` is dropped), so one seed holds both sizes
 * and the size-dependent values name their size. The Samsung pages state 32GB, so those keys
 * end `:32gb`; Huawei states no storage and its keys end `:standard`, which the matcher also
 * hands a listing keyed `unknown` (a sizeless line takes a live `standard` variant). Earbuds
 * use `:standard` like the Wave 1 earbuds. A Samsung or Huawei value that exists only on the
 * LTE or cellular SKU says so; the Huawei pages state no cellular model at all.
 *
 * Not seeded although the census lists them (no readable manufacturer page today): Apple
 * Watch Series 11 42mm and AirPods 4 (apple.com serves the Series 12 and AirPods 5 pages at
 * the retired URLs in every region), Garmin fenix 9 / 9 Pro / Forerunner 165 / 970 and Sony
 * WF-C510 (garmin.com and sony.com refuse automated reads), Samsung Galaxy Buds Core (no
 * Vietnam or US page), and the `khac:` keys (Logitech G325, Razer Hammerhead V3, Marshall
 * Minor IV, ATK Neptune N9 Pro, Masstel Hero 30, Kidcare Sight S25), which discovery never
 * matches.
 */

// Huawei Vietnam specification pages (consumer.huawei.com/vn).
const HW = 'https://consumer.huawei.com/vn/wearables';
const HW_GT7 = `${HW}/watch-gt7/specs/`;
const HW_GT7_PRO = `${HW}/watch-gt7-pro/specs/`;
const HW_W5 = `${HW}/watch-5/specs/`;
const HW_W6 = `${HW}/watch-6/specs/`;
const HW_W6_PRO = `${HW}/watch-6-pro/specs/`;
const HW_FIT5 = `${HW}/watch-fit5/specs/`;
const HW_FIT5_PRO = `${HW}/watch-fit5-pro/specs/`;
// Samsung Vietnam product pages (the specification table is on each SKU page).
const SS = 'https://www.samsung.com/vn/watches/galaxy-watch';
const W9_40 = `${SS}/galaxy-watch9-40mm-graphite-bluetooth-sm-l340nzkaxxv/`;
const W9_44 = `${SS}/galaxy-watch9-44mm-graphite-bluetooth-sm-l350nzkaxxv/`;
const W9_LTE = `${SS}/galaxy-watch9-40mm-graphite-lte-sm-l345fzkaxxv/`;
const W8_40 = `${SS}/galaxy-watch8-40mm-silver-bluetooth-sm-l320nzsaxxv/`;
const W8_44 = `${SS}/galaxy-watch8-44mm-silver-bluetooth-sm-l330nzsaxxv/`;
const W8_LTE = `${SS}/galaxy-watch8-40mm-silver-lte-sm-l325fzsaxxv/`;
const W8_US = 'https://www.samsung.com/us/watches/galaxy-watch8/';
/**
 * The product-gallery photo each samsung.com/vn page shows for its model number (DOS/Rate#3677).
 * A Bluetooth and an LTE case look the same, so the 44 mm LTE seed, which has no page of its own,
 * takes the 44 mm Bluetooth photo.
 */
const SSI = 'https://images.samsung.com/is/image/samsung/p6pim/vn';
const W9_PHOTOS: Readonly<Record<string, string>> = {
  '40': `${SSI}/f2607/gallery/vn-galaxy-watch9-l340-sm-l340nzkaxxv-thumb-553765869`,
  '44': `${SSI}/f2607/gallery/vn-galaxy-watch9-l350-sm-l350nzkaxxv-thumb-553765924`,
  '40-lte': `${SSI}/f2607/gallery/vn-galaxy-watch9-l345-sm-l345fzkaxxv-thumb-553765975`,
};
const W8_PHOTOS: Readonly<Record<string, string>> = {
  '40': `${SSI}/f2507/gallery/vn-galaxy-watch8-l320-sm-l320nzsaxxv-thumb-547653044`,
  '44': `${SSI}/f2507/gallery/vn-galaxy-watch8-l330-sm-l330nzsaxxv-thumb-547653084`,
  '40-lte': `${SSI}/f2507/gallery/vn-galaxy-watch8-l325-sm-l325fzsaxxv-thumb-547653119`,
};
// Earbud pages.
const JBL_VN = 'https://vn.jbl.com/in-ear-headphones/LIVEBEAM4.html';
const MI_LITE = 'https://www.mi.com/vn/product/redmi-buds-8-lite/specs/';
const MI_ACTIVE = 'https://www.mi.com/vn/product/redmi-buds-8-active/specs/';
const MI_PRO = 'https://www.mi.com/vn/product/redmi-buds-8-pro/specs/';
const OPPO_ENCO2 = 'https://www.oppo.com/vn/accessories/oppo-enco-buds2/specs/';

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
  'bands_4g',
  'bands_3g',
  'bands_2g',
  'technology',
  'data_speed',
  'sim_type',
  'volte',
  'vowifi',
].map(field => `cellular.${field}`);
const UNSOURCED_REGULATORY = ['fcc_approval', 'sar_head', 'sar_body', 'sar_simultaneous'].map(
  field => `regulatory.${field}`
);

/** Huawei states no RAM, storage, chipset, battery capacity, cellular or regulatory value. */
const HUAWEI_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  ...UNSOURCED_REGULATORY,
  'hardware.ram_gb',
  'hardware.storage_gb',
  'hardware.chipset',
  'hardware.cpu',
  'battery.capacity_mah',
  'key_specs.camera',
  'key_specs.ram',
  'key_specs.storage',
  'key_specs.chip',
];
/** Samsung states storage, RAM, the CPU and each size's capacity; the rest is unsourced. */
const SAMSUNG_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...UNSOURCED_REGULATORY,
  'battery.capacity_mah',
  'key_specs.camera',
];
const EARBUD_RETRACTIONS: readonly string[] = [
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  ...UNSOURCED_REGULATORY,
  'design.biometrics',
  ...['size_inch', 'type', 'resolution', 'refresh_rate_hz', 'ppi', 'protection', 'features'].map(
    field => `display.${field}`
  ),
  ...['cpu', 'gpu', 'ram_gb', 'storage_gb', 'storage_expansion', 'os'].map(
    field => `hardware.${field}`
  ),
  'connectivity.wlan',
  'connectivity.location',
  'connectivity.nfc',
  'multimedia.headphone_jack_35mm',
  'battery.capacity_mah',
  'key_specs.screen',
  'key_specs.camera',
  'key_specs.storage',
  'key_specs.ram',
];

type Specs = FlagshipDeviceSeed['specifications'];
type KeySpecs = FlagshipDeviceSeed['key_specs'];
type Sources = Readonly<Record<string, string>>;

interface SeedInput {
  readonly brand: string;
  readonly model: string;
  /** Item key without the brand, e.g. `watch-gt-7`. */
  readonly itemSlug: string;
  readonly variantKey: string;
  readonly variantName: string;
  readonly storageGb: number | null;
  readonly ramGb: number | null;
  readonly description: string;
  readonly colors: string[];
  readonly specifications: Specs;
  readonly keySpecs: KeySpecs;
  readonly sources: Sources;
  readonly aliases: readonly string[];
}

function seed(
  categorySlug: 'smartwatches' | 'earbuds',
  retract: readonly string[],
  input: SeedInput
): FlagshipDeviceSeed {
  const brandKey = input.brand.toLowerCase();
  const suffix = input.variantKey === 'standard' ? '' : `-${input.variantKey}`;
  return {
    categorySlug,
    brand: input.brand,
    model: input.model,
    variant_name: input.variantName,
    model_key: `${brandKey}:${input.itemSlug}:${input.variantKey}`,
    name: `${input.brand} ${input.model}`,
    slug: `${brandKey}-${input.itemSlug}${suffix}`,
    description: input.description,
    ram_gb: input.ramGb,
    storage_gb: input.storageGb,
    screen_size_inch: null,
    battery_mah: null,
    has_5g: false,
    colors: input.colors,
    images: [],
    specifications: input.specifications,
    key_specs: input.keySpecs,
    sources: input.sources,
    aliases: input.aliases,
    // Template values an earlier AI or template write may have left on a master of this key.
    // Any retract list also makes the backfill overwrite the master's columns and description
    // from the seed (`seedMasterSpecUpdate`), which is intended: the seed is the sourced truth.
    retract_spec_fields: retract,
  };
}

// ---------------------------------------------------------------------------------------
// Huawei smartwatches (consumer.huawei.com/vn specification pages)
// ---------------------------------------------------------------------------------------

const HUAWEI_PHONE_OS = 'Works with phones running Android 9.0 or later and iOS 13.0 or later';
const HUAWEI_ON_SALE = 'Listed for sale on the Huawei Vietnam official site';
const HUAWEI_SPEAKER = 'Built-in speaker';
const HUAWEI_MIC = 'Built-in microphone';
const HUAWEI_GNSS_DUAL =
  'GPS (L1 + L5 dual band), GLONASS, BeiDou (B1I + B1C + B2a), Galileo (E1 + E5a), QZSS (L1 + L5), NavIC';
const HUAWEI_GNSS_W5 = 'L1: GPS, GLONASS, Galileo, BeiDou, QZSS; L5: GPS, Galileo, BeiDou, QZSS';
const HUAWEI_GNSS_W6 =
  'GPS (L1 + L5 dual band), GLONASS, BeiDou (B1I + B1C + B2a), Galileo (E1 + E5a), QZSS (L1 + L5)';

function huaweiSources(url: string, extra: Sources = {}): Sources {
  return {
    availability: url,
    design: url,
    display: url,
    hardware: url,
    battery: url,
    connectivity: url,
    'connectivity.bluetooth': url,
    cellular: url,
    multimedia: url,
    regulatory: url,
    ...extra,
  };
}

function huaweiWatch(input: {
  readonly model: string;
  readonly itemSlug: string;
  readonly url: string;
  readonly description: string;
  readonly colors: string[];
  readonly design: NonNullable<Specs['design']>;
  readonly display: NonNullable<Specs['display']>;
  readonly battery: NonNullable<Specs['battery']>;
  readonly connectivity: NonNullable<Specs['connectivity']>;
  readonly keySpecs: KeySpecs;
  readonly aliases: readonly string[];
}): FlagshipDeviceSeed {
  return seed('smartwatches', HUAWEI_RETRACTIONS, {
    brand: 'Huawei',
    model: input.model,
    itemSlug: input.itemSlug,
    variantKey: 'standard',
    variantName: 'Tiêu chuẩn',
    storageGb: null,
    ramGb: null,
    description: input.description,
    colors: input.colors,
    specifications: {
      category_slug: 'smartwatches',
      availability: { status: HUAWEI_ON_SALE },
      design: { ...input.design, colors: input.colors },
      display: input.display,
      hardware: { os: HUAWEI_PHONE_OS },
      battery: input.battery,
      connectivity: { ...input.connectivity, nfc: true },
      // The Huawei pages state no cellular model, so the group the audit needs stays empty.
      cellular: {},
      multimedia: { loudspeaker: HUAWEI_SPEAKER, audio_features: HUAWEI_MIC },
      // No certification or regulatory value is stated.
      regulatory: {},
    },
    keySpecs: input.keySpecs,
    sources: huaweiSources(input.url),
    aliases: input.aliases,
  });
}

function huaweiGt7(): FlagshipDeviceSeed {
  return huaweiWatch({
    model: 'Watch GT 7',
    itemSlug: 'watch-gt-7',
    url: HW_GT7,
    description:
      'Huawei Watch GT 7 hai cỡ 46 mm và 41 mm, vỏ thép không gỉ, màn hình AMOLED 466 x 466 pixel sáng đến 3000 nit, GPS hai tần số, Bluetooth 6.0, NFC, kháng nước 5 ATM và IP69, pin đến 21 ngày (46 mm) hoặc 14 ngày (41 mm).',
    colors: ['Xanh dương', 'Vàng', 'Đen', 'Hồng', 'Trắng pha xanh lá'],
    design: {
      dimensions: '46 mm: 46 x 46 x 10.95 mm; 41 mm: 41.3 x 41.3 x 9.99 mm',
      materials: 'Stainless steel case',
      build:
        'Weight without strap: about 51.3 g (46 mm); about 36.5-37.6 g (41 mm, by colour). Fits 140-210 mm (46 mm) or 120-180 mm (41 mm) wrists',
      resistance: '5 ATM (ISO 22810:2010) and IP69 (IEC 60529:2013)',
      keys: 'Home button (rotating crown) and side button',
    },
    display: {
      type: 'AMOLED colour display',
      resolution: '466 x 466 pixels (46 mm: 1.47 in, 317 ppi; 41 mm: 1.32 in, 352 ppi)',
      features: 'Up to 3000 nits peak brightness',
    },
    battery: {
      type: '46 mm: up to 21 days maximum, 12 days typical, 7 days with always-on display, 51 h in trail-run mode. 41 mm: up to 14 days maximum, 7 days typical, 5 days with always-on display, 32 h in trail-run mode',
      charging: 'Wireless charging dock with cable; charger input max 5V-10V DC/2A',
    },
    connectivity: {
      bluetooth: '6.0',
      location: HUAWEI_GNSS_DUAL,
      sensors:
        'Accelerometer, gyroscope, magnetometer, optical heart rate sensor, barometer, temperature sensor, ambient light sensor',
    },
    keySpecs: {
      screen: 'AMOLED 466 x 466 px, 1.47 in (46 mm) or 1.32 in (41 mm), up to 3000 nits',
      battery: 'Up to 21 days (46 mm), 14 days (41 mm)',
    },
    aliases: [
      'Đồng hồ thông minh Huawei Watch GT 7 46mm',
      'Huawei Watch GT 7 41mm dây cao su',
      'Huawei Watch GT 7',
    ],
  });
}

function huaweiGt7Pro(): FlagshipDeviceSeed {
  return huaweiWatch({
    model: 'Watch GT 7 Pro',
    itemSlug: 'watch-gt-7-pro',
    url: HW_GT7_PRO,
    description:
      'Huawei Watch GT 7 Pro 46 mm vỏ hợp kim titanium, màn hình AMOLED 1.47 inch 466 x 466 pixel sáng đến 3000 nit, ECG, cảm biến độ sâu và lặn đến 40 m, GPS hai tần số, Bluetooth 6.0, NFC, kháng nước 5 ATM và IP69, pin đến 21 ngày.',
    colors: ['Vàng', 'Xanh lá', 'Đen'],
    design: {
      dimensions: '45.6 x 45.6 x 11.25 mm',
      weight_g: 55.5,
      materials: 'Titanium alloy case',
      build: 'Weight about 55.5 g without strap. Fits 140-210 mm wrists',
      resistance: '5 ATM, IP69, diving to a depth of 40 m',
      keys: 'Home button (rotating crown) and side button',
    },
    display: {
      size_inch: 1.47,
      type: 'AMOLED colour display',
      resolution: '466 x 466 pixels',
      ppi: 317,
      features: 'Up to 3000 nits peak brightness',
    },
    battery: {
      type: 'Up to 21 days maximum, 12 days typical, 7 days with always-on display, 51 h in trail-run mode',
      charging: 'Wireless charging dock with cable; charger input max 5V-10V DC/2A',
    },
    connectivity: {
      bluetooth: '6.0',
      location: HUAWEI_GNSS_DUAL,
      sensors:
        'Accelerometer, gyroscope, magnetometer, optical heart rate sensor, barometer, temperature sensor, ambient light sensor, ECG sensor, depth sensor',
    },
    keySpecs: {
      screen: 'AMOLED 1.47 in, 466 x 466 px, up to 3000 nits',
      battery: 'Up to 21 days',
    },
    aliases: [
      'Đồng hồ thông minh Huawei Watch GT 7 Pro 46mm',
      'Huawei Watch GT 7 Pro titanium',
      'Huawei Watch GT 7 Pro',
    ],
  });
}

function huaweiWatch5(): FlagshipDeviceSeed {
  return huaweiWatch({
    model: 'Watch 5',
    itemSlug: 'watch-5',
    url: HW_W5,
    description:
      'Huawei Watch 5 hai cỡ 46 mm và 42 mm, màn hình AMOLED LTPO 2.0 466 x 466 pixel sáng đến 3000 nit, ECG, cảm biến độ sâu và X-TAP, GPS L1 + L5, Wi-Fi 6, Bluetooth 5.2, NFC, kháng nước 5 ATM và IP69.',
    colors: ['Tím', 'Đen', 'Be', 'Trắng'],
    design: {
      dimensions: '46 mm: 46 x 46.7 x 11.3 mm; 42 mm: 42 x 42.5 x 10.5 mm',
      materials:
        '46 mm: aerospace-grade titanium alloy frame (purple) or 316L stainless steel frame (black); 42 mm: 904L stainless steel frame (beige) or 316L stainless steel frame (white); reinforced synthetic fibre back',
      build:
        'Weight without strap: 46 mm about 58 g (purple) or 63 g (black); 42 mm about 51 g (beige) or 48 g (white). Fits 140-210 mm (46 mm) or 120-190 mm (42 mm) wrists',
      resistance: '5 ATM and IP69',
      keys: 'Top button (rotating crown), bottom button and HUAWEI X-TAP',
    },
    display: {
      type: 'AMOLED LTPO 2.0',
      resolution: '466 x 466 pixels (46 mm: 1.5 in, 310 ppi; 42 mm: 1.38 in, 338 ppi)',
      features: 'Up to 3000 nits peak brightness',
    },
    battery: {
      type: '46 mm: standard mode 4.5 days typical, 3 days with always-on display; power-saving mode up to 11 days maximum, 7 days typical, 4.5 days with always-on display. 42 mm: standard mode 3 days typical, 2 days with always-on display; power-saving mode up to 7 days maximum, 5 days typical, 3 days with always-on display',
      charging:
        'HUAWEI WATCH Wireless SuperCharger (2nd generation) in the box; charger input max 5V-10V DC/2A',
    },
    connectivity: {
      bluetooth: '5.2',
      wlan: 'Wi-Fi 6 (IEEE 802.11a/b/g/n/ac/ax 1 x 1), 2.4 GHz + 5 GHz',
      location: HUAWEI_GNSS_W5,
      sensors:
        'Accelerometer, gyroscope, compass, optical heart rate sensor 6.0, barometer, ambient light sensor, body temperature sensor, ECG sensor, depth sensor, X-TAP sensor',
    },
    keySpecs: {
      screen: 'AMOLED LTPO 2.0 466 x 466 px, 1.5 in (46 mm) or 1.38 in (42 mm), up to 3000 nits',
      battery: 'Up to 11 days power-saving (46 mm), 7 days (42 mm)',
    },
    aliases: ['Đồng hồ thông minh Huawei Watch 5 - 46mm', 'Smartwatch Huawei Watch 5'],
  });
}

function huaweiWatch6(): FlagshipDeviceSeed {
  return huaweiWatch({
    model: 'Watch 6',
    itemSlug: 'watch-6',
    url: HW_W6,
    description:
      'Huawei Watch 6 hai cỡ 42 mm và 46 mm, màn hình LTPO 2.0 AMOLED 466 x 466 pixel sáng đến 3000 nit, ECG, cảm biến độ sâu và X-TAP, GPS L1 + L5, Bluetooth 5.2, NearLink, NFC, kháng nước 5 ATM và IP69, sạc nhanh không dây.',
    colors: ['Vàng Hồng', 'Đen', 'Xanh Dương'],
    design: {
      dimensions: '42 mm: 42.3 x 42.3 x 10.2 mm; 46 mm: 46.4 x 46.4 x 10.9 mm',
      materials:
        '42 mm: aluminium alloy front, polymer composite back; 46 mm: stainless steel front, polymer composite back',
      build:
        'Weight without strap: about 38 g (42 mm); about 60 g (46 mm). Fits 120-180 mm (42 mm rose gold) or 140-210 mm (46 mm) wrists',
      resistance: '5 ATM, IP69, diving to a depth of 40 m',
      keys: 'Home button (rotating crown) and side button',
    },
    display: {
      type: 'LTPO 2.0 AMOLED',
      resolution: '466 x 466 pixels (42 mm: 1.38 in, 338 ppi; 46 mm: 1.5 in, 310 ppi)',
      features: 'Up to 3000 nits peak brightness',
    },
    battery: {
      type: '46 mm: standard mode 4.5 days typical, 3 days with always-on display; power-saving mode up to 11 days maximum, 7 days typical, 4.5 days with always-on display. 42 mm: standard mode 3 days typical, 2 days with always-on display; power-saving mode up to 7 days maximum, 5 days typical, 3 days with always-on display',
      charging:
        'Fast wireless charging with the HUAWEI WATCH Wireless SuperCharger (USB-C, 2nd generation); charger input max 5V-10V DC/2A',
    },
    connectivity: {
      bluetooth: '5.2',
      wlan: 'Wi-Fi 2.4 GHz + 5 GHz',
      location: HUAWEI_GNSS_W6,
      sensors:
        'Accelerometer, gyroscope, compass, optical heart rate sensor, barometer, ambient light sensor, body temperature sensor, ECG sensor, depth sensor, X-TAP sensor',
      other: 'NearLink supported',
    },
    keySpecs: {
      screen: 'LTPO 2.0 AMOLED 466 x 466 px, 1.38 in (42 mm) or 1.5 in (46 mm), up to 3000 nits',
      battery: 'Up to 11 days power-saving (46 mm), 7 days (42 mm)',
    },
    aliases: [
      'Đồng hồ thông minh HUAWEI WATCH 6 46mm',
      'Đồng hồ thông minh Huawei Watch 6 42mm',
      'Smartwatch Huawei Watch 6',
    ],
  });
}

function huaweiWatch6Pro(): FlagshipDeviceSeed {
  return huaweiWatch({
    model: 'Watch 6 Pro',
    itemSlug: 'watch-6-pro',
    url: HW_W6_PRO,
    description:
      'Huawei Watch 6 Pro hai cỡ 43 mm (gốm) và 46 mm (titanium), màn hình LTPO 2.0 AMOLED 466 x 466 pixel sáng đến 3500 nit, ECG, cảm biến độ sâu và X-TAP, GPS L1 + L5, Bluetooth 5.2, NearLink, NFC, kháng nước 5 ATM và IP69.',
    colors: ['Gốm trắng', 'Titanium đen'],
    design: {
      dimensions: '43 mm: 43.5 x 43.5 x 10.2 mm; 46 mm: 46.4 x 46.4 x 11.4 mm',
      materials: '43 mm: ceramic front and back; 46 mm: titanium front, ceramic back',
      build:
        'Weight without strap: about 50 g (43 mm ceramic); about 60 g (46 mm titanium). Fits 130-190 mm (43 mm ceramic) or 140-210 mm (46 mm) wrists',
      resistance: '5 ATM, IP69, diving to a depth of 40 m',
      keys: 'Home button (rotating crown) and side button',
    },
    display: {
      type: 'LTPO 2.0 AMOLED',
      resolution: '466 x 466 pixels (43 mm: 1.38 in, 338 ppi; 46 mm: 1.5 in, 310 ppi)',
      features: 'Up to 3500 nits peak brightness',
    },
    battery: {
      type: '46 mm: standard mode 4.5 days typical, 3 days with always-on display; power-saving mode up to 11 days maximum, 7 days typical, 4.5 days with always-on display. 43 mm: standard mode 3 days typical, 2 days with always-on display; power-saving mode up to 7 days maximum, 5 days typical, 3 days with always-on display',
      charging:
        'Fast wireless charging with the HUAWEI WATCH Wireless SuperCharger (USB-C, 2nd generation); charger input max 5V-10V DC/2A',
    },
    connectivity: {
      bluetooth: '5.2',
      wlan: 'Wi-Fi 2.4 GHz + 5 GHz',
      location: HUAWEI_GNSS_W6,
      sensors:
        'Accelerometer, gyroscope, compass, optical heart rate sensor, barometer, ambient light sensor, body temperature sensor, ECG sensor, depth sensor, X-TAP sensor',
      other: 'NearLink supported',
    },
    keySpecs: {
      screen: 'LTPO 2.0 AMOLED 466 x 466 px, 1.38 in (43 mm) or 1.5 in (46 mm), up to 3500 nits',
      battery: 'Up to 11 days power-saving (46 mm), 7 days (43 mm)',
    },
    aliases: [
      'Đồng hồ thông minh HUAWEI WATCH 6 Pro 46mm',
      'Đồng hồ thông minh Huawei Watch 6 Pro 43mm',
      'Smartwatch Huawei Watch 6 Pro',
    ],
  });
}

function huaweiFit5(): FlagshipDeviceSeed {
  return huaweiWatch({
    model: 'Watch Fit 5',
    itemSlug: 'watch-fit-5',
    url: HW_FIT5,
    description:
      'Huawei Watch Fit 5 vỏ hợp kim nhôm 27 g, màn hình AMOLED 1.82 inch 480 x 408 pixel sáng đến 2500 nit, GPS hai tần số, Bluetooth 6.0, NFC, kháng nước 5 ATM và IP6X, pin đến 10 ngày khi dùng ít.',
    colors: ['Xám - xanh', 'Tím', 'Xanh lá', 'Trắng', 'Đen'],
    design: {
      dimensions: '42.9 x 38.2 x 9.5 mm',
      weight_g: 27,
      materials: 'Aluminium alloy case',
      build: 'Weight about 27 g without strap. Fits 120-190 mm (purple) or 130-210 mm wrists',
      resistance: '5 ATM and IP6X',
      keys: 'Home button (rotating crown) and side button',
    },
    display: {
      size_inch: 1.82,
      type: 'AMOLED colour display',
      resolution: '480 x 408 pixels',
      ppi: 347,
      features: 'Up to 2500 nits peak brightness',
    },
    battery: {
      type: 'Up to 10 days with light use, 7 days with typical use, 4 days with always-on display',
      charging: 'Wireless charging dock with cable; charger input 5V-10V DC/2A',
    },
    connectivity: {
      bluetooth: '6.0',
      location: HUAWEI_GNSS_DUAL,
      sensors:
        'Accelerometer, gyroscope, magnetometer, ambient light sensor, optical heart rate sensor, barometer, temperature sensor',
    },
    keySpecs: {
      screen: 'AMOLED 1.82 in, 480 x 408 px, up to 2500 nits',
      battery: 'Up to 10 days light use, 7 days typical',
    },
    aliases: [
      'HUAWEI Watch Fit 5',
      'Đồng hồ thông minh Huawei Watch Fit 5',
      'Smartwatch Huawei Watch Fit 5',
    ],
  });
}

function huaweiFit5Pro(): FlagshipDeviceSeed {
  return huaweiWatch({
    model: 'Watch Fit 5 Pro',
    itemSlug: 'watch-fit-5-pro',
    url: HW_FIT5_PRO,
    description:
      'Huawei Watch Fit 5 Pro khung nhôm, viền titanium, kính sapphire 2.5D, màn hình AMOLED 1.92 inch 480 x 408 pixel sáng đến 3000 nit, ECG, lặn đến 40 m, GPS hai tần số, Bluetooth 6.0, NFC, kháng nước 5 ATM và IP6X.',
    colors: ['Cam chuyển sắc', 'Trắng', 'Đen'],
    design: {
      dimensions: '44.5 x 40.8 x 9.5 mm',
      weight_g: 30.4,
      materials: 'Aluminium alloy mid-frame, titanium alloy bezel, 2.5D sapphire glass',
      build: 'Weight about 30.4 g without strap. Fits 130-210 mm wrists',
      resistance: '5 ATM, IP6X, diving to a depth of 40 m',
      keys: 'Home button (rotating crown) and side button',
    },
    display: {
      size_inch: 1.92,
      type: 'AMOLED colour display',
      resolution: '480 x 408 pixels',
      ppi: 328,
      protection: '2.5D sapphire glass',
      features: 'Up to 3000 nits peak brightness',
    },
    battery: {
      type: 'Up to 10 days with light use, 7 days with typical use, 4 days with always-on display',
      charging: 'Wireless charging dock with cable; charger input 5V-10V DC/2A',
    },
    connectivity: {
      bluetooth: '6.0',
      location: HUAWEI_GNSS_DUAL,
      sensors:
        'Accelerometer, gyroscope, magnetometer, optical heart rate sensor, barometer, temperature sensor, ambient light sensor, ECG sensor, depth sensor',
    },
    keySpecs: {
      screen: 'AMOLED 1.92 in, 480 x 408 px, up to 3000 nits, sapphire glass',
      battery: 'Up to 10 days light use, 7 days typical',
    },
    aliases: [
      'HUAWEI WATCH FIT 5 Pro',
      'Đồng hồ thông minh Huawei Watch Fit 5 Pro',
      'Smartwatch Huawei Watch Fit 5 Pro',
    ],
  });
}

// ---------------------------------------------------------------------------------------
// Samsung Galaxy Watch9 and Watch8 (samsung.com/vn product pages)
// ---------------------------------------------------------------------------------------

const SAMSUNG_SENSORS =
  'Accelerometer, barometer, bioelectrical impedance analysis sensor, ECG sensor, gyro sensor, geomagnetic sensor, ambient light sensor, optical heart rate sensor';
const SAMSUNG_LTE_FDD =
  'FDD-LTE B1, B2, B3, B4, B5, B7, B8, B12, B13, B14, B18, B19, B20, B25, B26, B28, B66, B71';
const SAMSUNG_LTE_TDD = 'TDD-LTE B34, B38, B39, B40, B41';

/**
 * One seed per Samsung Galaxy Watch case size and connectivity (DOS/Rate#3026): the watch is keyed
 * by size and LTE (`samsung:galaxy-watch8-44mm-lte:32gb`), so each variant is its own master and
 * the size's own dimensions, display and battery are stated, not both sizes in one text. A variant
 * no merchant lists yet stays a draft until a second chain does.
 */
interface SamsungWatchGeneration {
  readonly gen: 8 | 9;
  readonly colors: string[];
  readonly bluetooth: string;
  readonly chipset?: string;
  readonly cpu: string;
  readonly location: string;
  readonly sensors: string;
  readonly batteryNote: string;
  /** Per case size: dimensions, weight, display, battery, the pages that state them. */
  readonly sizes: Readonly<
    Record<
      40 | 44,
      {
        readonly dimensions: string;
        readonly weight: string;
        readonly inch: string;
        readonly resolution: string;
        readonly battery: number;
        readonly page: string;
      }
    >
  >;
  /** The Samsung Vietnam model number per size and connectivity, where a page states one. */
  readonly models: Readonly<Record<string, string | undefined>>;
  /** The samsung.com/vn gallery photo per size and connectivity (same keys as `models`). */
  readonly photos: Readonly<Record<string, string>>;
  readonly ltePage: string;
  readonly ltePageSize: 40 | 44;
  readonly availabilityExtra?: string;
  readonly ramSource?: string;
  readonly description: string;
}

const SAMSUNG_WATCH_GENERATIONS: readonly SamsungWatchGeneration[] = [
  {
    gen: 9,
    colors: ['Graphite', 'Silver'],
    bluetooth: '6.0',
    chipset: 'Snapdragon Wear Elite Platform',
    cpu: '5-core, 2.1 GHz and 1.95 GHz',
    location: 'GPS, GLONASS, BeiDou, Galileo, QZSS',
    sensors: SAMSUNG_SENSORS,
    batteryNote: 'up to 40 h with always-on display off, up to 30 h with it on',
    sizes: {
      40: {
        dimensions: '42.7 x 40.4 x 8.6 mm',
        weight: '31.5 g',
        inch: '1.3 in, 34 mm',
        resolution: '438 x 438 pixels',
        battery: 390,
        page: W9_40,
      },
      44: {
        dimensions: '46.0 x 43.7 x 8.6 mm',
        weight: '34 g',
        inch: '1.5 in, 37.3 mm',
        resolution: '480 x 480 pixels',
        battery: 445,
        page: W9_44,
      },
    },
    // samsung.com/vn states the 40 mm LTE model (SM-L345) only; no page states the 44 mm LTE one.
    models: { '40': 'SM-L340', '44': 'SM-L350', '40-lte': 'SM-L345' },
    photos: W9_PHOTOS,
    ltePage: W9_LTE,
    ltePageSize: 40,
    availabilityExtra: 'Security updates until 2031-07-31',
    description:
      'vi xử lý Snapdragon Wear Elite 5 nhân, RAM 2GB, bộ nhớ 32GB, Wear OS Powered by Samsung, Bluetooth 6.0, NFC, kháng nước 5 ATM',
  },
  {
    gen: 8,
    colors: ['Silver', 'Graphite'],
    bluetooth: '5.3',
    cpu: '5-core, 1.6 GHz and 1.5 GHz',
    location: 'GPS, GLONASS, BeiDou, Galileo',
    sensors: SAMSUNG_SENSORS.replace(
      'geomagnetic sensor, ambient',
      'geomagnetic sensor, infrared temperature sensor, ambient'
    ),
    batteryNote: 'up to 40 h with always-on display off',
    sizes: {
      40: {
        dimensions: '42.7 x 40.4 x 8.6 mm',
        weight: '30.0 g',
        inch: '1.3 in, 34 mm',
        resolution: '438 x 438 pixels',
        battery: 325,
        page: W8_40,
      },
      44: {
        dimensions: '46.0 x 43.7 x 8.6 mm',
        weight: '34.0 g',
        inch: '1.5 in, 37.3 mm',
        resolution: '480 x 480 pixels',
        battery: 435,
        page: W8_44,
      },
    },
    // samsung.com/vn states the 40 mm LTE model (SM-L325) only; no page states the 44 mm LTE one.
    models: { '40': 'SM-L320', '44': 'SM-L330', '40-lte': 'SM-L325' },
    photos: W8_PHOTOS,
    ltePage: W8_LTE,
    ltePageSize: 40,
    ramSource: W8_US,
    description:
      'CPU 5 nhân, RAM 2GB, bộ nhớ 32GB, Wear OS Powered by Samsung, Bluetooth 5.3, NFC, kháng nước 5 ATM',
  },
];

function samsungGalaxyWatch(
  g: SamsungWatchGeneration,
  size: 40 | 44,
  lte: boolean
): FlagshipDeviceSeed {
  const spec = g.sizes[size];
  const family = `Galaxy Watch${g.gen}`;
  const variant = `${size}mm${lte ? '-lte' : ''}`;
  const modelNumber = g.models[`${size}${lte ? '-lte' : ''}`];
  const connectivityName = lte ? 'LTE' : 'Bluetooth';
  const lteSource = lte ? g.ltePage : spec.page;
  const status = [
    modelNumber
      ? `On sale at samsung.com/vn (${connectivityName} ${modelNumber} ${size} mm)`
      : `LTE variant of the ${size} mm watch; samsung.com/vn lists the LTE model for the ${g.ltePageSize} mm case only`,
    // The update date is on the Bluetooth pages only, and an LTE seed cites the LTE page.
    lte ? undefined : g.availabilityExtra,
  ]
    .filter(Boolean)
    .join('. ');
  const sources: Record<string, string> = {
    availability: lteSource,
    design: spec.page,
    'design.dimensions': spec.page,
    display: spec.page,
    'display.resolution': spec.page,
    hardware: spec.page,
    battery: spec.page,
    connectivity: spec.page,
    'connectivity.bluetooth': spec.page,
    cellular: lteSource,
    multimedia: spec.page,
    regulatory: lteSource,
    'regulatory.certifications': lteSource,
  };
  if (g.ramSource) sources['hardware.ram_gb'] = g.ramSource;
  const photo = g.photos[`${size}${lte ? '-lte' : ''}`] ?? g.photos[String(size)];
  // A Bluetooth seed clears the LTE values an earlier combined seed left on the master.
  const watchSeed = seed(
    'smartwatches',
    lte ? SAMSUNG_RETRACTIONS : [...SAMSUNG_RETRACTIONS, ...CELLULAR_FIELDS],
    {
      brand: 'Samsung',
      model: `${family} ${size}mm${lte ? ' LTE' : ''}`,
      itemSlug: `galaxy-watch${g.gen}-${variant}`,
      variantKey: '32gb',
      variantName: '32GB',
      storageGb: 32,
      ramGb: 2,
      description: `Samsung ${family} ${size} mm bản ${connectivityName}: màn hình Super AMOLED ${spec.inch.split(',')[0]} ${spec.resolution.replace(' pixels', '')}, ${g.description}, pin ${spec.battery} mAh.`,
      colors: g.colors,
      specifications: {
        category_slug: 'smartwatches',
        availability: { status },
        design: {
          dimensions: spec.dimensions,
          build: `Weight: ${spec.weight}. Battery is not removable`,
          resistance: '5 ATM',
          colors: g.colors,
        },
        display: {
          type: 'Super AMOLED, 16M colours',
          resolution: `${spec.resolution} (${spec.inch})`,
        },
        hardware: {
          ...(g.chipset ? { chipset: g.chipset } : {}),
          cpu: g.cpu,
          ram_gb: 2,
          storage_gb: 32,
          os: 'Wear OS Powered by Samsung',
        },
        battery: {
          type: `Lithium-ion, ${spec.battery} mAh typical; ${g.batteryNote}`,
        },
        connectivity: {
          bluetooth: g.bluetooth,
          wlan: 'Wi-Fi 802.11a/b/g/n, 2.4 GHz + 5 GHz',
          location: g.location,
          nfc: true,
          sensors: g.sensors,
        },
        // Only the LTE model states cellular values; the Bluetooth model has none.
        cellular: lte
          ? {
              technology: '3G WCDMA, 4G LTE FDD, 4G LTE TDD',
              bands_3g: 'B1, B2, B4, B5, B8',
              bands_4g: `${SAMSUNG_LTE_FDD}; ${SAMSUNG_LTE_TDD}`,
              sim_type: 'Pre-installed SIM',
            }
          : {},
        multimedia: {
          audio_features: 'Audio playback formats: MP3, M4A, 3GA, AAC, OGG, OGA, WAV, AMR, AWB',
        },
        regulatory: {
          certifications: modelNumber
            ? `Model number ${modelNumber} (Vietnam SKU codes end XXV)`
            : 'Vietnam SKU codes end XXV',
        },
      },
      keySpecs: {
        screen: `Super AMOLED ${spec.inch.split(',')[0]} ${spec.resolution.replace(' pixels', '')}`,
        chip: g.chipset ? `${g.chipset}, 5-core` : '5-core CPU, 1.6 GHz and 1.5 GHz',
        battery: `${spec.battery} mAh`,
        storage: '32GB',
        ram: '2GB',
      },
      sources,
      aliases: [
        `Samsung ${family} ${size}mm ${lte ? 'LTE' : 'Bluetooth'}`,
        `Đồng hồ thông minh Samsung ${family} ${size}mm${lte ? ' LTE' : ''}`,
      ],
    }
  );
  return photo ? { ...watchSeed, images: [photo] } : watchSeed;
}

const samsungGalaxyWatchSeeds = (): FlagshipDeviceSeed[] =>
  SAMSUNG_WATCH_GENERATIONS.flatMap(g =>
    ([40, 44] as const).flatMap(size => [
      samsungGalaxyWatch(g, size, false),
      samsungGalaxyWatch(g, size, true),
    ])
  );

// ---------------------------------------------------------------------------------------
// Earbuds
// ---------------------------------------------------------------------------------------

interface EarbudInput {
  readonly brand: string;
  readonly model: string;
  readonly itemSlug: string;
  readonly description: string;
  readonly colors: string[];
  readonly specifications: Specs;
  readonly keySpecs: KeySpecs;
  readonly sources: Sources;
  readonly aliases: readonly string[];
}

function earbud(input: EarbudInput): FlagshipDeviceSeed {
  return seed('earbuds', EARBUD_RETRACTIONS, {
    ...input,
    variantKey: 'standard',
    variantName: 'Tiêu chuẩn',
    storageGb: null,
    ramGb: null,
  });
}

function jblLiveBeam4(): FlagshipDeviceSeed {
  return earbud({
    brand: 'JBL',
    model: 'Live Beam 4',
    itemSlug: 'live-beam-4',
    description:
      'Tai nghe JBL Live Beam 4: củ loa dynamic 10 mm, chống ồn chủ động True Adaptive Noise Cancelling 2.0, 6 micro, hộp sạc màn hình thông minh, Bluetooth 6.0 hỗ trợ LE Audio và Auracast, kháng bụi nước IP55, pin đến 48 giờ khi tắt ANC (tai nghe 12 giờ, hộp sạc thêm 36 giờ), sạc không dây Qi.',
    colors: ['Purple', 'Orange', 'Black', 'Sand', 'Green', 'Silver', 'Blue'],
    specifications: {
      category_slug: 'earbuds',
      availability: { status: 'On sale at vn.jbl.com (item JBLLIVEBEAM4BLK, black)' },
      design: {
        weight_g: 9.7,
        build:
          'Weight: 9.7 g per earbud; charging case 73 g; 82.7 g in total. Four sets of ear tips in the box',
        resistance: 'IP55 dust and water resistant',
        keys: 'Touch control on the earbuds; touchscreen on the Smart Charging Case',
        colors: ['Purple', 'Orange', 'Black', 'Sand', 'Green', 'Silver', 'Blue'],
      },
      // The page states no audio chip, so the group the audit requires stays {}.
      hardware: {},
      battery: {
        type: 'Earbuds up to 12 h with ANC off (10 h with ANC on); charging case adds 36 h; up to 48 h in total with ANC off; talk time up to 6.5 h',
        charging:
          'Fast charge: 10 min over USB Type-C gives 4 h of playback; Qi wireless charging; about 2 h for a full charge',
      },
      connectivity: {
        bluetooth: '6.0',
        usb: 'USB Type-C charging',
        sensors: 'Six microphones with beamforming and AI noise reduction',
        other: 'LE Audio, Auracast, multipoint connection, JBL Headphones app',
      },
      multimedia: {
        loudspeaker:
          '10 mm dynamic driver; sensitivity 98 dB (1 kHz / 1 mW); frequency response 20 Hz-40 kHz; impedance 16 ohm',
        audio_features:
          'True Adaptive Noise Cancelling 2.0, Smart Ambient, Hi-Res Audio wireless, Spatial Sound, JBL Signature Sound, Personi-Fi 3.0, voice detection',
      },
      regulatory: {
        certifications: 'JBL item JBLLIVEBEAM4BLK (black)',
      },
    },
    keySpecs: {
      battery: 'Up to 48 h with ANC off (12 h earbuds + 36 h case)',
    },
    sources: {
      availability: JBL_VN,
      design: JBL_VN,
      hardware: JBL_VN,
      battery: JBL_VN,
      connectivity: JBL_VN,
      'connectivity.bluetooth': JBL_VN,
      multimedia: JBL_VN,
      regulatory: JBL_VN,
    },
    aliases: [
      'Tai nghe JBL Live Beam 4',
      'Tai nghe Bluetooth True Wireless JBL Live Beam 4',
      'JBL Live Beam 4 chống ồn',
    ],
  });
}

interface RedmiInput {
  readonly model: string;
  readonly itemSlug: string;
  readonly url: string;
  readonly code: string;
  readonly description: string;
  readonly colors: string[];
  readonly design: NonNullable<Specs['design']>;
  readonly battery: NonNullable<Specs['battery']>;
  readonly multimedia: NonNullable<Specs['multimedia']>;
  readonly keySpecs: KeySpecs;
  readonly aliases: readonly string[];
}

function redmiBuds(input: RedmiInput): FlagshipDeviceSeed {
  return earbud({
    brand: 'Xiaomi',
    model: input.model,
    itemSlug: input.itemSlug,
    description: input.description,
    colors: input.colors,
    specifications: {
      category_slug: 'earbuds',
      availability: { status: `Listed on mi.com/vn (model ${input.code})` },
      design: { ...input.design, colors: input.colors },
      // The Xiaomi Vietnam page states no audio chip, so the group stays {}.
      hardware: {},
      battery: input.battery,
      connectivity: {
        bluetooth: '5.4',
        usb: 'USB Type-C charging',
        other: 'Connection range 10 m in open space without obstacles',
      },
      multimedia: input.multimedia,
      regulatory: { certifications: `Model ${input.code}` },
    },
    keySpecs: input.keySpecs,
    sources: {
      availability: input.url,
      design: input.url,
      hardware: input.url,
      battery: input.url,
      connectivity: input.url,
      'connectivity.bluetooth': input.url,
      multimedia: input.url,
      regulatory: input.url,
      'regulatory.certifications': input.url,
    },
    aliases: input.aliases,
  });
}

function redmiBuds8Lite(): FlagshipDeviceSeed {
  return redmiBuds({
    model: 'Redmi Buds 8 Lite',
    itemSlug: 'redmi-buds-8-lite',
    url: MI_LITE,
    code: 'M2539E1',
    description:
      'Tai nghe Xiaomi Redmi Buds 8 Lite (M2539E1): Bluetooth 5.4, pin tai nghe 45 mAh dùng 8 giờ và hộp sạc 475 mAh tổng 36 giờ, sạc USB Type-C, tai nghe 4.5 g, đáp tần 20 Hz-20 kHz, trở kháng 32 ohm.',
    colors: ['Xanh dương', 'Đen', 'Trắng'],
    design: {
      dimensions: 'Earbud 31.02 x 21.45 x 23.48 mm; charging case 56.43 x 55.99 x 26.24 mm',
      weight_g: 4.5,
      build:
        'Weight: earbud 4.5 g (±0.2 g); case 35.2 g (±2 g); 45.3 g (±2 g) in total. Two sizes of ear tips (S, L) in the box',
    },
    battery: {
      type: 'Earbud 45 mAh, charging case 475 mAh; 8 h of playback per charge, 36 h with the case (Bluetooth AAC, 50% volume)',
      charging: 'USB Type-C; earbud input 5V 150mA, case input 5V 800mA, case output 5V 300mA',
    },
    multimedia: { loudspeaker: 'Frequency response 20 Hz-20 kHz; speaker impedance 32 ohm' },
    keySpecs: { battery: '8 h earbuds, 36 h with case' },
    aliases: [
      'Tai nghe Redmi Buds 8 Lite',
      'Tai nghe TWS Xiaomi Redmi Buds 8 Lite',
      'Xiaomi REDMI Buds 8 Lite',
    ],
  });
}

function redmiBuds8Active(): FlagshipDeviceSeed {
  return redmiBuds({
    model: 'Redmi Buds 8 Active',
    itemSlug: 'redmi-buds-8-active',
    url: MI_ACTIVE,
    code: 'M2537E1',
    description:
      'Tai nghe Xiaomi Redmi Buds 8 Active (M2537E1): Bluetooth 5.4, pin tai nghe 37 mAh dùng 7 giờ và hộp sạc 475 mAh tổng 37 giờ, sạc USB Type-C, tai nghe 3.8 g, đáp tần 20 Hz-20 kHz, trở kháng 32 ohm.',
    colors: ['Xanh dương', 'Đen', 'Trắng'],
    design: {
      dimensions: 'Earbud 32.04 x 17.87 x 18.49 mm; charging case 50 x 50 x 24.2 mm',
      weight_g: 3.8,
      build: 'Weight: earbud 3.8 g (±0.2 g); case 28 g (±2 g); 35.6 g (±2 g) in total',
    },
    battery: {
      type: 'Earbud 37 mAh, charging case 475 mAh; 7 h of playback per charge, 37 h with the case (Bluetooth AAC, 50% volume)',
      charging: 'USB Type-C; earbud input 5V 70mA, case input 5V 500mA, case output 5V 150mA',
    },
    multimedia: { loudspeaker: 'Frequency response 20 Hz-20 kHz; speaker impedance 32 ohm' },
    keySpecs: { battery: '7 h earbuds, 37 h with case' },
    aliases: [
      'Tai nghe Redmi Buds 8 Active',
      'Tai nghe TWS Xiaomi Redmi Buds 8 Active',
      'Xiaomi REDMI Buds 8 Active',
    ],
  });
}

function redmiBuds8Pro(): FlagshipDeviceSeed {
  return redmiBuds({
    model: 'Redmi Buds 8 Pro',
    itemSlug: 'redmi-buds-8-pro',
    url: MI_PRO,
    code: 'M2535E1',
    description:
      'Tai nghe Xiaomi Redmi Buds 8 Pro (M2535E1): Bluetooth 5.4, pin tai nghe 54 mAh và hộp sạc 480 mAh, sạc USB Type-C kèm cáp trong hộp, tai nghe 5.3 g, ba cỡ núm tai S, M, L.',
    colors: ['Xanh Băng', 'Đen Huyền Thạch', 'Trắng Mây'],
    design: {
      dimensions: 'Earbud 30.6 x 21.3 x 24.5 mm; charging case 61.01 x 48.28 x 25.17 mm',
      weight_g: 5.3,
      build:
        'Weight: earbud 5.3 g (±0.1 g); case 36.3 g (±1 g); 46.9 g (±1 g) in total. USB Type-C cable and three sizes of ear tips (S, M, L) in the box',
    },
    battery: {
      type: 'Earbud 54 mAh, charging case 480 mAh (the page states no playback time)',
      charging:
        'USB Type-C; earbud input 5V 250mA max, case input 5V 700mA max, case output 5V 500mA max',
    },
    // The page states no driver, frequency response or audio feature, so the group stays {}.
    multimedia: {},
    keySpecs: {},
    aliases: [
      'Tai nghe Redmi Buds 8 Pro',
      'Tai nghe TWS Xiaomi Redmi Buds 8 Pro',
      'Xiaomi REDMI Buds 8 Pro',
    ],
  });
}

function oppoEncoBuds2(): FlagshipDeviceSeed {
  return earbud({
    brand: 'Oppo',
    model: 'Enco Buds 2',
    itemSlug: 'enco-buds-2',
    description:
      'Tai nghe OPPO Enco Buds2 (ETE41, hộp sạc ETE42): driver động 10 mm mạ titan, Bluetooth 5.2, codec AAC và SBC, pin tai nghe 40 mAh và hộp sạc 460 mAh nghe nhạc đến 28 giờ, khử ồn cuộc gọi bằng AI, kháng nước IPX4.',
    colors: ['Trắng'],
    specifications: {
      category_slug: 'earbuds',
      availability: {
        status: 'Listed on oppo.com/vn; the black colour is marked as released later',
      },
      design: {
        dimensions: 'Earbud 35.2 x 20.3 x 23.3 mm; charging case 57 x 57 x 25.6 mm',
        weight_g: 4,
        build:
          'Weight: earbud 4.0 g; case 30.0 g; 38.0 g in total. The charging cable is not in the box',
        resistance: 'Earbuds IPX4',
        keys: 'Double tap to control the camera',
        colors: ['Trắng'],
      },
      // The page states no audio chip, so the group the audit requires stays {}.
      hardware: {},
      battery: {
        type: 'Li-ion; earbud 40 mAh, charging case 460 mAh; music 7 h per charge and 28 h with the case; calls 4 h and 16 h (50% volume)',
        charging: 'USB Type-C; about 90 min for the earbuds and 200 min for earbuds with the case',
      },
      connectivity: {
        bluetooth: '5.2',
        usb: 'USB Type-C charging',
        other: 'Bluetooth range 10 m; Enco Live stereo effect; AI deep noise reduction for calls',
      },
      multimedia: {
        loudspeaker:
          '10 mm dynamic driver (titanium-plated diaphragm); sensitivity 101 dB at 1 kHz; frequency response 20 Hz-20 kHz',
        audio_features:
          'Codecs AAC and SBC; Enco Live stereo effect; AI deep noise reduction for calls',
      },
      regulatory: { certifications: 'Models ETE41 (earbuds) and ETE42 (charging case)' },
    },
    keySpecs: { battery: '7 h earbuds, 28 h with case' },
    sources: {
      availability: OPPO_ENCO2,
      design: OPPO_ENCO2,
      hardware: OPPO_ENCO2,
      battery: OPPO_ENCO2,
      connectivity: OPPO_ENCO2,
      'connectivity.bluetooth': OPPO_ENCO2,
      multimedia: OPPO_ENCO2,
      regulatory: OPPO_ENCO2,
      'regulatory.certifications': OPPO_ENCO2,
    },
    aliases: [
      'Tai nghe không dây OPPO Enco Buds 2 - chính hãng',
      'Tai nghe OPPO Enco Buds 2',
      'OPPO Enco Buds 2',
    ],
  });
}

export const SOURCED_SEEDS_WAVE2_WATCH_OTHER: FlagshipDeviceSeed[] = [
  huaweiGt7(),
  huaweiGt7Pro(),
  huaweiWatch5(),
  ...samsungGalaxyWatchSeeds(),
  huaweiWatch6(),
  huaweiWatch6Pro(),
  huaweiFit5(),
  huaweiFit5Pro(),
  jblLiveBeam4(),
  redmiBuds8Lite(),
  redmiBuds8Active(),
  redmiBuds8Pro(),
  oppoEncoBuds2(),
];
