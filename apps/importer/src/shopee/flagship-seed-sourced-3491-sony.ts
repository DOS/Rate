import type { FlagshipDeviceSeed } from './flagship-seed-data.js';

/**
 * Sourced seeds for two Sony earbuds (DOS/Rate#3491): WF-1000XM5 and WF-1000XM6. Spec-only,
 * like every seed: no listing, price, merchant or review. Every spec group is cited in
 * `sources` (a whole group, or a field path where the page is narrower, -> URL). Researched
 * on 2026-12-09 and 2026-12-10.
 *
 * The specs come from Sony's own Help Guide (helpguide.sony.net, the manual Sony publishes for
 * each model). The sony.com.vn specification pages and the other Sony storefronts answer an
 * automated read with HTTP 403, so none of them is cited for a spec; the Sony Vietnam product
 * pages were read in a browser (2026-12-10) for the colour picker and the product image only.
 * Nothing from a retailer or review site is used.
 *
 * What the Help Guide does not state is left out, never filled from memory or a template
 * (DOS/Rate#1858): no audio chip (neither guide names one), no IP rating (the guides only say
 * not to put the headset in water), no driver size, no launch date, no battery capacity in mAh, no battery life with the charging case, no
 * Bluetooth profile list (Bluetooth is the version only, DOS/Rate#1955), no microphone count,
 * no price. The WF-1000XM6 guide gives its communication system as "Bluetooth" with no
 * version, so that seed carries no `connectivity.bluetooth`.
 *
 * Image: the one `images` entry is the og:image of the Sony Vietnam product page (Sony's own
 * scene7 CDN, HTTP 200, image/png).
 *
 * Disagreement between pages: none found between the two guides' shared facts. The WF-1000XM6
 * guide states the same music playback times as the WF-1000XM5 guide but a shorter call time
 * (5 h / 5.5 h against 6 h / 7 h); each seed states its own guide.
 */

const XM5_GUIDE = 'https://helpguide.sony.net/mdr/2963/v1/en';
const XM5_INDEX = `${XM5_GUIDE}/index.html`;
const XM5_SPEC = `${XM5_GUIDE}/contents/TP1000783926.html`;
const XM5_TIME = `${XM5_GUIDE}/contents/TP1000781965.html`;
const XM5_CHARGING = `${XM5_GUIDE}/contents/TP1000781964.html`;
// Official product image from the og:image of the Sony Vietnam product page
// https://www.sony.com.vn/headphones/products/wf-1000xm5 (read in the browser pane 2026-12-10).
const XM5_PAGE = 'https://www.sony.com.vn/headphones/products/wf-1000xm5';
const XM6_PAGE = 'https://www.sony.com.vn/headphones/products/wf-1000xm6';
const XM5_IMAGE =
  'https://sony.scene7.com/is/image/sonyglobalsolutions/Primary_image_black?$S7Product$&fmt=png-alpha';

const XM6_GUIDE = 'https://helpguide.sony.net/mdr/2985/v1/en';
const XM6_INDEX = `${XM6_GUIDE}/index.html`;
const XM6_SPEC = `${XM6_GUIDE}/contents/F066_Specifications.html`;
const XM6_TIME = `${XM6_GUIDE}/contents/F017_Available_operating_time.html`;
const XM6_CHARGING = `${XM6_GUIDE}/contents/F016_Charging.html`;
const XM6_CODECS = `${XM6_GUIDE}/contents/F055_Supported_codecs.html`;
// og:image of https://www.sony.com.vn/headphones/products/wf-1000xm6 (browser pane, 2026-12-10).
const XM6_IMAGE =
  'https://sony.scene7.com/is/image/sonyglobalsolutions/WF-1000XM6_black-1?$S7Product$&fmt=png-alpha';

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
  'availability.announced',
  'availability.prices_msrp',
  ...CAMERA_FIELDS,
  ...CELLULAR_FIELDS,
  'cellular.technology',
  'cellular.bands_4g',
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

