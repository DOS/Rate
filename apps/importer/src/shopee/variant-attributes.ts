/**
 * Variant facts a name states that a trigram match cannot tell apart (DOS/Rate#2535): the pack
 * size and stage of a formula, the connectivity and case material of an Apple Watch. "Nestlé NAN
 * Optipro Plus số 2 6HMO 400g" and "... số 4 6HMO 800g" are 95% alike to pg_trgm, and so are a
 * GPS and a cellular Apple Watch; the matcher must not link a listing to a master that names
 * another value. The scope is what Production proved: other brands and categories are untouched.
 */

import { foldLookalikes } from './lookalike-fold.js';

export interface VariantAttributes {
  /** Pack sizes in g or ml (`1.5kg` is 1500). */
  readonly packs: ReadonlySet<number>;
  /**
   * Tins in the offer: `Combo 2`, `2 hộp`, `3 lon`, `thùng 6`, `x2`. 1 when the name states no
   * count (DOS/Rate#2543: a 2-can combo must not link to a one-can master).
   */
  readonly packCount: number;
  /** Formula stage from a real token: `số 2`, `step 2`, `stage 2`, `bước 2`, `0+`, `2+`. */
  readonly stage: string | null;
  /** `cellular` when the name says cellular, LTE, 4G, 5G or eSIM and does not name GPS. */
  readonly connectivity: 'cellular' | null;
  /**
   * `titanium` for a titanium case beside cellular, `ceramic` for a ceramic case of a Series 12 or
   * later (DOS/Rate#3100), else null. A name that names GPS states no ceramic case.
   */
  readonly material: 'titanium' | 'ceramic' | null;
}

const PACK_RE = /(?<![\p{L}\d.,])(\d+(?:[.,]\d+)?)\s*(kg|gram|gam|gr|g|ml|l)(?![\p{L}\d])/giu;
// A word token ("số 2", "stage 2") or a glued "N+" ("0+", "2+"); never "2 + 1" or "2+1" (a promo).
const STAGE_RE =
  /(?<![\p{L}\d])(?:(?:số|so|step|stage|bước)\s*(\d)(?![\p{L}\d])|(\d)\+(?![\p{L}\d]))/iu;
// A tin count: "combo 2", "2 hộp", "3 lon", "thùng 6", "lốc 4", "x2" / "×2". Never an age range
// ("0 - 12 tháng"), a stage ("số 2", "2+") or a pack weight. The count is 2 to 99.
const COUNT_UNIT = 'hộp|hop|lon|tin|chai|gói|goi|bịch|bich|pack';
// A gift beside the tin ("tặng 2 hộp bột ăn dặm") is not the offer's count.
const GIFT_BEFORE = '(?<!(?:tặng|tang|kèm|kem|free|quà|qua)\\s{1,3})';
const PACK_COUNT_RES: readonly RegExp[] = [
  /(?<![\p{L}\d])(?:combo|set|bộ|bo)\s*(\d{1,2})(?![\p{L}\d.,+]|\s*(?:tháng|thang|tuổi|tuoi|g(?![\p{L}\d])|kg|ml|%))/iu,
  new RegExp(
    `(?<![\\p{L}\\d.,\\-–])(?<!(?:số|so|step|stage|bước)\\s{0,2})${GIFT_BEFORE}(\\d{1,2})\\s*(?:${COUNT_UNIT})(?![\\p{L}\\d])`,
    'iu'
  ),
  /(?<![\p{L}\d])(?:thùng|thung|lốc|loc)\s*(\d{1,2})(?![\p{L}\d.,])/iu,
  /(?<![\p{L}\d])(?:x|×)\s*(\d{1,2})(?![\p{L}\d.,])/iu,
];
const CELLULAR_RE = /(?<![\p{L}\d])(?:cellular|lte|4g|5g|esim|e-sim)(?![\p{L}\d])/iu;
const GPS_RE = /(?<![\p{L}\d])gps(?![\p{L}\d])/iu;
const TITANIUM_RE = /(?<![\p{L}\d])(?:titan|titanium)(?![\p{L}\d])/iu;
// A ceramic case ("ceramic", "gốm"; "viền gom" typed without marks). "Ceramic Shield" and
// "Ceramic-Shield" are the aluminium front glass, not a case.
const CERAMIC_RE =
  /(?<![\p{L}\d])(?:ceramic(?![\p{L}\d]|[\s\-\u2010-\u2012\u2212–—]+shield)|gốm(?![\p{L}\d])|(?<=(?<![\p{L}\d])(?:viền|vien|vỏ|vo)\s+)gom(?![\p{L}\d]))/iu;
