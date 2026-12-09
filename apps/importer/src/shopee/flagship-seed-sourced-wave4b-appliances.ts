import type { FlagshipDeviceSeed } from './flagship-seed-data.js';
import {
  AVAILABLE,
  seed,
  type ApplianceCategory,
} from './flagship-seed-sourced-wave3-appliances.js';

/**
 * Wave 4b sourced seeds, home appliances (DOS/Rate#2435): the refrigerator, washing machine, air
 * conditioner and air purifier keys at the top of Docs/Reports/catalog-completeness-gaps-2026-12-03.md.
 * Spec-only, like every seed: no listing, price, merchant or review, and no `images`. 59 seeds:
 * 15 refrigerators, 14 washing machines, 11 air conditioners, 19 air purifiers (the last four, LG
 * AS55GGSY0.ABAE-be, Samsung AX34R3020WW/SV, Xiaomi BHR5274GL and Cuckoo CAC-AF1110FW, were added
 * by DOS/Rate#3461).
 *
 * Every spec group is cited in `sources` (a whole group -> URL), the manufacturer's own Vietnam
 * product page, read on 2026-12-03:
 *
 * - Samsung Vietnam (samsung.com/vn) and LG Vietnam (lg.com/vn): the "Thong so ky thuat" and
 *   "Tat ca thong so" tables.
 * - Sharp Vietnam (vn.sharp): the page's "Thong so ky thuat" table. The FX-S120V-H page covers the
 *   H and W colours, so a colour code is not a separate key.
 * - Toshiba Lifestyle Vietnam, Casper (casper-electric.com), Electrolux Vietnam (electrolux.vn),
 *   Panasonic Vietnam (panasonic.com/vn, the full table behind "Xem tat ca cac thong so ky thuat"),
 *   Aqua Vietnam (aquavietnam.com.vn, the site of Cong ty TNHH Dien May Aqua Viet Nam;
 *   aquavietnam.vn does not resolve), Sunhouse, Elmich, Lenson and Doux: each product page's table.
 *
 * What a page does not state is left out, never filled from a template (DOS/Rate#1858): no
 * inverter flag unless the page says it, no price, no certification list, no `images`. Where a page
 * states the same fact twice with different values (the Toshiba RAS-H13Z1KCVG-V energy stars and
 * power), neither is carried. Sharp states airflow, not CADR, so it is `airflow_m3h`. Values that
 * do not fit a spec field (a refrigerator's weight) sit in `custom_fields`, with the vocabulary of
 * the earlier appliance waves (`capacity_liters`, `capacity_kg`, `drum_type`, `inverter`, `btu`,
 * `cadr_m3h`, `coverage_m2`). Axis order is stated only when the page labels it.
 *
 * Keys are the keys the live masters carry (sizeless: `unknown`), so the backfill updates the
 * existing master. Two keys name the same page as another key: `lg:as60ghwg0abae` (the .ABAE suffix
 * is in the page's internal SKU) and `samsung:ar40h09d0atnsv` (the page writes F-AR40H09D0AT and
 * never the NSV market suffix).
 *
 * `xiaomi:bhr5274gl` is the EU code of the Smart Air Purifier 4 Lite; the Vietnam page it cites
 * lists the model as AC-M17-SC and states no colour, so no colour is carried (DOS/Rate#3461).
 * `samsung:ax34r3020ww-sv` was first listed below as not on samsung.com/vn; the page exists under
 * samsung.com/vn/business/air-care and is seeded by DOS/Rate#3461. `cuckoo:cac-af1110fw-whckv` is seeded
 * from the manufacturer manual (hosted at the retailer CDN cdn.tgdd.vn, because Cuckoo Vietnam has
 * no spec page for it): CADR 266.4 m³/h, 30 W, 3.15 kg, no colour or room area stated.
 *
 * Not seeded (16 of the 71 top-gap keys without a sourced seed):
 * - No readable official page for the exact code: `panasonic:na-v90fc1wvt` (not on panasonic.com/vn), `electrolux:esv09c6cf` (electrolux.vn lists
 *   ESV09CRR-C2/C3/C6/C7 only), `funiki:ss8430sdg`, `funiki:hic09tmm-6`, `coex:rs-4007mib`,
 *   `coex:ca-09in35`, `coex:fw-11cw1413sg`, `livotec:dhv09j`.
 * - The page states no specification text: `casper:wt-e9ngr21` (no table), `koolman:kp-128bm`
 *   (code, type and origin only), `nagakawa:nis-c09r2t62` (the table is an image).
 * - Not a model code: `daikin:15hp-12300btu` (no Daikin Vietnam page states 12,300 BTU), and
 *   `sharp:fp-j30e-a-b-p` (the A, B and P colours are separate pages: A and B are seeded as their
 *   own keys).
 * - `philips:ac0650-10` and `philips:ac3420-10`: the current normalizer folds these titles to
 *   `philips:ac0650` and `philips:ac3420`, which Wave 3 already seeds from the same pages; a master
 *   keyed `-10` is a legacy key that needs a re-key, not a second seed.
 */

/**
 * Cuckoo Vietnam publishes no spec page for CAC-AF1110FW. The source is the manufacturer's own
 * user manual (the "Product Specifications" table, read 2026-12-09), hosted on a retailer CDN.
 */
const MANUAL_CUCKOO_CAC_AF1110FW = 'https://cdn.tgdd.vn/Products/PDF/3/307344/HDSD/1.pdf';

type Specs = FlagshipDeviceSeed['specifications'];
type CustomFields = NonNullable<Specs['custom_fields']>;

interface ApplianceRow {
  readonly categorySlug: ApplianceCategory;
  readonly brand: string;
  /** The model code as the manufacturer writes it. */
  readonly model: string;
  /** Item key without the brand, as the live master carries it. */
  readonly itemSlug: string;
  /** The manufacturer's own Vietnam product page every spec group cites. */
  readonly url: string;
  readonly colors: readonly string[];
  readonly description: string;
  readonly dimensions?: string;
  readonly weightG?: number;
  readonly build?: string;
  readonly custom: CustomFields;
  readonly aliases: readonly string[];
}