interface EarbudInput {
  readonly model: string;
  readonly itemSlug: string;
  readonly name: string;
  readonly description: string;
  readonly image: string;
  readonly colors: readonly string[];
  readonly colorsSource: string;
  readonly specifications: FlagshipDeviceSeed['specifications'];
  readonly keySpecs: FlagshipDeviceSeed['key_specs'];
  readonly sources: Readonly<Record<string, string>>;
  readonly aliases: readonly string[];
}

function sonyEarbudSeed(input: EarbudInput): FlagshipDeviceSeed {
  return {
    categorySlug: 'earbuds',
    brand: 'Sony',
    model: input.model,
    variant_name: 'Tiêu chuẩn',
    model_key: `sony:${input.itemSlug}:unknown`,
    name: input.name,
    slug: `sony-${input.itemSlug}`,
    description: input.description,
    ram_gb: null,
    storage_gb: null,
    screen_size_inch: null,
    battery_mah: null,
    has_5g: false,
    // The colours the Sony Vietnam product page offers (colour picker, read 2026-12-10).
    colors: [...input.colors],
    images: [input.image],
    specifications: input.specifications,
    key_specs: input.keySpecs,
    sources: {
      ...input.sources,
      availability: input.colorsSource,
      'design.colors': input.colorsSource,
    },
    aliases: input.aliases,
    retract_spec_fields: EARBUD_RETRACTIONS,
  };
}

function wf1000xm5(): FlagshipDeviceSeed {
  return sonyEarbudSeed({
    model: 'WF-1000XM5',
    itemSlug: 'wf-1000xm5',
    name: 'Sony WF-1000XM5',
    description:
      'Tai nghe Bluetooth nhét tai chống ồn Sony WF-1000XM5: Bluetooth 5.3 (Power Class 1, tầm xa khoảng 10 m), codec SBC, AAC, LDAC và LC3, nghe nhạc tối đa 8 giờ khi bật chống ồn (AAC hoặc SBC) và 12 giờ khi tắt, đàm thoại tối đa 6 giờ; mỗi bên nặng khoảng 5,9 g, hộp sạc USB Type-C nặng khoảng 39 g và hỗ trợ sạc không dây chuẩn Qi.',
    image: XM5_IMAGE,
    colors: ['Hồng khói', 'Đen', 'Bạc bạch kim'],
    colorsSource: XM5_PAGE,
    specifications: {
      category_slug: 'earbuds',
      availability: {
        status:
          'Có trang sản phẩm trên sony.com.vn (mã WF1000XM5/PCE; còn gọi là WF1000XM5/BCE, WF1000XM5/SCE)',
      },
      design: {
        colors: ['Hồng khói', 'Đen', 'Bạc bạch kim'],
        weight_g: 5.9,
        build: 'Earbud 5.9 g each (including M-size earbud tips); charging case 39 g',
      },
      hardware: {},
      regulatory: {},
      battery: {
        type: 'Music playback: LDAC max 5 h with noise canceling or Ambient Sound Mode on, 8 h off; AAC and SBC max 8 h on, 12 h off; LC3 max 7 h on, 11 h off. Communication: max 6 h with noise canceling or Ambient Sound Mode on, 7 h off. About 1 h of music playback after 3 minutes of charging. Settings such as Equalizer, DSEE Extreme, Speak-to-Chat and Service Link shorten these times',
        charging:
          'USB Type-C: about 1.5 h for the earbuds, about 2 h for the charging case; the case also charges on a Qi wireless charger',
      },
      connectivity: {
        bluetooth: '5.3',
        usb: 'USB Type-C charging case',
        other: 'Bluetooth Power Class 1, line-of-sight range about 10 m, 2.4 GHz band',
      },
      multimedia: {
        audio_features:
          'Codecs SBC, AAC, LDAC, LC3; frequency response 20 Hz - 20 000 Hz (44.1 kHz sampling), 20 Hz - 40 000 Hz (LDAC 96 kHz, 990 kbps); noise canceling function, Ambient Sound Mode, Quick Attention Mode, Speak-to-Chat, DSEE Extreme, 360 Reality Audio, multipoint connection to 2 devices, LE Audio pairing',
      },
    },
    keySpecs: {
      battery: 'Up to 8 h (AAC, noise canceling on), 12 h with it off',
    },
    sources: {
      regulatory: XM5_SPEC,
      design: XM5_SPEC,
      'design.weight_g': XM5_SPEC,
      'design.build': XM5_SPEC,
      hardware: XM5_SPEC,
      battery: XM5_TIME,
      'battery.charging': XM5_CHARGING,
      connectivity: XM5_SPEC,
      'connectivity.bluetooth': XM5_SPEC,
      'connectivity.usb': XM5_CHARGING,
      'connectivity.other': XM5_SPEC,
      multimedia: XM5_SPEC,
      'multimedia.audio_features': XM5_INDEX,
    },
    aliases: [
      'Tai nghe Bluetooth nhét tai Sony WF-1000XM5',
      'Tai nghe true wireless chống ồn Sony WF-1000XM5',
      'Tai nghe Sony WF-1000XM5 chính hãng',
    ],
  });
}