// A ceramic word beside an accessory, back, glass or coating noun ("dây gốm", "mặt lưng ceramic",
// "kính cường lực ceramic", "ceramic glass", "phủ gốm") is not the watch case. The words stay
// narrow: "gốm dây Milan" and "gốm kính sapphire" still describe a ceramic watch.
const CERAMIC_NOT_CASE_RE = new RegExp(
  '(?<![\\p{L}\\d])(?<!(?:vỏ|vo|viền|vien|case)\\s{0,2}(?:và|&|\\+|,|/)\\s{0,2})(?:(?:dây(?:\\s+đeo)?|day(?:\\s+deo)?|ốp|kính|kinh|cường\\s+lực|cuong\\s+luc|phim|dán|band|strap|film|glass|bảo\\s+vệ|(?:mặt\\s+)?lưng(?:\\s+bằng)?|(?:mat\\s+)?lung(?:\\s+bang)?|mặt\\s+sau|back|phủ|phu)\\s+(?:ceramic|gốm)|(?:ceramic|gốm)\\s+(?:and|&|và|với)\\s+sapphire(?:\\s+crystal)?\\s+back|(?:ceramic|gốm)\\s+(?:ốp|phim|dán|miếng|coating|spray|protector|9h|bảo\\s+vệ|cover|film|glass|back))(?![\\p{L}\\d])',
  'giu'
);
const ALUMINIUM_RE = /(?<![\p{L}\d])(?:nhôm|nhom|aluminium|aluminum)(?![\p{L}\d])/iu;
// The first generation of Apple Watch Series with a ceramic case on sale (DOS/Rate#3100); the
// older Series 9 to 11 have none, so a ceramic word there is a back, a glass or an accessory.
const FIRST_CERAMIC_SERIES = 12;
const WATCH_SERIES_RE = /(?<![\p{L}\d])watch\s+series\s*(\d{1,2})(?![\p{L}\d])/iu;
const FORMULA_RE = /(?<![\p{L}\d])(?:sữa|sua|milk|formula)(?![\p{L}\d])/iu;
const APPLE_WATCH_RE = /^\s*apple\s+watch(?![\p{L}])/iu;
// Samsung's numbered Galaxy Watch line (Watch6 to Watch9). Ultra, Classic, FE and Pro are other
// models with their own keys and gain no size or LTE (DOS/Rate#3026).
const SAMSUNG_WATCH_RE = /^\s*samsung\s+galaxy\s+watch\s?\d{1,2}(?![\p{L}\d])/iu;
const SAMSUNG_OTHER_LINE_RE = /(?<![\p{L}\d])(?:classic|fe|pro|ultra)(?![\p{L}\d])/iu;
// Every Samsung watch has Wi-Fi, so it says nothing about the radio: only Bluetooth, BT and GPS
// name the base (Bluetooth) model.
const BLUETOOTH_RE = /(?<![\p{L}\d])(?:bluetooth|bt|gps)(?![\p{L}\d])/iu;
// One case size or a list of sizes ("44mm", "40/44mm", "40 & 44mm", "40 và 44mm").
const SAMSUNG_SIZE_RE =
  /(?<![\p{L}\d])(?<!\d[.,])(\d{2}(?:\s*(?:\/|&|,|\+|-|và|va|hoặc|hoac|or|and)\s*\d{2})*)\s?mm(?![\p{L}\d])/giu;
const SAMSUNG_CASE_SIZES: ReadonlySet<number> = new Set([40, 44]);

export interface SamsungWatchVariant {
  /** Case sizes in mm the name states (only the 40 and 44 mm cases Samsung sells). */
  readonly sizes: ReadonlySet<number>;
  /** True when the name offers LTE, 4G, eSIM or cellular and names no Bluetooth, GPS or Wi-Fi. */
  readonly lte: boolean;
}

/**
 * The case size and connectivity a Samsung Galaxy Watch name states (DOS/Rate#3026). A name that
 * lists both sizes ("40/44mm") or both radios ("Bluetooth/LTE") offers both options: it states
 * no single size and is not an LTE-only watch. Bluetooth is the base connectivity.
 */
export function readSamsungWatchVariant(name: string): SamsungWatchVariant {
  const text = String(name ?? '')
    .normalize('NFC')
    .slice(0, 1000);
  const sizes = new Set<number>();
  for (const match of text.matchAll(SAMSUNG_SIZE_RE)) {
    for (const digits of match[1]!.match(/\d{2}/g) ?? []) {
      const size = Number(digits);
      if (SAMSUNG_CASE_SIZES.has(size)) sizes.add(size);
    }
  }
  return { sizes, lte: CELLULAR_RE.test(text) && !BLUETOOTH_RE.test(text) };
}

// Huawei Watch 5 (DOS/Rate#3498): two case sizes and a steel or titanium case, sold at 6.59M to
// 11.77M under one key. The material counts only beside a case word ("viền thép", "khung thép
// 904L", "viền Titanium"), never as a strap ("dây thép 904L", "dây Composite").
// One case size or a list of sizes ("46mm", "42/46mm", "42 & 46mm").
const HUAWEI_SIZE_RE =
  /(?<![\p{L}\d])(?<!\d[.,])(\d{2}(?:\s*(?:\/|&|,|\+|-|và|va|hoặc|hoac|or|and)\s*\d{2})*)\s?mm(?![\p{L}\d])/giu;
const HUAWEI_STEEL_RE =
  /(?<![\p{L}\d])(?:(?:viền|vien|vỏ|vo|khung)\s{0,2}(?:thép|thep|stainless))(?![\p{L}\d])/iu;
const HUAWEI_TITANIUM_RE =
  /(?<![\p{L}\d])(?:viền|vien|vỏ|vo|khung)\s{0,2}(?:titan|titanium)(?![\p{L}\d])/iu;

/** The case size in mm of the Huawei Watch 5 seed and so of its base key. */
export const HUAWEI_WATCH_5_BASE_SIZE = 46;

export interface HuaweiWatchVariant {
  /** Case sizes in mm the name states (42 or 46). */
  readonly sizes: ReadonlySet<number>;
  /** The case material the name states beside a case word, or null. */
  readonly material: 'steel' | 'titanium' | null;
}

/** The case size and material a Huawei Watch 5 name states (DOS/Rate#3498). */
export function readHuaweiWatchVariant(name: string): HuaweiWatchVariant {
  const text = String(name ?? '')
    .normalize('NFC')
    .slice(0, 1000);
  const sizes = new Set<number>();
  for (const match of text.matchAll(HUAWEI_SIZE_RE)) {
    for (const digits of match[1]!.match(/\d{2}/g) ?? []) {
      const size = Number(digits);
      if (size === 42 || size === 46) sizes.add(size);
    }
  }
  const steel = HUAWEI_STEEL_RE.test(text);
  const titanium = HUAWEI_TITANIUM_RE.test(text);
  // Both words name no single case.
  return { sizes, material: steel === titanium ? null : steel ? 'steel' : 'titanium' };
}

/** True for a Huawei Watch 5 name (not GT, Fit, Ultimate or another generation). */
export function isHuaweiWatch5(name: string): boolean {
  return /^\s*huawei\s+watch\s?5(?![\p{L}\d])/iu.test(String(name ?? '').slice(0, 1000));
}