const ROWS: readonly ApplianceRow[] = [
  {
    categorySlug: 'refrigerators',
    brand: 'Samsung',
    model: 'RB27N4020S9/SV',
    itemSlug: 'rb27n4020s9-sv',
    url: 'https://www.samsung.com/vn/refrigerators/bottom-mount-freezer/rb4000n-optimal-fresh-zone-285l-silver-rb27n4020s9-sv/',
    colors: ['Bạc'],
    description:
      'Tủ lạnh Samsung RB27N4020S9/SV, dung tích sử dụng 285 lít (ngăn đông 97 lít, ngăn mát 188 lít), môi chất lạnh R600a, nhãn năng lượng 5 sao, màu Bạc.',
    dimensions: '595 x 1580 x 663 mm (width x height x depth)',
    build: 'Features: Power Cool, Optimal Fresh+ soft freezer, deodorizing filter, egg tray',
    custom: {
      capacity_liters: 285,
      freezer_liters: 97,
      fresh_food_liters: 188,
      refrigerant: 'R600a',
      energy_label: '5 sao',
      weight_kg: 53.5,
      climate_class: 'SN,N,ST,T',
    },
    aliases: ['Tủ lạnh Samsung 285 lít RB27N4020S9/SV', 'Tủ lạnh Samsung RB27N4020S9/SV'],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Samsung',
    model: 'RT20HAR8DBU/SV',
    itemSlug: 'rt20har8dbu-sv',
    url: 'https://www.samsung.com/vn/refrigerators/top-mount-freezer/top-mount-freezer-rt20har8dbu-rt20har8dbu-sv/',
    colors: ['Đen Starry'],
    description:
      'Tủ lạnh Samsung RT20HAR8DBU/SV, dung tích sử dụng 216 lít, môi chất lạnh R600a, màu Đen Starry.',
    dimensions: '555 x 1445 x 637 mm (width x height x depth)',
    build: 'Features: egg tray',
    custom: {
      capacity_liters: 216,
      refrigerant: 'R600a',
      weight_kg: 43,
    },
    aliases: ['Tủ lạnh Samsung 216 lít RT20HAR8DBU/SV', 'Tủ lạnh Samsung RT20HAR8DBU/SV'],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Samsung',
    model: 'RS57DG400EM9SV',
    itemSlug: 'rs57dg400em9sv',
    url: 'https://www.samsung.com/vn/refrigerators/side-by-side/rs4000dc-sbside-with-large-capacity-rs4000dc-side-by-side-with-large-capacity-583l-silver-rs57dg400em9sv/',
    colors: ['Bạc'],
    description:
      'Tủ lạnh Samsung RS57DG400EM9SV, dung tích sử dụng 583 lít (ngăn đông 208 lít, ngăn mát 375 lít), máy nén inverter, môi chất lạnh R600a, nhãn năng lượng 4 sao, màu Bạc.',
    dimensions: '912 x 1780 x 654 mm (width x height x depth)',
    build: 'Features: No Frost, Power Cool, Power Freeze, egg tray, Wi-Fi, SmartThings',
    custom: {
      capacity_liters: 583,
      freezer_liters: 208,
      fresh_food_liters: 375,
      refrigerant: 'R600a',
      energy_label: '4 sao',
      weight_kg: 91,
      inverter: true,
      wifi: true,
    },
    aliases: [
      'Tủ lạnh Samsung 583 lít RS57DG400EM9SV',
      'Tủ lạnh Samsung RS57DG400EM9SV',
      'Tủ lạnh Samsung Inverter 583 lít RS57DG400EM9SV',
    ],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Samsung',
    model: 'RS70F65Q3TSV',
    itemSlug: 'rs70f65q3tsv',
    url: 'https://www.samsung.com/vn/refrigerators/side-by-side/refrigerator-sbs-rs90f-basic-655l-silver-rs70f65q3tsv/',
    colors: ['MATT DOI METAL'],
    description:
      'Tủ lạnh Samsung RS70F65Q3TSV, dung tích sử dụng 655 lít (ngăn đông 237 lít, ngăn mát 418 lít), máy nén inverter, môi chất lạnh R600a, nhãn năng lượng 3 sao, màu MATT DOI METAL.',
    dimensions: '912 x 1780 x 716 mm (width x height x depth)',
    build: 'Features: Power Cool, Power Freeze, egg tray, Wi-Fi, SmartThings',
    custom: {
      capacity_liters: 655,
      freezer_liters: 237,
      fresh_food_liters: 418,
      refrigerant: 'R600a',
      energy_label: '3 sao',
      weight_kg: 98,
      inverter: true,
      wifi: true,
    },
    aliases: [
      'Tủ lạnh Samsung 655 lít RS70F65Q3TSV',
      'Tủ lạnh Samsung RS70F65Q3TSV',
      'Tủ lạnh Samsung Inverter 655 lít RS70F65Q3TSV',
    ],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Samsung',
    model: 'RT42CG6584B1SV',
    itemSlug: 'rt42cg6584b1sv',
    url: 'https://www.samsung.com/vn/refrigerators/top-mount-freezer/rt6300c-top-mount-freezer-optimal-fresh-and-space-max-406l-black-rt42cg6584b1sv/',
    colors: ['Đen'],
    description:
      'Tủ lạnh Samsung RT42CG6584B1SV, dung tích sử dụng 406 lít (ngăn đông 93 lít, ngăn mát 313 lít), máy nén inverter, môi chất lạnh R600a, nhãn năng lượng 5 sao, màu đen.',
    dimensions: '700 x 1785 x 672 mm (width x height x depth)',
    build:
      'Features: No Frost, Multi Flow, Optimal Fresh+ soft freezer, Active Fresh Filter, egg tray, external water dispenser',
    custom: {
      capacity_liters: 406,
      freezer_liters: 93,
      fresh_food_liters: 313,
      refrigerant: 'R600a',
      energy_label: '5 sao',
      weight_kg: 62.5,
      inverter: true,
    },
    aliases: [
      'Tủ lạnh Samsung 406 lít RT42CG6584B1SV',
      'Tủ lạnh Samsung RT42CG6584B1SV',
      'Tủ lạnh Samsung Inverter 406 lít RT42CG6584B1SV',
    ],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Sharp',
    model: 'SJ-X215V-SL',
    itemSlug: 'sj-x215v-sl',
    url: 'https://vn.sharp/tu-lanh/sj-x215v-sl',
    colors: ['xám (SL)'],
    description:
      'Tủ lạnh Sharp SJ-X215V-SL, dung tích sử dụng 197 lít (ngăn đông 52 lít, ngăn mát 145 lít), dung tích tổng 215 lít, máy nén inverter, môi chất lạnh R600a, màu xám (SL).',
    dimensions: '545 x 1425 x 560 mm (width x height x depth)',
    build: 'Features: deodorizing, egg tray, multi-flow cooling, fresh compartment',
    custom: {
      capacity_liters: 197,
      total_capacity_liters: 215,
      freezer_liters: 52,
      fresh_food_liters: 145,
      inverter: true,
      refrigerant: 'R600a',
      weight_kg: 41,
      door_count: 2,
    },
    aliases: [
      'Tủ lạnh Sharp 197 lít SJ-X215V-SL',
      'Tủ lạnh Sharp SJ-X215V-SL',
      'Tủ lạnh Sharp Inverter 197 lít SJ-X215V-SL',
    ],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Toshiba',
    model: 'GR-RT236WE-PMV',
    itemSlug: 'gr-rt236we-pmv',
    url: 'https://www.toshiba-lifestyle.com/vn/refrigerator/top-freezer/toshiba-refrigerator-182l-gr-rt236we-pmv-68',
    colors: ['Matte Black'],
    description: 'Tủ lạnh Toshiba GR-RT236WE-PMV(68), dung tích sử dụng 182 lít, màu Matte Black.',
    dimensions: '545 x 615 x 1270 mm (width x depth x height)',
    custom: {
      power_supply: '220~240V, 50Hz',
      capacity_liters: 182,
      fridge_style: 'top_freezer',
    },
    aliases: ['Tủ lạnh Toshiba 182 lít GR-RT236WE-PMV(68)', 'Tủ lạnh Toshiba GR-RT236WE-PMV(68)'],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Panasonic',
    model: 'NR-XZ520CWKV',
    itemSlug: 'nr-xz520cwkv',
    url: 'https://www.panasonic.com/vn/consumer/home-appliances/fridge/slot-in-style-edition/nr-xz520cwkv.html',
    colors: ['đen mờ'],
    description:
      'Tủ lạnh Panasonic NR-XZ520CWKV, dung tích sử dụng 445 lít (ngăn đông 158 lít, ngăn mát 287 lít), máy nén inverter, môi chất lạnh R600a, nhãn năng lượng 4 sao, màu đen mờ.',
    dimensions: '810 x 650 x 1730 mm (width x depth x height)',
    custom: {
      capacity_liters: 445,
      freezer_liters: 158,
      fresh_food_liters: 287,
      inverter: true,
      refrigerant: 'R600a',
      energy_label: '4 sao',
      energy_kwh_per_year: 451,
      weight_kg: 74,
      door_count: 4,
      power_supply: '220 V, 50 Hz',
    },
    aliases: [
      'Tủ lạnh Panasonic 445 lít NR-XZ520CWKV',
      'Tủ lạnh Panasonic NR-XZ520CWKV',
      'Tủ lạnh Panasonic Inverter 445 lít NR-XZ520CWKV',
    ],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Aqua',
    model: 'AQR-M570XA',
    itemSlug: 'aqr-m570xa',
    url: 'https://aquavietnam.com.vn/san-pham/aqr-m570xafs/',
    colors: ['đen'],
    description:
      'Tủ lạnh Aqua AQR-M570XA(FS), dung tích sử dụng 506 lít (ngăn đông 181 lít, ngăn mát 325 lít), môi chất lạnh R600a, màu đen.',
    dimensions: '834 x 594 x 1850 mm (width x depth x height)',
    custom: {
      capacity_liters: 506,
      freezer_liters: 181,
      fresh_food_liters: 325,
      refrigerant: 'R600a',
      weight_kg: 80,
      origin: 'Trung Quốc',
    },
    aliases: ['Tủ lạnh Aqua 506 lít AQR-M570XA(FS)', 'Tủ lạnh Aqua AQR-M570XA(FS)'],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Aqua',
    model: 'AQR-T160FA',
    itemSlug: 'aqr-t160fa',
    url: 'https://aquavietnam.com.vn/san-pham/aqr-t160fabs/',
    colors: ['đen'],
    description:
      'Tủ lạnh Aqua AQR-T160FA, dung tích sử dụng 130 lít (ngăn đông 36 lít, ngăn mát 94 lít), dung tích tổng 143 lít, màu đen.',
    dimensions: '470 x 543 x 1175 mm (width x depth x height)',
    custom: {
      capacity_liters: 130,
      total_capacity_liters: 143,
      freezer_liters: 36,
      fresh_food_liters: 94,
      weight_kg: 29,
      origin: 'Việt Nam',
    },
    aliases: [
      'Tủ lạnh Aqua 130 lít AQR-T160FA(BS)',
      'Tủ lạnh Aqua AQR-T160FA(BS)',
      'Tủ lạnh Aqua 143 lít AQR-T160FA(GG)',
      'Tủ lạnh Aqua AQR-T160FA(GG)',
      'Tủ lạnh Aqua 130 lít AQR-T160FA(PS)',
      'Tủ lạnh Aqua AQR-T160FA(PS)',
      'Tủ lạnh Aqua 130 lít AQR-T160FA',
    ],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Aqua',
    model: 'AQR-T225FA',
    itemSlug: 'aqr-t225fa',
    url: 'https://aquavietnam.com.vn/san-pham/aqr-t225falb-2/',
    colors: ['Đen'],
    description:
      'Tủ lạnh Aqua AQR-T225FA(LB), dung tích sử dụng 189 lít (ngăn đông 55 lít, ngăn mát 134 lít), màu đen.',
    dimensions: '545 x 565 x 1340 mm (width x depth x height)',
    custom: {
      capacity_liters: 189,
      freezer_liters: 55,
      fresh_food_liters: 134,
      weight_kg: 38,
      origin: 'Việt Nam',
    },
    aliases: ['Tủ lạnh Aqua 189 lít AQR-T225FA(LB)', 'Tủ lạnh Aqua AQR-T225FA(LB)'],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Aqua',
    model: 'AQR-D100FA',
    itemSlug: 'aqr-d100fa',
    url: 'https://aquavietnam.com.vn/san-pham/tu-lanh-1-cua/',
    colors: [],
    description: 'Tủ lạnh Aqua AQR-D100FA(PS), dung tích sử dụng 90 lít, dung tích tổng 93 lít.',
    dimensions: '470 x 484 x 769 mm (width x depth x height)',
    custom: {
      capacity_liters: 90,
      total_capacity_liters: 93,
      fresh_food_liters: 90,
      weight_kg: 18,
      origin: 'Việt Nam',
    },
    aliases: ['Tủ lạnh Aqua 90 lít AQR-D100FA(PS)', 'Tủ lạnh Aqua AQR-D100FA(PS)'],
  },
  {
    categorySlug: 'refrigerators',
    brand: 'Aqua',
    model: 'AQR-M535XA',
    itemSlug: 'aqr-m535xa',
    url: 'https://aquavietnam.com.vn/san-pham/aqr-m535xawgb/',
    colors: ['Đen'],
    description:
      'Tủ lạnh Aqua AQR-M535XA(WGB), dung tích sử dụng 451 lít (ngăn đông 164 lít, ngăn mát 287 lít), màu đen.',
    dimensions: '754 x 594 x 1850 mm (width x depth x height)',
    custom: {
      capacity_liters: 451,
      freezer_liters: 164,
      fresh_food_liters: 287,
      weight_kg: 86,
      origin: 'Việt Nam',
    },
    aliases: ['Tủ lạnh Aqua 451 lít AQR-M535XA(WGB)', 'Tủ lạnh Aqua AQR-M535XA(WGB)'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'LG',
    model: 'FV1409S4M1',
    itemSlug: 'fv1409s4m1',
    url: 'https://www.lg.com/vn/giat-say/may-giat-long-ngang/fv1409s4m1/',
    colors: ['đen vừa'],
    description:
      'Máy giặt cửa trước LG FV1409S4M1, khối lượng giặt 9 kg, tốc độ vắt tối đa 1400 vòng/phút, truyền động trực tiếp inverter, kết nối Wi-Fi, màu đen vừa.',
    dimensions: '600 x 850 x 565 mm (width x height x depth)',
    build:
      'Features: steam, add-item door, child lock, AI DD, LoadSense, smart diagnosis, Wi-Fi (ThinQ), remote start, suds detection, vibration sensor',
    custom: {
      capacity_kg: 9,
      drum_type: 'front_load',
      spin_rpm: 1400,
      inverter: true,
      weight_kg: 70,
      wifi: true,
      steam: true,
    },
    aliases: ['Máy giặt LG 9 kg FV1409S4M1', 'Máy giặt LG FV1409S4M1'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'LG',
    model: 'T2519SX5G',
    itemSlug: 't2519sx5g',
    url: 'https://www.lg.com/vn/giat-say/may-giat-long-dung/t2519sx5g/',
    colors: ['xám than'],
    description:
      'Máy giặt cửa trên LG T2519SX5G, khối lượng giặt 19 kg, truyền động trực tiếp inverter, kết nối Wi-Fi, màu xám than.',
    dimensions: '651 x 1060 x 680 mm (width x height x depth)',
    build:
      'Features: steam, child lock, AI DD, LoadSense, TurboWash, smart diagnosis, Wi-Fi (ThinQ), remote start, JetSpray',
    custom: {
      capacity_kg: 19,
      drum_type: 'top_load',
      inverter: true,
      weight_kg: 47,
      wifi: true,
      steam: true,
    },
    aliases: ['Máy giặt LG 19 kg T2519SX5G', 'Máy giặt LG T2519SX5G'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Doux',
    model: 'DX-1335',
    itemSlug: 'dx-1335',
    url: 'https://doux.com.vn/san-pham/may-giat-say-doux-12-chuc-nang-dx-1335/',
    colors: ['trắng', 'hồng', 'xanh'],
    description: 'Máy giặt cửa trên Doux DX-1335, khối lượng giặt 4,5 kg, màu trắng, hồng, xanh.',
    dimensions: '46 x 44 x 74 cm',
    custom: {
      capacity_kg: 4.5,
      weight_kg: 16,
      drum_type: 'top_load',
    },
    aliases: ['Máy giặt Doux 4,5 kg DX-1335', 'Máy giặt Doux DX-1335'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Toshiba',
    model: 'AW-DK1000FV-KK',
    itemSlug: 'aw-dk1000fv-kk',
    url: 'https://www.toshiba-lifestyle.com/vn/laundry/washer/top-load/toshiba-top-load-washer-aw-dk1000fv-kk',
    colors: ['Xám Sậm'],
    description:
      'Máy giặt cửa trên Toshiba AW-DK1000FV-KK, khối lượng giặt 9 kg, truyền động trực tiếp inverter, màu Xám Sậm.',
    dimensions: '550 x 565 x 960 mm (width x depth x height)',
    custom: {
      power_supply: '220~240V, 50Hz',
      capacity_kg: 9,
      drum_type: 'top_load',
      weight_kg: 40,
      inverter: true,
    },
    aliases: ['Máy giặt Toshiba 9 kg AW-DK1000FV-KK', 'Máy giặt Toshiba AW-DK1000FV-KK'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Toshiba',
    model: 'TW-BL115A2V',
    itemSlug: 'tw-bl115a2v',
    url: 'https://www.toshiba-lifestyle.com/vn/laundry/washer/front-load/toshiba-front-load-washer-tw-bl115a2v-ss',
    colors: ['Bạc'],
    description:
      'Máy giặt cửa trước Toshiba TW-BL115A2V(SS), khối lượng giặt 10,5 kg, tốc độ vắt tối đa 1200 vòng/phút, truyền động trực tiếp inverter, kết nối Wi-Fi, màu Bạc.',
    dimensions: '595 x 605 x 850 mm (width x depth x height)',
    custom: {
      power_supply: '220~240V, 50Hz',
      capacity_kg: 10.5,
      drum_type: 'front_load',
      weight_kg: 62,
      spin_rpm: 1200,
      max_power_w: 1950,
      inverter: true,
      wifi: true,
    },
    aliases: ['Máy giặt Toshiba 10,5 kg TW-BL115A2V(SS)', 'Máy giặt Toshiba TW-BL115A2V(SS)'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Toshiba',
    model: 'TW-T21BU140UWV',
    itemSlug: 'tw-t21bu140uwv',
    url: 'https://www.toshiba-lifestyle.com/vn/laundry/washer/front-load/toshiba-front-load-washer-tw-t21bu140uwv-mg',
    colors: ['Xám Morandi'],
    description:
      'Máy giặt cửa trước Toshiba TW-T21BU140UWV(MG), khối lượng giặt 13 kg, truyền động trực tiếp inverter, kết nối Wi-Fi, màu Xám Morandi.',
    dimensions: '595 x 685 x 850 mm (width x depth x height)',
    custom: {
      power_supply: '220~240V, 50Hz',
      capacity_kg: 13,
      drum_type: 'front_load',
      weight_kg: 72,
      inverter: true,
      wifi: true,
      origin: 'Trung Quốc',
    },
    aliases: ['Máy giặt Toshiba 13 kg TW-T21BU140UWV(MG)', 'Máy giặt Toshiba TW-T21BU140UWV(MG)'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Electrolux',
    model: 'EWF1025DQWB',
    itemSlug: 'ewf1025dqwb',
    url: 'https://www.electrolux.vn/thiet-bi/may-giat/ewf1025dqwb/',
    colors: ['Trắng'],
    description:
      'Máy giặt cửa trước Electrolux EWF1025DQWB, khối lượng giặt 10 kg, tốc độ vắt tối đa 1200 vòng/phút, truyền động trực tiếp inverter, màu Trắng.',
    dimensions: '600 x 659 x 850 mm (width x depth x height)',
    custom: {
      capacity_kg: 10,
      drum_type: 'front_load',
      inverter: true,
      spin_rpm: 1200,
      max_power_w: 2000,
      weight_kg: 71,
    },
    aliases: ['Máy giặt Electrolux 10 kg EWF1025DQWB', 'Máy giặt Electrolux EWF1025DQWB'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Electrolux',
    model: 'EWF9025DQWB',
    itemSlug: 'ewf9025dqwb',
    url: 'https://www.electrolux.vn/thiet-bi/may-giat/ewf9025dqwb/',
    colors: ['Trắng'],
    description:
      'Máy giặt cửa trước Electrolux EWF9025DQWB, khối lượng giặt 9 kg, tốc độ vắt tối đa 1200 vòng/phút, truyền động trực tiếp inverter, màu Trắng.',
    dimensions: '600 x 659 x 850 mm (width x depth x height)',
    custom: {
      capacity_kg: 9,
      drum_type: 'front_load',
      inverter: true,
      spin_rpm: 1200,
      max_power_w: 2000,
      weight_kg: 71,
    },
    aliases: ['Máy giặt Electrolux 9 kg EWF9025DQWB', 'Máy giặt Electrolux EWF9025DQWB'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Electrolux',
    model: 'EWW1343R7WC',
    itemSlug: 'eww1343r7wc',
    url: 'https://www.electrolux.vn/thiet-bi/may-giat/eww1343r7wc/',
    colors: ['Trắng'],
    description:
      'Máy giặt Electrolux EWW1343R7WC, khối lượng giặt 13 kg, tốc độ vắt tối đa 1400 vòng/phút, truyền động trực tiếp inverter, màu Trắng.',
    dimensions: '600 x 659 x 850 mm (width x depth x height)',
    custom: {
      capacity_kg: 13,
      dryer_capacity_kg: 9,
      inverter: true,
      spin_rpm: 1400,
      max_power_w: 2100,
      weight_kg: 84,
      power_supply: '220-240 V, 50 Hz',
      drum_volume_liters: 76.9,
    },
    aliases: ['Máy giặt Electrolux 13 kg EWW1343R7WC', 'Máy giặt Electrolux EWW1343R7WC'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Panasonic',
    model: 'NA-F90S10BRV',
    itemSlug: 'na-f90s10brv',
    url: 'https://www.panasonic.com/vn/consumer/home-appliances/washing-machine/top-loading/na-f90s10brv.html',
    colors: ['Đen Bạc'],
    description: 'Máy giặt cửa trên Panasonic NA-F90S10BRV, khối lượng giặt 9 kg, màu Đen Bạc.',
    dimensions: '554 x 582 x 952 mm (width x depth x height)',
    custom: {
      capacity_kg: 9,
      drum_type: 'top_load',
      weight_kg: 34,
      power_supply: '220-240V / 50Hz',
    },
    aliases: ['Máy giặt Panasonic 9 kg NA-F90S10BRV', 'Máy giặt Panasonic NA-F90S10BRV'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Panasonic',
    model: 'NA-FD125V4BV',
    itemSlug: 'na-fd125v4bv',
    url: 'https://www.panasonic.com/vn/consumer/home-appliances/washing-machine/top-loading/na-fd125v4bv.html',
    colors: ['đen'],
    description:
      'Máy giặt cửa trên Panasonic NA-FD125V4BV, khối lượng giặt 12,5 kg, truyền động trực tiếp inverter, màu đen.',
    dimensions: '640 x 705 x 1112 mm (width x depth x height)',
    custom: {
      capacity_kg: 12.5,
      drum_type: 'top_load',
      inverter: true,
      weight_kg: 49,
      power_supply: '220-240V, 50 Hz',
    },
    aliases: ['Máy giặt Panasonic 12,5 kg NA-FD125V4BV', 'Máy giặt Panasonic NA-FD125V4BV'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Panasonic',
    model: 'NA-FJ90X1DV',
    itemSlug: 'na-fj90x1dv',
    url: 'https://www.panasonic.com/vn/consumer/home-appliances/washing-machine/top-loading/na-fj90x1dv.html',
    colors: ['xám bạc'],
    description:
      'Máy giặt cửa trên Panasonic NA-FJ90X1DV, khối lượng giặt 9 kg, truyền động trực tiếp inverter, màu xám bạc.',
    dimensions: '554 x 604 x 1042 mm (width x depth x height)',
    custom: {
      capacity_kg: 9,
      drum_type: 'top_load',
      inverter: true,
      weight_kg: 33,
      power_supply: '220-240V, 50 Hz',
    },
    aliases: ['Máy giặt Panasonic 9 kg NA-FJ90X1DV', 'Máy giặt Panasonic NA-FJ90X1DV'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Aqua',
    model: 'AQD-A852J.BK',
    itemSlug: 'aqd-a852jbk',
    url: 'https://aquavietnam.com.vn/san-pham/aqd-a852j-bk/',
    colors: ['Đen'],
    description: 'Máy giặt Aqua AQD-A852J.BK, tốc độ vắt tối đa 1400 vòng/phút, màu đen.',
    custom: {
      dryer_capacity_kg: 8.5,
      spin_rpm: 1400,
    },
    aliases: ['Máy giặt Aqua AQD-A852J.BK', 'Máy giặt Aqua AQD-A852J.BK'],
  },
  {
    categorySlug: 'washing-machines',
    brand: 'Aqua',
    model: 'AWM72-316K',
    itemSlug: 'awm72-316k',
    url: 'https://aquavietnam.com.vn/san-pham/may-giat-long-dung/',
    colors: [],
    description:
      'Máy giặt cửa trên Aqua AWM72-316K(S), khối lượng giặt 7,2 kg, tốc độ vắt tối đa 700 vòng/phút.',
    custom: {
      capacity_kg: 7.2,
      spin_rpm: 700,
      drum_type: 'top_load',
    },
    aliases: ['Máy giặt Aqua 7,2 kg AWM72-316K(S)', 'Máy giặt Aqua AWM72-316K(S)'],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'Samsung',
    model: 'AR40H09D0ATNSV',
    itemSlug: 'ar40h09d0atnsv',
    url: 'https://www.samsung.com/vn/air-conditioners/wall-mount/ar40h-fast-cooling-wifi-wall-mount-f-ar40h09d0at/',
    colors: [],
    description:
      'Điều hòa Samsung AR40H09D0ATNSV, công suất làm lạnh 9000 BTU/h, môi chất lạnh R32, hiệu suất năng lượng 3 sao.',
    dimensions: 'indoor 698 x 255 x 197 mm; outdoor 724 x 276 x 459 mm (width x height x depth)',
    build: 'Features: fast cooling, sleep mode, dehumidify',
    custom: {
      btu: 9000,
      refrigerant: 'R32',
      power_w: 1015,
      energy_stars: 3,
      cspf: 4,
      power_supply: '1 / 220-240 / 50',
      indoor_weight_kg: 6.7,
      outdoor_weight_kg: 18.3,
    },
    aliases: [
      'Điều hòa Samsung AR40H09D0ATNSV',
      'Máy lạnh Samsung AR40H09D0ATNSV',
      'Điều hòa Samsung 9000 BTU AR40H09D0ATNSV',
    ],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'LG',
    model: 'IDC09M2',
    itemSlug: 'idc09m2',
    url: 'https://www.lg.com/vn/dieu-hoa/idc09m2/',
    colors: ['Trắng'],
    description:
      'Điều hòa LG IDC09M2, 1 chiều (chỉ làm mát), inverter, công suất làm mát định mức 2726 W, môi chất lạnh R32, hiệu suất năng lượng 5 sao, màu Trắng.',
    dimensions: 'indoor 799 x 307 x 235 mm; outdoor 717 x 495 x 230 mm (width x height x depth)',
    build:
      'Features: Power Cooling, ionizer, dehumidify, auto clean, smart diagnosis, Wi-Fi (ThinQ), 24 h timer, auto restart',
    custom: {
      inverter: true,
      cooling_ways: 1,
      refrigerant: 'R32',
      cooling_capacity_w: 2726,
      power_w: 810,
      energy_stars: 5,
      power_supply: '220 ~ 240, 50',
      indoor_weight_kg: 9.2,
      outdoor_weight_kg: 16.5,
      wifi: true,
    },
    aliases: ['Điều hòa LG IDC09M2', 'Máy lạnh LG IDC09M2'],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'LG',
    model: 'IFC09M1',
    itemSlug: 'ifc09m1',
    url: 'https://www.lg.com/vn/dieu-hoa/ifc09m1/',
    colors: ['Trắng'],
    description:
      'Điều hòa LG IFC09M1, 1 chiều (chỉ làm mát), inverter, công suất làm mát định mức 2638 W, môi chất lạnh R32, hiệu suất năng lượng 3 sao, màu Trắng.',
    dimensions: 'indoor 698 x 255 x 190 mm; outdoor 722 x 459 x 276 mm (width x height x depth)',
    build: 'Features: Power Cooling, auto clean, 24 h timer, auto restart',
    custom: {
      inverter: true,
      cooling_ways: 1,
      refrigerant: 'R32',
      cooling_capacity_w: 2638,
      power_w: 1303,
      energy_stars: 3,
      power_supply: '220 ~ 240, 50',
      indoor_weight_kg: 6.6,
      outdoor_weight_kg: 18,
    },
    aliases: ['Điều hòa LG IFC09M1', 'Máy lạnh LG IFC09M1'],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'LG',
    model: 'IOC09S1',
    itemSlug: 'ioc09s1',
    url: 'https://www.lg.com/vn/dieu-hoa/ioc09s1/',
    colors: ['Trắng'],
    description:
      'Điều hòa LG IOC09S1, 1 chiều (chỉ làm mát), inverter, công suất làm mát định mức 2638 W, môi chất lạnh R32, hiệu suất năng lượng 5 sao, màu Trắng.',
    dimensions: 'indoor 837 x 308 x 189 mm; outdoor 717 x 495 x 230 mm (width x height x depth)',
    build:
      'Features: Power Cooling, dehumidify, auto clean, smart diagnosis, 24 h timer, auto restart',
    custom: {
      inverter: true,
      cooling_ways: 1,
      refrigerant: 'R32',
      cooling_capacity_w: 2638,
      power_w: 840,
      energy_stars: 5,
      power_supply: '220 ~ 240, 50',
      indoor_weight_kg: 7.5,
      outdoor_weight_kg: 16.5,
    },
    aliases: ['Điều hòa LG IOC09S1', 'Máy lạnh LG IOC09S1'],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'Sharp',
    model: 'AH-XP10DSW',
    itemSlug: 'ah-xp10dsw',
    url: 'https://vn.sharp/may-lanh/ah-xp10dsw',
    colors: ['Trắng'],
    description:
      'Điều hòa Sharp AH-XP10DSW, 1 chiều (chỉ làm mát), inverter, công suất làm lạnh 9000 BTU/h, môi chất lạnh R32, màu Trắng.',
    dimensions: 'indoor 853 x 295 x 185 mm; outdoor 598 x 495 x 265 mm (width x height x depth)',
    build:
      'Features: Plasmacluster Ion, Super Jet, baby mode, Eco mode, Coanda airflow, self clean',
    custom: {
      inverter: true,
      cooling_ways: 1,
      refrigerant: 'R32',
      power_w: 740,
      power_supply: '220V - 50Hz',
      btu: 9000,
      cooling_capacity_kw: 2.64,
      indoor_weight_kg: 7,
      outdoor_weight_kg: 17,
      origin: 'Indonesia',
      indoor_noise_db_min: 21,
      indoor_noise_db_max: 40,
    },
    aliases: [
      'Điều hòa Sharp AH-XP10DSW',
      'Máy lạnh Sharp AH-XP10DSW',
      'Điều hòa Sharp 9000 BTU AH-XP10DSW',
    ],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'Sunhouse',
    model: 'SHR-AW12IC650',
    itemSlug: 'shr-aw12ic650',
    url: 'https://sunhouse.com.vn/dien-tu-dien-lanh/dieu-hoa/dieu-hoa-khong-khi-mot-chieu-inverter-12000btu-sunhouse-shr-aw12ic650.html',
    colors: ['Trắng trơn - Mặt hiển thị số'],
    description:
      'Điều hòa Sunhouse SHR-AW12IC650, 1 chiều (chỉ làm mát), inverter, công suất làm lạnh 12000 BTU/h, môi chất lạnh R32, màu Trắng trơn - Mặt hiển thị số.',
    dimensions: 'indoor 790 x 275 x 192 mm; outdoor 712 x 276 x 459 mm',
    custom: {
      power_supply: '220-240V~/50Hz/1P',
      btu: 12000,
      cooling_ways: 1,
      inverter: true,
      room_area_min_m2: 15,
      room_area_max_m2: 20,
      power_w: 1250,
      rated_current_a: 6.5,
      refrigerant: 'R32',
      indoor_weight_kg: 8.5,
      outdoor_weight_kg: 19,
      origin: 'Malaysia',
      warranty: '24 tháng cho linh kiện điện tử; 144 tháng cho máy nén (block)',
    },
    aliases: [
      'Điều hòa Sunhouse SHR-AW12IC650',
      'Máy lạnh Sunhouse SHR-AW12IC650',
      'Điều hòa Sunhouse 12000 BTU SHR-AW12IC650',
    ],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'Lenson',
    model: 'LF-09CX1',
    itemSlug: 'lf-09cx1',
    url: 'https://lenson.vn/san-pham/dieu-hoa-tieu-chuan-1-chieu-1hp',
    colors: [],
    description:
      'Điều hòa Lenson LF-09CX1, 1 chiều (chỉ làm mát), không inverter, công suất làm lạnh 9200 BTU/h, môi chất lạnh R32, hiệu suất năng lượng 1 sao.',
    custom: {
      cooling_ways: 1,
      energy_stars: 1,
      power_supply: '220V-240V-1-50Hz',
      inverter: false,
      hp_rating: 1,
      btu: 9200,
      room_area_max_m2: 15,
      power_w: 850,
      indoor_airflow_m3h: 620,
      cspf: 3.35,
      refrigerant: 'R32',
    },
    aliases: [
      'Điều hòa Lenson LF-09CX1',
      'Máy lạnh Lenson LF-09CX1',
      'Điều hòa Lenson 9200 BTU LF-09CX1',
    ],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'Toshiba',
    model: 'RAS-H13Z1KCVG-V',
    itemSlug: 'ras-h13z1kcvg-v',
    url: 'https://www.toshiba-lifestyle.com/vn/air-care-appliances/air-conditioner/wall-mounted/standard-inverter/toshiba-air-conditioner-ras-h13z1kcvg-v',
    colors: ['Trắng'],
    description:
      'Điều hòa Toshiba RAS-H13Z1KCVG-V, 1 chiều (chỉ làm mát), inverter, công suất làm lạnh 12000 BTU/h, môi chất lạnh R32, màu Trắng.',
    dimensions: 'indoor 288 x 770 x 225 mm; outdoor 530 x 660 x 240 mm',
    custom: {
      inverter: true,
      cooling_ways: 1,
      hp_rating: 1.5,
      room_area_min_m2: 16,
      room_area_max_m2: 23,
      btu: 12000,
      cspf: 4.68,
      refrigerant: 'R32',
      power_supply: '220-240/1/50',
      indoor_weight_kg: 9,
      outdoor_weight_kg: 21,
      liquid_pipe_mm: 6.35,
      gas_pipe_mm: 9.52,
      max_pipe_length_m: 15,
      max_height_difference_m: 12,
      indoor_airflow_m3h: '660/460/260',
    },
    aliases: [
      'Điều hòa Toshiba RAS-H13Z1KCVG-V',
      'Máy lạnh Toshiba RAS-H13Z1KCVG-V',
      'Điều hòa Toshiba 12000 BTU RAS-H13Z1KCVG-V',
    ],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'Casper',
    model: 'SC-09FB36A',
    itemSlug: 'sc-09fb36a',
    url: 'https://www.casper-electric.com/dieu-hoa/dieu-hoa-tieu-chuan-1-chieu-sc-09fb36a/',
    colors: [],
    description:
      'Điều hòa Casper SC-09FB36A, 1 chiều (chỉ làm mát), không inverter, công suất làm lạnh 8900 BTU/h, môi chất lạnh R32, hiệu suất năng lượng 1 sao.',
    custom: {
      inverter: false,
      cooling_ways: 1,
      hp_rating: 1,
      btu: 8900,
      room_area_max_m2: 15,
      power_supply: '220V~50Hz',
      energy_stars: 1,
      cspf: 3.29,
      power_w: 833,
      refrigerant: 'R32',
      refrigerant_charge: '390g',
      indoor_airflow_m3h: '650/480/340',
      liquid_pipe_mm: 6.35,
      gas_pipe_mm: 9.52,
      standard_pipe_length_m: 5,
      max_height_difference_m: 5,
      origin: 'Thái Lan',
    },
    aliases: [
      'Điều hòa Casper SC-09FB36A',
      'Máy lạnh Casper SC-09FB36A',
      'Điều hòa Casper 8900 BTU SC-09FB36A',
    ],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'Panasonic',
    model: 'CU/CS-PU12AKH-8',
    itemSlug: 'cu-cs-pu12akh-8',
    url: 'https://www.panasonic.com/vn/air-solutions/products/air-conditioner/rac/pu-akh-8/cu-cs-pu12akh-8.html',
    colors: [],
    description:
      'Điều hòa Panasonic CU/CS-PU12AKH-8, công suất làm lạnh 12000 BTU/h, môi chất lạnh R32, hiệu suất năng lượng 5 sao.',
    dimensions: 'indoor 765 x 290 x 214 mm; outdoor 780 x 542 x 289 mm (width x height x depth)',
    custom: {
      btu: 12000,
      cooling_capacity_kw: 3.52,
      cspf: 5.39,
      energy_stars: 5,
      power_w: 1030,
      refrigerant: 'R32',
      refrigerant_charge: '450 g',
      power_supply: '220 V',
      indoor_weight_kg: 8,
      outdoor_weight_kg: 22,
      indoor_noise_db_min: 21,
      indoor_noise_db_max: 37,
    },
    aliases: [
      'Điều hòa Panasonic CU/CS-PU12AKH-8',
      'Máy lạnh Panasonic CU/CS-PU12AKH-8',
      'Điều hòa Panasonic 12000 BTU CU/CS-PU12AKH-8',
    ],
  },
  {
    categorySlug: 'air-conditioners',
    brand: 'Panasonic',
    model: 'CS-PU9CKH-8D',
    itemSlug: 'cs-pu9ckh-8d',
    url: 'https://www.panasonic.com/vn/air-solutions/products/air-conditioner/rac/pu-ckh-8d/cu-cs-pu9ckh-8d.html',
    colors: [],
    description:
      'Điều hòa Panasonic CS-PU9CKH-8D, công suất làm lạnh 9040 BTU/h, môi chất lạnh R32, hiệu suất năng lượng 5 sao.',
    dimensions: 'indoor 765 x 290 x 214 mm; outdoor 650 x 511 x 230 mm (width x height x depth)',
    custom: {
      btu: 9040,
      cooling_capacity_kw: 2.65,
      cspf: 5.48,
      energy_stars: 5,
      power_w: 750,
      refrigerant: 'R32',
      refrigerant_charge: '380 g',
      power_supply: '220 V',
      indoor_weight_kg: 8,
      outdoor_weight_kg: 18,
      indoor_noise_db_min: 21,
      indoor_noise_db_max: 36,
    },
    aliases: [
      'Điều hòa Panasonic CS-PU9CKH-8D',
      'Máy lạnh Panasonic CS-PU9CKH-8D',
      'Điều hòa Panasonic 9040 BTU CS-PU9CKH-8D',
    ],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'LG',
    model: 'AS60GHWG0',
    itemSlug: 'as60ghwg0',
    url: 'https://www.lg.com/vn/cham-soc-khong-khi/may-loc-khong-khi/as60ghwg0/',
    colors: ['Trắng'],
    description:
      'Máy lọc không khí LG AS60GHWG0, CADR 468 m³/giờ, diện tích phòng 60 m², bộ lọc HEPA H13, độ ồn 25 đến 53 dB, màu Trắng.',
    dimensions: '315 x 511 x 315 mm (width x height x depth)',
    weightG: 6750,
    build: 'Features: ionizer, Wi-Fi (ThinQ), sleep mode, filter change alert',
    custom: {
      coverage_m2: 60,
      cadr_m3h: 468,
      noise_db_min: 25,
      noise_db_max: 53,
      hepa_grade: 'H13',
      power_supply: '220-240V, 50/60Hz',
      wifi: true,
      ionizer: true,
    },
    aliases: ['Máy lọc không khí LG AS60GHWG0', 'Lọc không khí LG AS60GHWG0'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'LG',
    model: 'AS60GHWG0ABAE',
    itemSlug: 'as60ghwg0abae',
    url: 'https://www.lg.com/vn/cham-soc-khong-khi/may-loc-khong-khi/as60ghwg0/',
    colors: ['Trắng'],
    description:
      'Máy lọc không khí LG AS60GHWG0ABAE, CADR 468 m³/giờ, diện tích phòng 60 m², bộ lọc HEPA H13, độ ồn 25 đến 53 dB, màu Trắng.',
    dimensions: '315 x 511 x 315 mm (width x height x depth)',
    weightG: 6750,
    build: 'Features: ionizer, Wi-Fi (ThinQ), sleep mode, filter change alert',
    custom: {
      coverage_m2: 60,
      cadr_m3h: 468,
      noise_db_min: 25,
      noise_db_max: 53,
      hepa_grade: 'H13',
      power_supply: '220-240V, 50/60Hz',
      wifi: true,
      ionizer: true,
    },
    aliases: ['Máy lọc không khí LG AS60GHWG0ABAE', 'Lọc không khí LG AS60GHWG0ABAE'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Sharp',
    model: 'FP-J30E-A',
    itemSlug: 'fp-j30e-a',
    url: 'https://vn.sharp/may-loc-khi/fp-j30e',
    colors: ['A (Xanh dương)'],
    description:
      'Máy lọc không khí Sharp FP-J30E-A, diện tích phòng 50 m², độ ồn 23 đến 44 dB, màu A (Xanh dương).',
    dimensions: '431 x 411 x 211 mm (width x height x depth)',
    weightG: 4000,
    build: 'Features: high-density Plasmacluster Ion',
    custom: {
      coverage_m2: 50,
      airflow_m3h: 180,
      noise_db_min: 23,
      noise_db_max: 44,
      power_supply: '220 - 240',
      coverage_m2_jema: 23,
    },
    aliases: ['Máy lọc không khí Sharp FP-J30E-A', 'Lọc không khí Sharp FP-J30E-A'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Sharp',
    model: 'FX-S120V-H',
    itemSlug: 'fx-s120v-h',
    url: 'https://vn.sharp/may-loc-khi/fx-s120v-hw',
    colors: ['Charcoal / Gray/White'],
    description:
      'Máy lọc không khí Sharp FX-S120V-H, diện tích phòng 193 m², độ ồn 23 đến 55 dB, màu Charcoal / Gray/White.',
    dimensions: '333 x 575 x 330 mm (width x height x depth)',
    weightG: 10000,
    build: 'Features: Inverter, auto restart, activated carbon deodorizing filter',
    custom: {
      coverage_m2: 193,
      airflow_m3h: 702,
      noise_db_min: 23,
      noise_db_max: 55,
      power_supply: '220-240 / 50/60 (V/Hz)',
      coverage_m2_jema: 84,
    },
    aliases: ['Máy lọc không khí Sharp FX-S120V-H', 'Lọc không khí Sharp FX-S120V-H'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Sharp',
    model: 'FP-J40E-W',
    itemSlug: 'fp-j40e-w',
    url: 'https://vn.sharp/may-loc-khi/fp-j40e-w',
    colors: ['Trắng'],
    description:
      'Máy lọc không khí Sharp FP-J40E-W, diện tích phòng 30 m², độ ồn 15 đến 45 dB, màu Trắng.',
    dimensions: '390 x 583 x 270 mm (width x height x depth)',
    weightG: 6200,
    build:
      'Features: high-density Plasmacluster Ion, Inverter, activated carbon deodorizing filter',
    custom: {
      coverage_m2: 30,
      airflow_m3h: 240,
      noise_db_min: 15,
      noise_db_max: 45,
      power_supply: '220 - 240',
    },
    aliases: ['Máy lọc không khí Sharp FP-J40E-W', 'Lọc không khí Sharp FP-J40E-W'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Sharp',
    model: 'FP-J60E-W',
    itemSlug: 'fp-j60e-w',
    url: 'https://vn.sharp/may-loc-khi/fp-j60e-w',
    colors: ['Trắng'],
    description:
      'Máy lọc không khí Sharp FP-J60E-W, diện tích phòng 48 m², độ ồn 15 đến 43 dB, màu Trắng.',
    dimensions: '416 x 728 x 291 mm (width x height x depth)',
    weightG: 10000,
    build:
      'Features: high-density Plasmacluster Ion, Inverter, auto restart, child lock, activated carbon deodorizing filter',
    custom: {
      coverage_m2: 48,
      airflow_m3h: 396,
      noise_db_min: 15,
      noise_db_max: 43,
      power_supply: '220 - 240',
    },
    aliases: ['Máy lọc không khí Sharp FP-J60E-W', 'Lọc không khí Sharp FP-J60E-W'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Sharp',
    model: 'FP-J30E-B',
    itemSlug: 'fp-j30e-b',
    url: 'https://vn.sharp/may-loc-khi/fp-j30e-b',
    colors: ['B (Đen)'],
    description:
      'Máy lọc không khí Sharp FP-J30E-B, diện tích phòng 50 m², độ ồn 23 đến 44 dB, màu B (Đen).',
    dimensions: '431 x 411 x 211 mm (width x height x depth)',
    weightG: 4000,
    build: 'Features: high-density Plasmacluster Ion',
    custom: {
      coverage_m2: 50,
      airflow_m3h: 180,
      noise_db_min: 23,
      noise_db_max: 44,
      power_supply: '220 - 240',
      coverage_m2_jema: 23,
    },
    aliases: ['Máy lọc không khí Sharp FP-J30E-B', 'Lọc không khí Sharp FP-J30E-B'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Sharp',
    model: 'FP-S40V-T',
    itemSlug: 'fp-s40v-t',
    url: 'https://vn.sharp/may-loc-khi/fp-s40v-tw',
    colors: ['Nâu Charcoal / Trắng'],
    description:
      'Máy lọc không khí Sharp FP-S40V-T, diện tích phòng 68 m², độ ồn 24 đến 46 dB, màu Nâu Charcoal / Trắng.',
    dimensions: '235 x 372 x 235 mm (width x height x depth)',
    weightG: 3900,
    build:
      'Features: high-density Plasmacluster Ion, Inverter, auto restart, activated carbon deodorizing filter',
    custom: {
      coverage_m2: 68,
      airflow_m3h: 240,
      noise_db_min: 24,
      noise_db_max: 46,
      power_supply: '220 - 240',
      coverage_m2_jema: 30,
    },
    aliases: ['Máy lọc không khí Sharp FP-S40V-T', 'Lọc không khí Sharp FP-S40V-T'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Sharp',
    model: 'DW-E16FA-W',
    itemSlug: 'dw-e16fa-w',
    url: 'https://vn.sharp/may-loc-khi/dw-e16fa-w',
    colors: ['Trắng'],
    description: 'Máy lọc không khí Sharp DW-E16FA-W, màu Trắng.',
    dimensions: '565 x 360 x 260 mm (width x height x depth)',
    weightG: 12200,
    build: 'Features: high-density Plasmacluster Ion, activated carbon deodorizing filter',
    custom: {
      power_supply: '220 - 240',
    },
    aliases: ['Máy lọc không khí Sharp DW-E16FA-W', 'Lọc không khí Sharp DW-E16FA-W'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Sharp',
    model: 'DW-D20A-W',
    itemSlug: 'dw-d20a-w',
    url: 'https://vn.sharp/may-loc-khi/dw-d20a-w',
    colors: ['Trắng'],
    description: 'Máy lọc không khí Sharp DW-D20A-W, màu Trắng.',
    dimensions: '620 x 374 x 250 mm (width x height x depth)',
    weightG: 15000,
    build: 'Features: high-density Plasmacluster Ion',
    custom: {
      power_supply: '220 - 240',
    },
    aliases: ['Máy lọc không khí Sharp DW-D20A-W', 'Lọc không khí Sharp DW-D20A-W'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Sharp',
    model: 'FP-J80EV-H',
    itemSlug: 'fp-j80ev-h',
    url: 'https://vn.sharp/may-loc-khi/fp-j80ev-h',
    colors: ['Xám'],
    description:
      'Máy lọc không khí Sharp FP-J80EV-H, diện tích phòng 62 m², độ ồn 15 đến 47 dB, màu Xám.',
    dimensions: '416 x 728 x 291 mm (width x height x depth)',
    weightG: 10600,
    build:
      'Features: high-density Plasmacluster Ion, Inverter, auto restart, child lock, activated carbon deodorizing filter',
    custom: {
      coverage_m2: 62,
      airflow_m3h: 480,
      noise_db_min: 15,
      noise_db_max: 47,
      power_supply: '220 - 240',
    },
    aliases: ['Máy lọc không khí Sharp FP-J80EV-H', 'Lọc không khí Sharp FP-J80EV-H'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Sharp',
    model: 'KI-N40V-H',
    itemSlug: 'ki-n40v-h',
    url: 'https://vn.sharp/may-loc-khi/ki-n40v-h',
    colors: ['Đen'],
    description:
      'Máy lọc không khí Sharp KI-N40V-H, diện tích phòng 28 m², độ ồn 17 đến 46 dB, màu đen.',
    dimensions: '384 x 619 x 230 mm (width x height x depth)',
    weightG: 8200,
    build:
      'Features: high-density Plasmacluster Ion, Inverter, auto restart, child lock, activated carbon deodorizing filter',
    custom: {
      coverage_m2: 28,
      airflow_m3h: 240,
      noise_db_min: 17,
      noise_db_max: 46,
      power_supply: '220-240 V ~ 50-60 Hz',
    },
    aliases: ['Máy lọc không khí Sharp KI-N40V-H', 'Lọc không khí Sharp KI-N40V-H'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Elmich',
    model: 'APE9323',
    itemSlug: 'ape9323',
    url: 'https://elmich.vn/may-loc-khong-khi-elmich-ape9323',
    colors: [],
    description: 'Máy lọc không khí Elmich APE9323, diện tích phòng 21 m², bộ lọc HEPA H13.',
    dimensions: '190 x 190 x 365 mm',
    weightG: 1743,
    custom: {
      coverage_m2: 21,
      max_power_w: 25,
      hepa_grade: 'H13',
      power_supply: '220VAC',
    },
    aliases: ['Máy lọc không khí Elmich APE9323', 'Lọc không khí Elmich APE9323'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Elmich',
    model: 'APE9324',
    itemSlug: 'ape9324',
    url: 'https://elmich.vn/may-loc-khong-khi-elmich-ape-9324',
    colors: [],
    description: 'Máy lọc không khí Elmich APE9324, diện tích phòng 28 đến 30 m², bộ lọc HEPA H13.',
    weightG: 3910,
    custom: {
      coverage_m2_range: '28-30',
      hepa_grade: 'H13',
      power_supply: '220VAC',
    },
    aliases: ['Máy lọc không khí Elmich APE9324', 'Lọc không khí Elmich APE9324'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Elmich',
    model: 'APE9325',
    itemSlug: 'ape9325',
    url: 'https://elmich.vn/may-loc-khong-khi-ion-elmich-ape9325',
    colors: [],
    description: 'Máy lọc không khí Elmich APE9325, diện tích phòng 26 m², bộ lọc HEPA H13.',
    weightG: 2825,
    custom: {
      coverage_m2: 26,
      max_power_w: 25,
      hepa_grade: 'H13',
      power_supply: '220VAC',
    },
    aliases: ['Máy lọc không khí Elmich APE9325', 'Lọc không khí Elmich APE9325'],
  },
  // DOS/Rate#3461: three published masters with no custom fields (read 2026-12-09).
  {
    categorySlug: 'air-purifiers',
    brand: 'LG',
    model: 'AS55GGSY0.ABAE-be',
    itemSlug: 'as55ggsy0abae-be',
    url: 'https://www.lg.com/vn/cham-soc-khong-khi/may-loc-khong-khi/as55ggsy0/',
    colors: ['Be'],
    description:
      'Máy lọc không khí LG PuriCare AeroBooster AS55GGSY0.ABAE, CADR 411 m³/giờ, diện tích đề xuất 52,8 m², bộ lọc H13, độ ồn 21 đến 52 dB, Wi-Fi (ThinQ), màu Be.',
    dimensions: '240 x 997 x 240 mm (width x height x depth)',
    weightG: 9300,
    build: 'Features: ionizer, UVnano, Wi-Fi (ThinQ), pet mode, filter change alert',
    custom: {
      coverage_m2: 52.8,
      cadr_m3h: 411,
      noise_db_min: 21,
      noise_db_max: 52,
      hepa_grade: 'H13',
      max_power_w: 55,
      power_supply: '220V, 50Hz',
      wifi: true,
      ionizer: true,
    },
    aliases: [
      'Máy lọc không khí LG Puricare Aero Booster AS55GGSY0.ABAE-be',
      'Lọc không khí LG AS55GGSY0.ABAE-be',
    ],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Samsung',
    model: 'AX34R3020WW/SV',
    itemSlug: 'ax34r3020ww-sv',
    url: 'https://www.samsung.com/vn/business/air-care/air-purifier/air-purifier-ax34r3020ww-sv',
    colors: ['Trắng'],
    description:
      'Máy lọc không khí Samsung AX34R3020WW/SV, diện tích 34 m², hệ thống đa màng lọc (lọc trước, HEPA, than hoạt tính), công suất 30 W, màu Trắng.',
    dimensions: '350 x 540 x 350 mm (width x height x depth)',
    weightG: 8200,
    custom: {
      coverage_m2: 34,
      hepa_grade: 'HEPA',
      max_power_w: 30,
    },
    aliases: ['Máy lọc không khí Samsung AX34R3020WW/SV', 'Lọc không khí Samsung AX34R3020WW/SV'],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Xiaomi',
    model: 'BHR5274GL',
    itemSlug: 'bhr5274gl',
    url: 'https://www.mi.com/vn/product/xiaomi-smart-air-purifier-4-lite/specs/',
    colors: [],
    description:
      'Máy lọc không khí Xiaomi Smart Air Purifier 4 Lite (BHR5274GL), PM CADR 360 m³/giờ, diện tích lọc hiệu quả 25 đến 43 m², độ ồn tối đa 61 dB(A).',
    dimensions: '240 x 240 x 533.5 mm (width x depth x height)',
    weightG: 4800,
    custom: {
      coverage_m2: 43,
      cadr_m3h: 360,
      noise_db_max: 61,
    },
    aliases: [
      'Máy lọc không khí Xiaomi Smart Air Purifier 4 lite EU (BHR5274GL) 33W',
      'Máy lọc không khí Xiaomi BHR5274GL',
    ],
  },
  {
    categorySlug: 'air-purifiers',
    brand: 'Cuckoo',
    model: 'CAC-AF1110FW-WHCKV',
    itemSlug: 'cac-af1110fw-whckv',
    // Manufacturer manual (hosted at cdn.tgdd.vn, a retailer CDN): Cuckoo Vietnam has no spec page.
    url: MANUAL_CUCKOO_CAC_AF1110FW,
    colors: [],
    description:
      'Máy lọc không khí Cuckoo CAC-AF1110FW, bộ lọc True HEPA 3 lớp đặt ở đáy máy, CADR 266,4 m³/giờ, công suất 30 W, 3 màu đèn báo chất lượng không khí, hẹn giờ 1 đến 24 giờ, dùng trong nhà.',
    dimensions: '247 x 366 x 245 mm (width x height x depth)',
    weightG: 3150,
    custom: {
      cadr_m3h: 266.4,
      hepa_grade: 'True HEPA',
      max_power_w: 30,
      power_supply: 'AC 100-240V, 50-60Hz',
    },
    aliases: [
      'Lọc không khí Cuckoo CAC-AF1110FW/WHCKV - Trắng',
      'Máy lọc không khí Cuckoo CAC-AF1110FW-WHCKV',
    ],
  },
];

function fromRow(row: ApplianceRow): FlagshipDeviceSeed {
  const design: NonNullable<Specs['design']> = {
    ...(row.dimensions ? { dimensions: row.dimensions } : {}),
    ...(row.weightG ? { weight_g: row.weightG } : {}),
    ...(row.build ? { build: row.build } : {}),
    colors: [...row.colors],
  };
  return seed({
    categorySlug: row.categorySlug,
    brand: row.brand,
    model: row.model,
    itemSlug: row.itemSlug,
    screenSizeInch: null,
    url: row.url,
    description: row.description,
    colors: [...row.colors],
    specifications: {
      category_slug: row.categorySlug,
      availability: AVAILABLE,
      design,
      connectivity: {},
      regulatory: {},
      custom_fields: { ...row.custom },
    },
    keySpecs: {},
    aliases: row.aliases,
  });
}

const byCategory = (categorySlug: ApplianceCategory): FlagshipDeviceSeed[] =>
  ROWS.filter(row => row.categorySlug === categorySlug).map(fromRow);

export const SOURCED_SEEDS_WAVE4B_REFRIGERATORS = byCategory('refrigerators');
export const SOURCED_SEEDS_WAVE4B_WASHERS = byCategory('washing-machines');
export const SOURCED_SEEDS_WAVE4B_AIR_CONDITIONERS = byCategory('air-conditioners');
export const SOURCED_SEEDS_WAVE4B_AIR_PURIFIERS = byCategory('air-purifiers');

export const SOURCED_SEEDS_WAVE4B: FlagshipDeviceSeed[] = [
  ...SOURCED_SEEDS_WAVE4B_REFRIGERATORS,
  ...SOURCED_SEEDS_WAVE4B_WASHERS,
  ...SOURCED_SEEDS_WAVE4B_AIR_CONDITIONERS,
  ...SOURCED_SEEDS_WAVE4B_AIR_PURIFIERS,
];