function wf1000xm6(): FlagshipDeviceSeed {
  return sonyEarbudSeed({
    model: 'WF-1000XM6',
    itemSlug: 'wf-1000xm6',
    name: 'Sony WF-1000XM6',
    description:
      'Tai nghe Bluetooth nhét tai chống ồn Sony WF-1000XM6: codec SBC, AAC, LDAC (Classic Audio) và LC3 (LE Audio), nghe nhạc tối đa 8 giờ khi bật chống ồn (AAC hoặc SBC) và 12 giờ khi tắt, đàm thoại tối đa 5 giờ khi bật chống ồn; mỗi bên nặng khoảng 6,5 g, hộp sạc USB Type-C nặng khoảng 47 g và hỗ trợ sạc không dây chuẩn Qi.',
    image: XM6_IMAGE,
    colors: ['Đen', 'Bạc bạch kim'],
    colorsSource: XM6_PAGE,
    specifications: {
      category_slug: 'earbuds',
      availability: {
        status: 'Có trang sản phẩm trên sony.com.vn',
      },
      design: {
        colors: ['Đen', 'Bạc bạch kim'],
        weight_g: 6.5,
        build: 'Earbud 6.5 g each (including M-size earbud tips); charging case 47 g',
      },
      hardware: {},
      regulatory: {},
      battery: {
        type: 'Music playback: LDAC max 5 h with noise canceling or Ambient Sound Mode active, 8 h inactive; AAC and SBC max 8 h active, 12 h inactive; LC3 max 7 h active, 11 h inactive. Communication: max 5 h with noise canceling or Ambient Sound Mode active, 5.5 h inactive. About 1 h of music playback after 5 minutes of charging. Settings such as Equalizer, DSEE Extreme, Speak-to-Chat, Service Link and Auto Ambient Sound shorten these times',
        charging:
          'USB Type-C: about 1.5 h for the earbuds, about 2 h for the charging case; the case also charges on a Qi wireless charger',
      },
      connectivity: {
        usb: 'USB Type-C charging case',
      },
      multimedia: {
        audio_features:
          'Codecs SBC, AAC, LDAC (Classic Audio A2DP) and LC3 (LE Audio); noise canceling function, Ambient Sound Mode, Quick Attention Mode, Speak-to-Chat, DSEE Extreme, 360 Reality Audio, multipoint connection to 2 devices, LE Audio',
      },
    },
    keySpecs: {
      battery: 'Up to 8 h (AAC, noise canceling active), 12 h with it inactive',
    },
    sources: {
      regulatory: XM6_SPEC,
      design: XM6_SPEC,
      'design.weight_g': XM6_SPEC,
      'design.build': XM6_SPEC,
      hardware: XM6_SPEC,
      battery: XM6_TIME,
      'battery.charging': XM6_CHARGING,
      connectivity: XM6_CHARGING,
      'connectivity.usb': XM6_CHARGING,
      multimedia: XM6_CODECS,
      'multimedia.audio_features': XM6_INDEX,
    },
    aliases: [
      'Tai nghe Bluetooth nhét tai Sony WF-1000XM6',
      'Tai nghe true wireless chống ồn Sony WF-1000XM6',
      'Tai nghe Sony WF-1000XM6 chính hãng',
    ],
  });
}

export const SOURCED_SEEDS_3491_SONY: FlagshipDeviceSeed[] = [wf1000xm5(), wf1000xm6()];