// A MacBook Pro with a Pro or Max chip comes with several CPU and GPU core counts and RAM sizes
// under one chip name (DOS/Rate#3498): 15 or 18 CPU cores, 16 or 20 GPU cores, 24 or 48 GB. Only
// a configuration that differs from the line's base is keyed apart (MACBOOK_PRO_BASE_CONFIGS):
// most shops omit the cores, and the base master must keep them.
const MAC_CPU_RE = /(?<![\p{L}\d])(\d{1,2})[\s-]{0,2}(?:core[\s-]{0,2})?cpu(?![\p{L}\d])/iu;
const MAC_GPU_RE = /(?<![\p{L}\d])(\d{2})[\s-]{0,2}(?:core[\s-]{0,2})?gpu(?![\p{L}\d])/iu;
const MAC_RAM_RE = /(?<![\p{L}\d.,])(8|16|18|24|32|36|48|64|96|128|192)\s?gb(?![\p{L}\d])/giu;
const MAC_PRO_CHIP_RE = /(?<![\p{L}\d])m\d{1,2}\s?(?:pro|max)(?![\p{L}\d])/iu;

export interface MacbookProConfig {
  readonly cpu: number | null;
  readonly gpu: number | null;
  /** The RAM in GB, or null when the name states none or lists more than one size. */
  readonly ram: number | null;
}

/** True for a MacBook Pro name with an M-series Pro or Max chip. */
export function isMacbookProWithProChip(name: string): boolean {
  const text = String(name ?? '').slice(0, 1000);
  return /(?<![\p{L}\d])macbook\s+pro(?![\p{L}\d])/iu.test(text) && MAC_PRO_CHIP_RE.test(text);
}

/** The CPU and GPU core counts and RAM a MacBook Pro name states (DOS/Rate#3498). */
export function readMacbookProConfig(name: string): MacbookProConfig {
  const text = String(name ?? '')
    .normalize('NFC')
    .slice(0, 1000);
  const rams = new Set<number>();
  for (const match of text.matchAll(MAC_RAM_RE)) rams.add(Number(match[1]));
  const cpu = MAC_CPU_RE.exec(text)?.[1];
  const gpu = MAC_GPU_RE.exec(text)?.[1];
  return {
    cpu: cpu ? Number(cpu) : null,
    gpu: gpu ? Number(gpu) : null,
    ram: rams.size === 1 ? [...rams][0]! : null,
  };
}

/**
 * The base configuration of each MacBook Pro line with a Pro or Max chip, as Apple sells it:
 * `<chip> <size>` to CPU cores, GPU cores and RAM in GB (DOS/Rate#3498). The one place to add a
 * line; a chip that is not here gets no qualifier and no conflict from unstated facts.
 */
export const MACBOOK_PRO_BASE_CONFIGS: Readonly<
  Record<string, { readonly cpu: number | null; readonly gpu: number | null; readonly ram: number }>
> = {
  'm5 pro 14': { cpu: 15, gpu: 16, ram: 24 },
  'm5 pro 16': { cpu: 18, gpu: 20, ram: 24 },
  'm5 max 14': { cpu: 18, gpu: 32, ram: 36 },
  'm5 max 16': { cpu: 18, gpu: 32, ram: 36 },
  // M1 to M4 (DOS/Rate#3617): the starting memory of each chip, from Apple's tech specs
  // (support.apple.com/en-us/111902, 111901, 111340, 111838, 117736, 117737, 121553, 121554).
  // The core counts stay null: those pages list several CPU and GPU options per chip without
  // saying which one is the entry, so only the RAM, which they do state, is compared.
  'm1 pro 14': { cpu: null, gpu: null, ram: 16 },
  'm1 pro 16': { cpu: null, gpu: null, ram: 16 },
  'm1 max 14': { cpu: null, gpu: null, ram: 32 },
  'm1 max 16': { cpu: null, gpu: null, ram: 32 },
  'm2 pro 14': { cpu: null, gpu: null, ram: 16 },
  'm2 pro 16': { cpu: null, gpu: null, ram: 16 },
  'm2 max 14': { cpu: null, gpu: null, ram: 32 },
  'm2 max 16': { cpu: null, gpu: null, ram: 32 },
  'm3 pro 14': { cpu: null, gpu: null, ram: 18 },
  'm3 pro 16': { cpu: null, gpu: null, ram: 18 },
  'm3 max 14': { cpu: null, gpu: null, ram: 36 },
  'm3 max 16': { cpu: null, gpu: null, ram: 36 },
  'm4 pro 14': { cpu: null, gpu: null, ram: 24 },
  'm4 pro 16': { cpu: null, gpu: null, ram: 24 },
  'm4 max 14': { cpu: null, gpu: null, ram: 36 },
  'm4 max 16': { cpu: null, gpu: null, ram: 36 },
};

const MAC_LINE_SIZE_RE = /(?<![\p{L}\d.,/])(14|16)(?![\p{L}\d]|[\s-]{0,2}(?:cpu|gpu|gb|tb|core))/iu;
const MAC_LINE_CHIP_RE = /(?<![\p{L}\d])(m\d{1,2})\s?(pro|max)(?![\p{L}\d])/iu;

/** The `<chip> <size>` line of a MacBook Pro name (`m5 pro 14`), or null when it names none. */
export function macbookProLine(name: string): string | null {
  const text = String(name ?? '').slice(0, 1000);
  const chip = MAC_LINE_CHIP_RE.exec(text);
  const size = MAC_LINE_SIZE_RE.exec(text);
  return chip && size ? `${chip[1]!.toLowerCase()} ${chip[2]!.toLowerCase()} ${size[1]}` : null;
}

/**
 * The facts a name states about its configuration that differ from the line's base, as
 * `{ cpu?, gpu?, ram? }`. A fact the name omits is the base one; RAM decides on its own, so
 * "M5 Pro 14 48GB" is qualified without cores. Empty for a base configuration and for a line
 * that is not in the table (DOS/Rate#3498). `line` overrides the line read from the name (the
 * normalizer passes the one its model names).
 */
export function macbookProDeviations(
  name: string,
  line: string | null = macbookProLine(name)
): Partial<MacbookProConfig> {
  const base = MACBOOK_PRO_BASE_CONFIGS[line ?? ''];
  if (!base) return {};
  const config = readMacbookProConfig(name);
  const deviations: { cpu?: number; gpu?: number; ram?: number } = {};
  for (const fact of ['cpu', 'gpu', 'ram'] as const) {
    const stated = config[fact];
    // A fact the table leaves null is not compared (core counts of the older lines).
    if (stated !== null && base[fact] !== null && stated !== base[fact]) deviations[fact] = stated;
  }
  return deviations;
}

// RAM sizes a laptop is sold with. Storage sizes (128GB and up) overlap the top of the list, so
// a bare "512GB" is never a RAM: a name states its RAM with the word RAM or DDR, or as the first
// number of a RAM/storage pair (DOS/Rate#3608).
export const LAPTOP_RAM_SIZES: readonly number[] = [4, 8, 12, 16, 18, 24, 32, 36, 48, 64, 96, 128];
const LAPTOP_RAM_WORD_RES: readonly RegExp[] = [
  /(?<![\p{L}\d.,])(\d{1,3})\s?gb\s*(?:lp)?(?:ddr\w*\s*)?ram(?![\p{L}\d])/giu,
  /(?<![\p{L}\d])ram\s*(?:[:-]\s*)?(?:(?:lp)?ddr\w*\s*)?(?:\d{3,4}\s?mhz\s*)?(\d{1,3})\s?gb(?![\p{L}\d])/giu,
  /(?<![\p{L}\d])(?:lp)?ddr\d\w*\s*(?:\d{3,5}\s?mhz\s*)?(\d{1,3})\s?gb(?![\p{L}\d])/giu,
  // "16GB DDR5": the capacity first. GDDR (video memory) has its G before the D, so it never matches.
  /(?<![\p{L}\d.,])(\d{1,3})\s?gb\s*(?:lp)?ddr\d\w*(?![\p{L}\d])/giu,
];
// The storage after the separator is a lookahead, so it can also start the next pair:
// "32GB/16GB/512GB" holds two RAM-looking sizes, and a name with two RAMs states none.
const MACBOOK_RAM_SPACED_PAIR_RE =
  /(?<![\p{L}\d.,])(\d{1,3})\s?gb\s*[|,-]?\s+(?=(\d{1,4})\s?(gb|tb)(?![\p{L}\d]))/giu;
const LAPTOP_RAM_PAIR_RE =
  /(?<![\p{L}\d.,])(\d{1,3})\s?gb\s?[/+]\s?(?=(\d{1,4})\s?(gb|tb)(?![\p{L}\d]))/giu;

/**
 * The RAM in GB a laptop name states, or null when it states none or more than one size
 * (DOS/Rate#3608). Only a RAM word, a DDR word or a RAM/storage pair ("16GB/512GB") counts.
 */
export function readLaptopRam(name: string): number | null {
  const text = String(name ?? '')
    .normalize('NFC')
    .slice(0, 1000);
  const rams = new Set<number>();
  for (const re of LAPTOP_RAM_WORD_RES) {
    for (const m of text.matchAll(re)) {
      const value = Number(m[1]);
      if (LAPTOP_RAM_SIZES.includes(value)) rams.add(value);
    }
  }
  for (const m of text.matchAll(LAPTOP_RAM_PAIR_RE)) {
    const value = Number(m[1]);
    const storageGb = Number(m[2]) * (m[3]!.toLowerCase() === 'tb' ? 1024 : 1);
    if (LAPTOP_RAM_SIZES.includes(value) && storageGb >= 64 && storageGb > value) {
      rams.add(value);
      // "32GB/16GB/512GB": another RAM-looking size chained before the pair, so the name does not
      // say which is the RAM (RS edge case of DOS/Rate#3608).
      const before = /(\d{1,3})\s?gb\s?[/+]\s?$/iu.exec(text.slice(0, m.index));
      if (before && LAPTOP_RAM_SIZES.includes(Number(before[1]))) rams.add(Number(before[1]));
    }
  }
  // A MacBook has no separate video memory to mistake for RAM, so its pair may be spaced:
  // "24GB 1TB", "16GB | 512GB".
  if (/(?<![\p{L}\d])macbook(?![\p{L}\d])/iu.test(text)) {
    for (const m of text.matchAll(MACBOOK_RAM_SPACED_PAIR_RE)) {
      const value = Number(m[1]);
      const storageGb = Number(m[2]) * (m[3]!.toLowerCase() === 'tb' ? 1024 : 1);
      if (LAPTOP_RAM_SIZES.includes(value) && storageGb >= 64 && storageGb > value) {
        rams.add(value);
        // "16GB 24GB 512GB": a RAM-looking size chained before the pair, as in the slash form.
        const before = /(\d{1,3})\s?gb\s*[|,-]?\s+$/iu.exec(text.slice(0, m.index));
        if (before && LAPTOP_RAM_SIZES.includes(Number(before[1]))) rams.add(Number(before[1]));
      }
    }
  }
  return rams.size === 1 ? [...rams][0]! : null;
}

const MACBOOK_BASE_RE =
  /(?<![\p{L}\d])macbook\s+(air|pro)\s+m(\d{1,2})(?![\p{L}\d])(?!\s?(?:pro|max|ultra))/iu;

/**
 * The RAM sizes in GB under which a base-chip MacBook (Air, Pro without a Pro or Max chip in its
 * name, or the Neo) keeps its base key, or an empty list for any other name (DOS/Rate#3608). Shops
 * write the RAM or leave it out, so "Air M4 16GB/256GB" and "Air M4 256GB" are one master. A Pro
 * title of the first generations may omit its chip ("MacBook Pro M3 14 18GB" is an M3 Pro), so
 * their Pro RAM sizes stay on the base key too.
 */
export function macbookBaseRams(name: string): readonly number[] {
  const text = String(name ?? '').slice(0, 1000);
  if (/(?<![\p{L}\d])macbook\s+neo(?![\p{L}\d])/iu.test(text)) return [8];
  const m = MACBOOK_BASE_RE.exec(text);
  if (!m) return [];
  const generation = Number(m[2]);
  // The M3 Air shipped with 8GB, then 16GB from late 2024: both stay on the base key.
  if (m[1]!.toLowerCase() === 'air')
    return generation <= 2 ? [8] : generation === 3 ? [8, 16] : [16];
  return generation <= 3 ? [8, 16, 18] : [16];
}

/** True when the text names another Galaxy Watch line (Classic, FE, Pro, Ultra). */
export function namesSamsungOtherWatchLine(text: string): boolean {
  return SAMSUNG_OTHER_LINE_RE.test(String(text ?? '').slice(0, 1000));
}

/** True for a numbered Samsung Galaxy Watch name (not Ultra, Classic, FE or Pro). */
export function isSamsungNumberedWatch(name: string): boolean {
  const text = String(name ?? '')
    .normalize('NFC')
    .slice(0, 1000);
  return SAMSUNG_WATCH_RE.test(text) && !SAMSUNG_OTHER_LINE_RE.test(text);
}

/**
 * A Samsung watch name with the case size and LTE its row's key states. The two surviving masters
 * of DOS/Rate#3026 keep an unsized name ("Samsung Galaxy Watch9") under a sized key
 * (`samsung:galaxy-watch9-40mm`): the size rule reads the key, so a 44 mm title does not link into
 * the 40 mm master. A name or key that states nothing is returned as it is.
 */
export function withSamsungKeyVariant(name: string, key: string | null | undefined): string {
  const match = /^samsung:galaxy-watch\d{1,2}-(40|44)mm(-lte)?(?::|$)/iu.exec(String(key ?? ''));
  return match ? `${name} ${match[1]}mm${match[2] ? ' LTE' : ''}` : name;
}
function ceramicCase(text: string): boolean {
  const series = WATCH_SERIES_RE.exec(text);
  if (!series || Number(series[1]) < FIRST_CERAMIC_SERIES) return false;
  // A titanium or aluminium word beside it states the case: a "ceramic back" is a spec phrase.
  if (TITANIUM_RE.test(text) || ALUMINIUM_RE.test(text)) return false;
  return CERAMIC_RE.test(text.replace(CERAMIC_NOT_CASE_RE, ' '));
}

/**
 * True when the text names a ceramic Apple Watch case (DOS/Rate#3100): on a Series 12 or later,
 * with no titanium or aluminium word, and not as "Ceramic Shield" glass, a back, a coating or an
 * accessory. Anything else keeps the key it had before.
 */
export function namesCeramicCase(text: string): boolean {
  return ceramicCase(foldLookalikes(String(text ?? '')).normalize('NFC'));
}

// A titanium CASE phrase in Vietnamese ("viền Titan", "vỏ titanium", "khung titan"). Beside a GPS
// word a bare "Titan" is often a band ("dây Milan Titan"), and a trailing "Titanium Case" is a
// size or option list ("45mm Sport Band, 46mm Titanium Case"), so only a case word before the
// material counts there (DOS/Rate#3490).
const TITANIUM_CASE_RE =
  /(?<![\p{L}\d])(?:viền|vien|vỏ|vo|khung)\s{0,2}(?:titan|titanium)(?![\p{L}\d])/iu;

/**
 * True for a titanium case beside "GPS + Cellular": a cellular word, a titanium case phrase and no
 * aluminium word. The material word wins over the GPS word (DOS/Rate#3490).
 */
export function namesTitaniumCaseBesideGps(text: string): boolean {
  const value = String(text ?? '');
  return CELLULAR_RE.test(value) && TITANIUM_CASE_RE.test(value) && !ALUMINIUM_RE.test(value);
}

/** True when the text names a titanium case. */
export function namesTitaniumCase(text: string): boolean {
  return TITANIUM_RE.test(String(text ?? ''));
}

/** Two packs within this ratio are one pack with a rounded label (800 g and 850 g). */
const PACK_LABEL_TOLERANCE = 0.08;

/**
 * The tin count a name states (2 to 99), or 1 when it states none. Known limit (DOS/Rate#2543,
 * pinned by a test): a bare stage number before a container word ("Friso Gold 3 lon 800g") reads
 * as 3 tins, so that title does not fuzzy-link to the same product listed as "Friso Gold 3 800g".
 * That only splits a master, which is the safe failure; a later fix must change the test too.
 */
function readPackCount(text: string): number {
  for (const re of PACK_COUNT_RES) {
    const count = Number(re.exec(text)?.[1]);
    if (Number.isInteger(count) && count >= 2) return count;
  }
  return 1;
}

/** Reads the variant facts a name states. A fact the name leaves out is absent, not guessed. */
export function readVariantAttributes(name: string): VariantAttributes {
  const text = foldLookalikes(String(name ?? '')).normalize('NFC');
  const packs = new Set<number>();
  for (const match of text.matchAll(PACK_RE)) {
    const value = Number(match[1]!.replace(',', '.'));
    const rawUnit = match[2]!.toLowerCase();
    const unit = rawUnit === 'gram' || rawUnit === 'gam' || rawUnit === 'gr' ? 'g' : rawUnit;
    // "5G" is a network, not 5 g.
    if (!Number.isFinite(value) || value <= 0 || (unit === 'g' && value < 10)) continue;
    packs.add(Math.round(unit === 'kg' || unit === 'l' ? value * 1000 : value));
  }
  const stageMatch = STAGE_RE.exec(text);
  // "GPS + Cellular" offers both radios: it states no connectivity (DOS/Rate#1422). A case that
  // only comes with cellular (ceramic, titanium) is not a radio option: the material word wins
  // over the GPS word (DOS/Rate#3490), and then the watch is cellular.
  const gps = GPS_RE.test(text);
  const cellularWord = CELLULAR_RE.test(text);
  const titanium = TITANIUM_RE.test(text);
  const ceramic = ceramicCase(text);
  const titaniumCase = gps ? namesTitaniumCaseBesideGps(text) : cellularWord && titanium;
  let material: VariantAttributes['material'] = null;
  if (ceramic) material = 'ceramic';
  else if (titaniumCase) material = 'titanium';
  const cellular = (cellularWord && !gps) || (gps && material !== null && cellularWord);
  return {
    packs,
    packCount: readPackCount(text),
    stage: stageMatch ? (stageMatch[1] ?? stageMatch[2] ?? null) : null,
    connectivity: cellular ? 'cellular' : null,
    material,
  };
}

function samePack(a: number, b: number): boolean {
  return Math.abs(a - b) / Math.max(a, b) <= PACK_LABEL_TOLERANCE;
}

// Action Cam combo and Camera Body-vs-Kit guards (DOS/Rate#4531).
// Action cams (DJI Osmo Action/Pocket/Nano/360, GoPro Hero, Insta360) sell a Standard Combo (also
// written bare, without "Combo") alongside pricier Adventure, Creator, Essential, Vlog, Travel,
// Diving, or bare "<model> Combo" bundles. Interchangeable-lens cameras sell Body-only alongside
// Kit / lens-focal-length bundles (24-50mm, 24-105mm, 18-45mm, 16-50mm, etc.).
const ACTION_CAM_NAME_RE =
  /(?<![\p{L}\d])(?:dji|osmo|gopro|hero[\s-]?\d|insta360|action[\s-]?\d|pocket[\s-]?\d|action[\s-]?cam(?:era)?|camera[\s-]+(?:hành[\s-]+động|hanh[\s-]+dong|thể[\s-]+thao|the[\s-]+thao)|máy[\s-]+quay[\s-]+(?:hành[\s-]+động|hanh[\s-]+dong|360))(?![\p{L}\d])/iu;
const ACTION_CAM_GIFT_SUFFIX_RE =
  /(?<!\s)\s+(?:tặng|tang|quà\s{1,2}tặng|qua\s{1,2}tang)(?![\p{L}\d])/iu;
const ACTION_CAM_STANDARD_RE =
  /(?<![\p{L}\d])(?:standard|tiêu\s+chuẩn|tieu\s+chuan)(?![\p{L}\d])/iu;
const ACTION_CAM_BARE_COMBO_RE = /(?<![\p{L}\d])(?:combo|bundle)(?![\p{L}\d])/iu;
const ACTION_CAM_NAMED_COMBO_RES: ReadonlyArray<readonly [string, RegExp]> = [
  ['adventure', /(?<![\p{L}\d])adventure(?![\p{L}\d])/iu],
  ['creator', /(?<![\p{L}\d])creator(?![\p{L}\d])/iu],
  ['essential', /(?<![\p{L}\d])essential(?![\p{L}\d])/iu],
  ['vlog', /(?<![\p{L}\d])vlog(?:ging)?[\s-]+(?:combo|bundle|kit|edition)(?![\p{L}\d])/iu],
  ['travel', /(?<![\p{L}\d])travel[\s-]+(?:combo|bundle|kit|edition)(?![\p{L}\d])/iu],
  ['diving', /(?<![\p{L}\d])(?:diving|dive)[\s-]+(?:combo|bundle|kit|edition)(?![\p{L}\d])/iu],
  ['power', /(?<![\p{L}\d])power[\s-]+(?:combo|bundle|kit)(?![\p{L}\d])/iu],
  ['dual-screen', /(?<![\p{L}\d])dual[\s-]+screen(?![\p{L}\d])/iu],
  ['retro-bundle', /(?<![\p{L}\d])retro[\s-]+(?:bundle|combo|kit)(?![\p{L}\d])/iu],
  [
    'motorcycle',
    /(?<![\p{L}\d])(?:motorcycling|motorcycle|moto)[\s-]+(?:combo|bundle|kit|edition)(?![\p{L}\d])/iu,
  ],
  ['cycling', /(?<![\p{L}\d])(?:cycling|biking)[\s-]+(?:combo|bundle|kit|edition)(?![\p{L}\d])/iu],
  ['skiing', /(?<![\p{L}\d])(?:skiing|ski|snow)[\s-]+(?:combo|bundle|kit|edition)(?![\p{L}\d])/iu],
  [
    'surfing',
    /(?<![\p{L}\d])(?:surfing|surf|water)[\s-]+(?:combo|bundle|kit|edition)(?![\p{L}\d])/iu,
  ],
  ['hiking', /(?<![\p{L}\d])hiking[\s-]+(?:combo|bundle|kit|edition)(?![\p{L}\d])/iu],
  ['get-set', /(?<![\p{L}\d])get[\s-]+set[\s-]+(?:combo|bundle|kit)(?![\p{L}\d])/iu],
];

// Negated lens phrases ("không kèm ống kính", "without lens", "no lens") and lens-mount specs
// ("ngàm ống kính RF", "lens mount") indicate body-only, not a kit bundle.
const CAMERA_NO_LENS_RE =
  /(?<![\p{L}\d])(?:(?:không|khong|chưa|chua|without|no)\s{1,3}(?:bao\s{1,3}gồm\s{1,3}|bao\s{1,3}gom\s{1,3}|kèm\s{1,3}|kem\s{1,3})?(?:ống\s{1,3}kính|ong\s{1,3}kinh|lens)|(?:ngàm|ngam|mount)\s{1,3}(?:ống\s{1,3}kính|ong\s{1,3}kinh|lens)|(?:ống\s{1,3}kính|ong\s{1,3}kinh|lens)\s{1,3}mount)(?![\p{L}\d])/giu;
const CAMERA_FIXED_LENS_RE =
  /(?<![\p{L}\d])(?:zv-?1(?:[fm]\d?|[\s-]?(?:ii|mark\s*ii))?|rx100(?:m\d|[a-z]{1,2})?|rx1r(?:m\d|[a-z]{1,2})?|x100[a-z0-9]*|powershot|coolpix|instax|ricoh\s{1,2}gr[a-z0-9]*|leica\s{1,2}q\d[a-z0-9]*)(?![\p{L}\d])/iu;
const CAMERA_EXPLICIT_KIT_RE = /(?<![\p{L}\d])kit(?![\p{L}\d])/iu;
const CAMERA_KIT_KEYWORD_RE =
  /(?<![\p{L}\d])(?:kit|(?:kèm|kem)\s{1,3}(?:ống\s{1,3}kính|ong\s{1,3}kinh|lens)|ống\s{1,3}kính|ong\s{1,3}kinh|lens)(?![\p{L}\d])/iu;
const CAMERA_ZOOM_FOCAL_RE = /(?<![\p{L}\d.,])(\d{1,3})\s*-\s*(\d{2,3})\s*mm(?![\p{L}\d])/giu;
const CAMERA_PRIME_KIT_FOCAL_RE =
  /(?<![\p{L}\d])(?:kit|lens|ống\s{1,3}kính|ong\s{1,3}kinh|rf-?s?|ef-?m?|fe|xf|xc|nikkor\s{1,2}z)\s{1,3}(?:[a-z0-9-]{1,12}\s{1,2}){0,2}(\d{2,3})\s*mm(?![\p{L}\d])/giu;

/** True when the camera name identifies an action cam or pocket/360 cam (DOS/Rate#4531). */
export function isActionCamName(name: string): boolean {
  const text = foldLookalikes(String(name ?? ''))
    .normalize('NFC')
    .slice(0, 1000);
  return ACTION_CAM_NAME_RE.test(text);
}

/**
 * The combo tier an action cam name states (DOS/Rate#4531). Bare titles and "Standard" /
 * "Standard Combo" map to `'standard'`, named bundles map to their canonical name (`'adventure'`,
 * `'creator'`, `'essential'`, `'vlog'`, `'travel'`, `'diving'`, ...), and a bare "Combo" /
 * "Bundle" without "Standard" or a named adjective maps to `'combo'` so it never merges onto a
 * Standard Combo master.
 */
export function readActionCamCombo(name: string): string {
  const raw = foldLookalikes(String(name ?? ''))
    .normalize('NFC')
    .slice(0, 1000);
  const giftCut = raw.search(ACTION_CAM_GIFT_SUFFIX_RE);
  const text = giftCut > 0 ? raw.slice(0, giftCut) : raw;
  const named = new Set<string>();
  for (const [label, re] of ACTION_CAM_NAMED_COMBO_RES) {
    if (re.test(text)) named.add(label);
  }
  const hasStandard = ACTION_CAM_STANDARD_RE.test(text);
  if (named.size === 1 && !hasStandard) return [...named][0]!;
  if (named.size > 1 || (named.size >= 1 && hasStandard)) {
    const all = hasStandard ? ['standard', ...named] : [...named];
    return all.sort().join('+');
  }
  if (hasStandard) return 'standard';
  if (ACTION_CAM_BARE_COMBO_RE.test(text)) return 'combo';
  return 'standard';
}

export interface CameraKitVariant {
  readonly kind: 'body' | 'kit';
  /** Canonical lens focal length(s) (e.g. `24-50mm`, `18-45mm+55-210mm`), or null when omitted. */
  readonly focal: string | null;
}

/**
 * Whether a camera name describes a body-only unit or a lens kit (DOS/Rate#4531). Negated lens
 * phrases ("không kèm ống kính", "without lens") stay body-only; fixed-lens compacts do not treat
 * bare focal-length specs as interchangeable kits unless an explicit kit/lens word is present.
 */
export function readCameraKitVariant(name: string): CameraKitVariant {
  const text = foldLookalikes(String(name ?? ''))
    .normalize('NFC')
    .slice(0, 1000);
  const cleaned = text.replace(CAMERA_NO_LENS_RE, ' ');
  const focals = new Set<string>();
  for (const match of cleaned.matchAll(CAMERA_ZOOM_FOCAL_RE)) {
    const lo = Number(match[1]);
    const hi = Number(match[2]);
    if (lo >= 8 && lo < hi && hi <= 600) {
      focals.add(`${lo}-${hi}mm`);
    }
  }
  if (focals.size === 0) {
    for (const match of cleaned.matchAll(CAMERA_PRIME_KIT_FOCAL_RE)) {
      const mm = Number(match[1]);
      if (mm >= 10 && mm <= 600) {
        focals.add(`${mm}mm`);
      }
    }
  }
  const isFixedLens = CAMERA_FIXED_LENS_RE.test(cleaned);
  const hasKitKeyword = isFixedLens
    ? CAMERA_EXPLICIT_KIT_RE.test(cleaned)
    : CAMERA_KIT_KEYWORD_RE.test(cleaned);
  if (hasKitKeyword || (!isFixedLens && focals.size > 0)) {
    return { kind: 'kit', focal: focals.size > 0 ? [...focals].sort().join('+') : null };
  }
  return { kind: 'body', focal: null };
}

/**
 * The variant facts on which two names of one category disagree. Formula names (mother-baby
 * names with "sữa", "milk" or "formula") disagree on tin count (`Combo 2`, `2 lon`) and on pack size, unless a pack is a label
 * away
 * from the other's, when exactly one states a pack, and on stage, when both state one. Apple Watch names disagree on
 * connectivity and case material when exactly one of them departs from the base. Samsung Galaxy
 * Watch names (Watch6 to Watch9) disagree on connectivity the same way and on case size when both
 * state one. Action cam names (cameras) disagree on combo tier (Standard/bare vs Adventure/Creator/
 * Essential/Vlog/Travel/Diving/bare Combo), and non-action-cam camera names disagree on Body vs
 * Kit/lens focal length (DOS/Rate#4531). Everything else (other watch brands, other categories)
 * keys through its own rules. An empty list means the names may be the same product.
 */
export function conflictingVariantAttributes(
  a: string,
  b: string,
  categorySlug: string | null | undefined
): string[] {
  const conflicts: string[] = [];
  if (categorySlug === 'mother-baby' && FORMULA_RE.test(a) && FORMULA_RE.test(b)) {
    const left = readVariantAttributes(a);
    const right = readVariantAttributes(b);
    if (left.packs.size > 0 && right.packs.size > 0) {
      const shared = [...left.packs].some(l => [...right.packs].some(r => samePack(l, r)));
      if (!shared) conflicts.push('pack');
    } else if (left.packs.size > 0 !== right.packs.size > 0) {
      // A name with no pack may be any tin: it never links into a master that names one, so a
      // crawl that lost the pack makes its own master instead of mixing 380 g into 800 g
      // (DOS/Rate#2543).
      conflicts.push('pack');
    }
    // One tin and a 2-can combo of the same weight are other offers: a combo never links into
    // the single-tin master (DOS/Rate#2543).
    if (left.packCount !== right.packCount) conflicts.push('pack_count');
    if (left.stage !== null && right.stage !== null && left.stage !== right.stage) {
      conflicts.push('stage');
    }
  } else if (categorySlug === 'smartwatches' && APPLE_WATCH_RE.test(a) && APPLE_WATCH_RE.test(b)) {
    const left = readVariantAttributes(a);
    const right = readVariantAttributes(b);
    if (left.connectivity !== right.connectivity) conflicts.push('connectivity');
    if (left.material !== right.material) conflicts.push('material');
  } else if (
    categorySlug === 'smartwatches' &&
    isSamsungNumberedWatch(a) &&
    isSamsungNumberedWatch(b)
  ) {
    const left = readSamsungWatchVariant(a);
    const right = readSamsungWatchVariant(b);
    // A size conflicts only when both names state exactly one and they differ: an unsized
    // title may be either case (DOS/Rate#3026). LTE is a departure from the Bluetooth base.
    if (left.sizes.size === 1 && right.sizes.size === 1) {
      const [l] = left.sizes;
      const [r] = right.sizes;
      if (l !== r) conflicts.push('size');
    }
    if (left.lte !== right.lte) conflicts.push('connectivity');
  }
  if (categorySlug === 'smartwatches' && isHuaweiWatch5(a) && isHuaweiWatch5(b)) {
    const left = readHuaweiWatchVariant(a);
    const right = readHuaweiWatchVariant(b);
    // Like the Samsung size: it conflicts only when both names state exactly one size.
    if (left.sizes.size === 1 && right.sizes.size === 1) {
      const [l] = left.sizes;
      const [r] = right.sizes;
      if (l !== r) conflicts.push('size');
    }
    if (left.material !== null && right.material !== null && left.material !== right.material) {
      conflicts.push('material');
    }
  } else if (
    categorySlug === 'laptops' &&
    isMacbookProWithProChip(a) &&
    isMacbookProWithProChip(b)
  ) {
    const left = macbookProDeviations(a);
    const right = macbookProDeviations(b);
    // An omitted fact is the base one, so "48GB" against no RAM at all conflicts. A line that is
    // not in the table has no deviations and never conflicts.
    for (const fact of ['cpu', 'gpu', 'ram'] as const) {
      if (left[fact] !== right[fact]) conflicts.push(fact);
    }
  } else if (categorySlug === 'laptops') {
    // Another RAM is another SKU at 1.3 to 1.6 times the price (DOS/Rate#3608). Like a watch
    // size, it conflicts only when both names state exactly one RAM: an unstated one may be either.
    const left = readLaptopRam(a);
    const right = readLaptopRam(b);
    if (left !== null && right !== null && left !== right) conflicts.push('ram');
  } else if (categorySlug === 'cameras') {
    const leftAction = isActionCamName(a);
    const rightAction = isActionCamName(b);
    if (leftAction && rightAction) {
      if (readActionCamCombo(a) !== readActionCamCombo(b)) conflicts.push('combo');
    } else if (!leftAction && !rightAction) {
      const left = readCameraKitVariant(a);
      const right = readCameraKitVariant(b);
      if (
        left.kind !== right.kind ||
        (left.kind === 'kit' &&
          left.focal !== null &&
          right.focal !== null &&
          left.focal !== right.focal)
      ) {
        conflicts.push('kit');
      }
    }
  }
  return conflicts;
}

/**
 * True when a laptop model names one factory configuration by its own SKU code ("X1407AA-LY360W"):
 * the code already fixes the RAM, so the key needs no RAM of its own (DOS/Rate#3608). A family
 * code such as "15IAH8" is sold in several RAM sizes and is not one. Also true for an
 * unhyphenated Lenovo SKU ("83Y9003XVN").
 */
export function namesLaptopSkuCode(model: string): boolean {
  return String(model ?? '')
    .split(/\s+/)
    .some(token => {
      if (
        /^(?:(?:core|ryzen|ultra|intel|amd|pentium|celeron|athlon|snapdragon|xeon|threadripper)(?:i[3579]|\d|[-])|[ir][3579]-\d)/i.test(
          token
        )
      ) {
        return false;
      }
      return (
        (/^[a-z0-9]{4,}-[a-z0-9]{3,}$/i.test(token) && /\d/.test(token) && /[a-z]/i.test(token)) ||
        // Acer three-segment factory SKUs ("A715-59G-53RH", "AL16-51P-55N7", "ANV15-51-76B9").
        /^[a-z]{1,4}\d{2,3}-[a-z0-9]{2,4}-[a-z0-9]{3,6}$/i.test(token) ||
        // HP factory configuration SKUs ("14-fr0033TU", "15-fa2731TX").
        /^\d{2}-[a-z]{2}\d{4}[a-z]{2}$/i.test(token) ||
        // Dell Vietnam factory SKUs ("N5I5407W1", "N5I5340W1").
        /^n[357]i[357]\d{3,4}w\d?$/i.test(token) ||
        // An unhyphenated factory SKU: Lenovo "83Y9003XVN", "21KC008PVN", "83Y9003VVN" (two digits,
        // a letter or two, the digits of the build, the letters of the market). A family code such
        // as "15IRH11E" or "15IAH8" has no letters after its last digits.
        /^\d{2}[a-z]{1,2}\d{2,4}[a-z]{2,4}$/i.test(token) ||
        /^\d{2}(?=[a-z0-9]{0,2}[a-z])[a-z0-9]{2}\d{2}[a-z0-9]{2}[a-z]{2}$/i.test(token)
      );
    });
}

/**
 * A laptop model with its stated RAM appended (`... 16GB RAM`), within the 120 characters a model
 * may have (DOS/Rate#3608). The model is already cut to 120: the suffix takes only the room it
 * needs, so a model that fits keeps its whole text and the RAM key differs from the base key by
 * the suffix alone, and two long models that differ only after character 100 stay apart.
 */
export function withLaptopRamSuffix(model: string, ram: number): string {
  const suffix = ` ${ram}GB RAM`;
  return `${model.slice(0, 120 - suffix.length).trim()}${suffix}`;
}
