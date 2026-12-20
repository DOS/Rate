import { splitModelKey } from '@repo/shared-data';
import {
  DUAL_4G_5G_PHONE_ITEM_KEYS,
  extractTvScreenSizeFromModelCode,
  hasOwnProduct5gToken,
  isAirpods4AncTitle,
  resolveRedmiPad2Variant,
  resolveSamsungTabS10FeVariant,
} from './product-normalizer.js';

export interface FuzzyIdentityConflict {
  kind: 'screen_size' | 'capacity_hp' | 'model_code';
  candidateValue: string;
  matchValue: string;
}

const MAX_RAW_INPUT_LENGTH = 16_384;
const MAX_INPUT_LENGTH = 2000;
const MAX_SAFE_ARRAY_ITEMS = 4096;
const MIN_SCREEN_SIZE_INCH = 10;
const MAX_SCREEN_SIZE_INCH = 120;
const SCREEN_SIZE_EPSILON = 0.5;
const MIN_AC_HP = 0.5;
const MAX_AC_HP = 5;
const AC_HP_EPSILON = 0.25;

const UNSAFE_OBJECT_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function denseArrayElements(value: unknown, maxItems = MAX_SAFE_ARRAY_ITEMS): unknown[] {
  if (!Array.isArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, maxItems)
      : 0;
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        out.push(value[i]);
      }
    } catch {
      // Ignore throwing Proxy or index getters.
    }
  }
  return out;
}

function sanitizeInputText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    return '';
  }
  const rawBounded = raw.length > MAX_RAW_INPUT_LENGTH ? raw.slice(0, MAX_RAW_INPUT_LENGTH) : raw;
  const cleaned = rawBounded.replace(/[\t\r\n]+/gu, ' ').replace(/\p{Cc}+/gu, '');
  return cleaned.length > MAX_INPUT_LENGTH ? cleaned.slice(0, MAX_INPUT_LENGTH) : cleaned;
}

function sanitizeOptionalText(raw: unknown): string | undefined {
  const cleaned = sanitizeInputText(raw);
  return cleaned || undefined;
}

function sanitizeCategorySlug(raw: unknown): string | null {
  const cleaned = sanitizeInputText(raw).trim();
  return cleaned || null;
}

const EXPLICIT_INCH_RE =
  /(?<![a-z0-9.])(\d{2,3}(?:\.\d)?)(?:-|\s{0,2})(?:inches|inch|["″]|'')(?![a-z0-9])/i;

const AC_TITLE_KEYWORD_RE =
  /(?<![\p{L}\d])(?:máy[\s-]{0,2}lạnh|may[\s-]{0,2}lanh|(?<!qu[aạ]t[\s-]{1,2})(?:điều[\s-]{0,2}h(?:[oò]a|o[aà])|dieu[\s-]{0,2}hoa)|air[\s-]{0,2}conditioner|split[\s-]{0,2}ac)(?![\p{L}\d])/iu;

const AC_EXPLICIT_HP_RE =
  /(?<![\p{L}\d.])(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}(?:hp|ng[uự]a)(?![\p{L}\d])/giu;

const AC_SLUG_DECIMAL_HP_RE = /(?<![a-z0-9])(10|15|20|25|30)[\s-]?hp(?![a-z0-9])/gi;

const AC_EXPLICIT_BTU_RE =
  /(?<![\p{L}\d.])(\d{1,2}[.,]\d{3}|\d{4,5})\s{0,2}btu(?:\/h)?(?![\p{L}\d])/giu;

const AC_SHORTHAND_BTU_K_RE =
  /(?<![\p{L}\d.-])(?<!(?:giảm|giam|voucher|coupon|tặng|tang|freeship|ship|giá|gia|chỉ|chi|còn|con)\s{1,2})(9|12|18|24)k(?![\p{L}\d])/giu;

const AC_TRAILING_DECIMAL_HP_RE =
  /(?<![\p{L}\d.,])(?<!(?:pm|v|ver|version|gen|bt|bluetooth|usb|wifi|wi-fi|rev|cspf|eer|cop)\s{1,2})([1-3][.,][05])$/iu;

const AC_SHORTHAND_K_TO_HP: ReadonlyMap<string, number> = new Map([
  ['9', 1],
  ['12', 1.5],
  ['18', 2],
  ['24', 2.5],
]);

// Camera context and short camera body code + Mark generation guards (DOS/Rate#4531).
// Activates only for `cameras` (or untyped titles naming a camera) so 2-char body codes like
// `R6`, `R8`, `R5`, `R7`, `A7`, `Z6`, `Z8`, `X4`, `X5` and `Mark II`/`III`/`IV` generations
// block cross-model fuzzy merges without causing false positives on non-camera categories.
const CAMERA_CONTEXT_RE =
  /(?<![\p{L}\d])(?:máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|mirrorless|dslr|action[\s-]{0,2}cam(?:era)?|camera[\s-]{0,2}(?:hành[\s-]{0,2}động|hanh[\s-]{0,2}dong|thể[\s-]{0,2}thao|the[\s-]{0,2}thao|hành[\s-]{0,2}trình|hanh[\s-]{0,2}trinh|kỹ[\s-]{0,2}thuật[\s-]{0,2}số|ky[\s-]{0,2}thuat[\s-]{0,2}so)|máy[\s-]{0,2}quay|may[\s-]{0,2}quay|canon[\s-]{0,2}(?:eos|powershot)|sony[\s-]{0,2}(?:alpha|ilce|zv-[a-z0-9]|fx\d|rx\d|a[179](?:[crs]|[\s-]|$))|nikon[\s-]{0,2}(?:z[\s-]?\d|z[\s-]?fc?|d\d{3}|coolpix)|fujifilm[\s-]{0,2}(?:x-[a-z]\d|x100|gfx)|panasonic[\s-]{0,2}lumix|lumix[\s-]{0,2}(?:s|g|gh|gx)\d|insta360|gopro[\s-]{0,2}hero|dji[\s-]{0,2}osmo[\s-]{0,2}(?:action|pocket|nano|360)|leica[\s-]{0,2}(?:q|m|sl)\d|ricoh[\s-]{0,2}gr)(?![\p{L}\d])/iu;

const CAMERA_GEN_SUFFIX =
  '(?:[\\s_-]+(?:(?:mark|mk)[\\s_-]*(iii|iv|vi|ii|v|[2-6])|(iii|iv|vi|ii|v))|m([2-6])|(iii|iv|ii))?';

const CAMERA_CANON_EOS_R_BARE_RE = /(?<![a-z0-9])eos[\s_-]+r(?![a-z0-9])/gi;
const CAMERA_CANON_EOS_RE = new RegExp(
  `(?<![a-z0-9])eos[\\s_-]+(r(?:100|50|10|5[\\s_-]?c|[135678]|p)|[1-9]\\d{0,3}d[a-z]?|m\\d{1,3})${CAMERA_GEN_SUFFIX}(?![a-z0-9]|[\\s_-]*mm(?![a-z0-9]))`,
  'gi'
);
const CAMERA_CANON_R_SHORT_RE = new RegExp(
  `(?<![a-z0-9])(r(?:100|50|10|5[\\s_-]?c|[135678]))${CAMERA_GEN_SUFFIX}(?![a-z0-9]|[\\s_-]*mm(?![a-z0-9]))`,
  'gi'
);
const CAMERA_CANON_GX_RE = new RegExp(
  `(?<![a-z0-9])(g[13579][\\s_-]?x)${CAMERA_GEN_SUFFIX}(?![a-z0-9])`,
  'gi'
);
const CAMERA_SONY_ILCE_RE =
  /(?<![a-z0-9])ilce[\s_-]?(?:(7[crs]{0,2}|9|1)(?:m([2-6]))?|(6\d{3}))(?![a-z0-9])/gi;
const CAMERA_SONY_ALPHA_RE = new RegExp(
  `(?<![a-z0-9])alpha[\\s_-]+([179][crs]{0,2})${CAMERA_GEN_SUFFIX}(?![a-z0-9])`,
  'gi'
);
const CAMERA_SONY_BODY_RE = new RegExp(
  `(?<![a-z0-9])(a[179][crs]{0,2}|a6\\d{3}|zv[\\s_-]?e?\\d{1,2}f?|fx\\d{1,2}|rx\\d{2,3})${CAMERA_GEN_SUFFIX}(?![a-z0-9])`,
  'gi'
);
const CAMERA_NIKON_Z_RE = new RegExp(
  `(?<![a-z0-9])(z[\\s_-]?(?:50|30|fc?|[356789]))${CAMERA_GEN_SUFFIX}(?![a-z0-9/]|[\\s_-]*mm(?![a-z0-9]))`,
  'gi'
);
const CAMERA_NIKON_D_RE = /(?<![a-z0-9])(d[3578]\d{2,3})(?![a-z0-9])/gi;
const CAMERA_FUJI_RE = new RegExp(
  `(?<![a-z0-9])(x[\\s_-]?[teshm]\\d{1,2}s?|x100(?:vi|v|f|t|s)?|gfx[\\s_-]?\\d{2,3}s?)${CAMERA_GEN_SUFFIX}(?![a-z0-9])`,
  'gi'
);
const CAMERA_INSTA360_EXPLICIT_RE =
  /(?<![a-z0-9])insta360[\s_-]+(?:one[\s_-]+)?(x[2-9]|ace(?:[\s_-]+pro)?(?:[\s_-]+\d)?|go[\s_-]+\d+s?)(?![a-z0-9])/gi;
const CAMERA_INSTA360_X_SHORT_RE =
  /(?<![a-z0-9])(x[3-9])(?![a-z0-9]|[\s_-]*(?:pin|thẻ|the|cục|cuc|sạc|sac|bộ|bo|chiếc|chiec|cái|cai|hộp|hop)(?![\p{L}\d]))/giu;
const CAMERA_DJI_ACTION_RE = /(?<![a-z0-9])action[\s_-]?(\d{1,2}(?:[\s_-]?pro)?)(?![a-z0-9])/gi;
const CAMERA_DJI_POCKET_RE = /(?<![a-z0-9])pocket[\s_-]?(\d{1,2}p?)(?![a-z0-9])/gi;
const CAMERA_GOPRO_HERO_RE = /(?<![a-z0-9])hero[\s_-]?(\d{1,2})(?![a-z0-9])/gi;
const CAMERA_LUMIX_RE = new RegExp(
  `(?<![a-z0-9])lumix[\\s_-]+((?:s|g|gh|gx|tz|lx)\\d{1,2}x?)${CAMERA_GEN_SUFFIX}(x)?(?![a-z0-9])`,
  'gi'
);
const CAMERA_RICOH_GR_RE = /(?<![a-z0-9])gr[\s_-]*(iii|iv|ii|[2-4])(x)?(?![a-z0-9])/gi;
const CAMERA_LEICA_RE = /(?<![a-z0-9])leica[\s_-]+((?:q|m|sl)\d{1,2}[a-z]?)(?![a-z0-9])/gi;

const REGION_SLASH_CODES = new Set([
  'vn/a',
  'll/a',
  'za/a',
  'zp/a',
  'ch/a',
  'hk/a',
  'kh/a',
  'j/a',
  'th/a',
  'sg/a',
  'my/a',
  'id/a',
  'ph/a',
  'kr/a',
  'b/a',
  'hn/a',
]);

const HYPHEN_MARKETING_RE =
  /^(?:wi-?fi-?\d+[a-z]?|[24568]k-?(?:uhd|qhd|fhd|tv)?|hdr-?\d+[a-z]?|(?:full-?)?hd-?(?:480|720|1080|1440|2160)(?:-?[pi])?|\d+-in-\d+|usb-?c|type-?c)$/;

const SKU_PREFIX_RE = /^(?:[a-z]{1,3}|[24]t)$/;
const NUMERIC_SKU_PREFIX_RE = /^[a-z]{2,3}$/;
const NUMERIC_SKU_DIGITS_RE = /^\d{3,6}$/;
const NUMERIC_SKU_YEAR_RE = /^(?:19\d{2}|20[0-3]\d)$/;
const NUMERIC_SKU_VARIANT_RE = /^(?:[a-z]{1,3}|[a-z]{2,3}\d)$/;
const HD_RESOLUTION_DIGITS_RE = /^(?:480|720|1080|1440|2160)$/;
const ASCII_MODEL_CODE_CHARS_RE = /^[a-z0-9.]+$/;

/**
 * 2-3 letter prefixes that commonly appear before `-<digits>` in specs, units, tiers,
 * packaging, or hyphenated model keys (`ram-512`, `ssd-256`, `hdr-400`, `pro-100`,
 * `spf-100`, `so-300`, `oyo-619`) and must never collapse as numeric-body SKU model codes.
 */
const NON_NUMERIC_SKU_PREFIXES = new Set([
  // Hardware specs, storage, memory, display, connectivity, imaging
  'ram',
  'rom',
  'ssd',
  'hdd',
  'ddr',
  'usb',
  'cpu',
  'gpu',
  'bus',
  'dpi',
  'fps',
  'ips',
  'led',
  'lcd',
  'tft',
  'rgb',
  'hdr',
  'uhd',
  'fhd',
  'qhd',
  'cat',
  'gen',
  'ver',
  'rev',
  'bit',
  'iso',
  'din',
  'awg',
  'gan',
  'nfc',
  'sim',
  'lte',
  'amp',
  'aux',
  'cam',
  'mic',
  'win',
  'ios',
  'app',
  'web',
  'doc',
  'net',
  'ip',
  'bt',
  'dp',
  'pd',
  'qc',
  'ups',
  'psu',
  // Measurement units, energy, currency & standards
  'ghz',
  'mhz',
  'khz',
  'hz',
  'mah',
  'wh',
  'kwh',
  'kw',
  'wat',
  'btu',
  'rpm',
  'db',
  'nit',
  'pa',
  'kpa',
  'bar',
  'psi',
  'spf',
  'uv',
  'ph',
  'ppm',
  'gsm',
  'ml',
  'mg',
  'gr',
  'oz',
  'lb',
  'mm',
  'ft',
  'in',
  'hp',
  'cc',
  'va',
  'ah',
  'ma',
  'kv',
  'nm',
  'px',
  'ppi',
  'lm',
  'ms',
  'mp',
  'gb',
  'tb',
  'kb',
  'vnd',
  'usd',
  'eur',
  // Common product tiers, packaging, and generic English words
  'pro',
  'max',
  'min',
  'air',
  'neo',
  'one',
  'duo',
  'tri',
  'eco',
  'bio',
  'raw',
  'new',
  'old',
  'all',
  'top',
  'big',
  'hot',
  'fit',
  'set',
  'box',
  'bag',
  'kit',
  'lot',
  'mix',
  'cap',
  'cup',
  'can',
  'jar',
  'gel',
  'oil',
  'tea',
  'pet',
  'kid',
  'men',
  'man',
  'boy',
  'day',
  'sun',
  'ice',
  'dry',
  'wet',
  'low',
  'mid',
  'red',
  'sky',
  'jet',
  'key',
  'pin',
  'pen',
  'pad',
  'tab',
  'tv',
  'pc',
  'mac',
  'car',
  'van',
  'bed',
  'fan',
  'pan',
  'pot',
  'mug',
  'mat',
  'rug',
  'toy',
  'art',
  'fun',
  'run',
  'gym',
  'use',
  'for',
  'the',
  'and',
  'off',
  'out',
  'non',
  'pre',
  'sub',
  'via',
  'per',
  'num',
  'no',
  'vol',
  'qty',
  'pcs',
  'pkg',
  'ref',
  'sku',
  'cod',
  'age',
  'exp',
  'mfg',
  'std',
  'ext',
  'int',
  'avg',
  'tot',
  // Vietnamese packaging/product words (diacritic-stripped as in model keys) & places
  'so',
  'bo',
  'hop',
  'goi',
  'tui',
  'lon',
  'lo',
  'hu',
  'ong',
  'vi',
  'cai',
  'doi',
  'may',
  'loc',
  'khi',
  'sua',
  'bot',
  'dau',
  'tam',
  'kem',
  'son',
  'noi',
  'bep',
  'den',
  'loa',
  'sac',
  'tai',
  'ban',
  'cho',
  'cua',
  'voi',
  'nam',
  'moi',
  'tra',
  'gao',
  'hat',
  'keo',
  'bia',
  'mau',
  'gia',
  'hcm',
  'hn',
  'dn',
  'vn',
  'oyo',
]);

/**
 * Multi-letter measurement/packaging/currency suffixes that turn `<prefix>-<digits>-<suffix>`
 * into a measurement tuple (`abc-500-ml`, `abc-256-gb`, `abc-5000-mah`, `ups-1000-va`) rather
 * than a variant-suffixed SKU (`rap-3001-w`, `rap-3001-wh`, `rap-3001-bk`, `rap-3001-vn`).
 */
const NUMERIC_SKU_UNIT_SUFFIXES = new Set([
  'gb',
  'tb',
  'mb',
  'kb',
  'ram',
  'rom',
  'hz',
  'khz',
  'mhz',
  'ghz',
  'kw',
  'kwh',
  'mah',
  'ah',
  'kv',
  'ma',
  'va',
  'wat',
  'mm',
  'cm',
  'km',
  'ml',
  'lit',
  'kg',
  'gr',
  'mg',
  'mcg',
  'btu',
  'hp',
  'rpm',
  'db',
  'nit',
  'lm',
  'lux',
  'ms',
  'fps',
  'mp',
  'px',
  'ppi',
  'dpi',
  'nm',
  'in',
  'ft',
  'lb',
  'oz',
  'cc',
  'bar',
  'psi',
  'pa',
  'kpa',
  'm2',
  'm3',
  'ppm',
  'gsm',
  'cal',
  'iu',
  'vnd',
  'usd',
  'eur',
  'pcs',
  'set',
  'bit',
  'can',
  'box',
  'bag',
  'jar',
  'cup',
  'hop',
  'goi',
  'tui',
  'lon',
  'lo',
  'hu',
  'ong',
  'vi',
  'cai',
  'doi',
  'bo',
]);

const NON_MODEL_CODE_PATTERNS: ReadonlyArray<RegExp> = [
  /^\d+(?:gb|tb|mb|kb|ram|rom)$/,
  /^(?:[2-6]g|wifi\d+[a-z]?|bt\d+(?:\.\d+)?|usb\d+(?:\.\d+)?|hdmi\d+(?:\.\d+)?|dp\d+(?:\.\d+)?|pcie\d+(?:\.\d+)?|ddr\d+[a-z]?|lpddr\d+[a-z]?|ufs\d+(?:\.\d+)?|sata\d+|nvme\d+(?:\.\d+)?|cat\d+[a-z]?|ip\d{2}[a-z]?)$/,
  /^(?:[24568]k|hdr\d+[a-z]?|1080p|720p|1440p|2160p|4320p|[23]d)$/,
  /^\d+(?:\.\d+)?(?:hz|khz|mhz|ghz|w|kw|wh|mah|ah|v|kv|a|ma|mm|cm|m|ml|l|kg|gr|g|mg|btu|hp|rpm|db|nits|lm|ms|fps|mp|px|ppi|nm|in|inch|inches|ft|lb|oz|cc|bar|psi|pa|kpa|m2|m3)$/,
  /^\d+(?:st|nd|rd|th|pcs|pack|set|in\d+|x\d+)$/,
  /^x\d+$/,
  /^(?:\d{1,2}bit|gen\d{1,2})$/,
  /^(?:\d+hmo|\d+fl|d3k2|mk\d+|omega\d+|b\d{1,2})$/,
  /^(?:20\d{2}|19\d{2})[a-z]?$/,
];

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 97 && code <= 122;
}

function isAsciiDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

/**
 * Linear-time trim of leading/trailing punctuation/symbols while keeping Unicode letters and
 * digits intact so Vietnamese words with leading diacritics ("Ống-100", "Đen-300") are not
 * truncated into bogus ASCII prefixes.
 */
function trimEdgePunctuation(raw: string): string {
  return raw.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{N}]+$/u, '');
}

function hasLetterAndDigit(token: string): boolean {
  let hasLetter = false;
  let hasDigit = false;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]!;
    if (isAsciiLetter(ch)) hasLetter = true;
    else if (isAsciiDigit(ch)) hasDigit = true;
    if (hasLetter && hasDigit) return true;
  }
  return false;
}

function isPlausibleModelCodeToken(token: string): boolean {
  if (!token || !ASCII_MODEL_CODE_CHARS_RE.test(token) || !hasLetterAndDigit(token)) return false;
  for (const excluded of NON_MODEL_CODE_PATTERNS) {
    if (excluded.test(token)) return false;
  }
  if (token.length >= 4) return true;
  return /^[a-z]\d{2}$/.test(token) || /^[a-z]{2}\d$/.test(token);
}

function pushTokenIfModelCode(token: string, out: string[], seen: Set<string>): void {
  if (!isPlausibleModelCodeToken(token) || seen.has(token)) return;
  seen.add(token);
  out.push(token);
}

function processCleanSegment(segment: string, out: string[], seen: Set<string>): void {
  if (!segment) return;
  if (!segment.includes('-')) {
    pushTokenIfModelCode(segment, out, seen);
    return;
  }
  if (HYPHEN_MARKETING_RE.test(segment)) return;

  const parts = denseArrayElements(segment.split('-'), MAX_SAFE_ARRAY_ITEMS).filter(
    (p): p is string => typeof p === 'string' && p.length > 0
  );
  if (parts.length < 2) {
    pushTokenIfModelCode(parts[0] ?? '', out, seen);
    return;
  }

  // Collapse classic 2-part and variant-suffixed 3+-part SKUs such as "fp-j30e-a",
  // "fp-j30e-bk", "kd-55x80l-vn3", "aqr-ig525em-gb", "wh-1000xm5", "2t-c32bd1x"
  // while keeping multi-word/multi-code strings ("rog-strix-g16", "ux5406aa-su348w") split.
  if (
    SKU_PREFIX_RE.test(parts[0]!) &&
    hasLetterAndDigit(parts[1]!) &&
    parts[1]!.length >= 4 &&
    (parts.length === 2 || parts.slice(2).every(p => p.length <= 4))
  ) {
    pushTokenIfModelCode(`${parts[0]}${parts[1]}`, out, seen);
    return;
  }

  // Collapse 2-part and variant-suffixed 3-part numeric-body SKUs such as "rap-3001",
  // "rap-3001-w", "rap-3001-wh", "rap-3001-vn", "dx-1335", "tn-1010", "hd-3000" (DOS/Rate#3493).
  // Require a 2-3 letter non-generic prefix and 3-6 non-year digits so specs, units,
  // versions, resolutions, and calendar years ("pro-14", "gen-2", "spf-50", "ram-512",
  // "tv-2025", "hd-1080-tv", "abc-500-ml") are never misclassified as model codes.
  if (
    NUMERIC_SKU_PREFIX_RE.test(parts[0]!) &&
    !NON_NUMERIC_SKU_PREFIXES.has(parts[0]!) &&
    NUMERIC_SKU_DIGITS_RE.test(parts[1]!) &&
    !NUMERIC_SKU_YEAR_RE.test(parts[1]!) &&
    !(parts[0] === 'hd' && HD_RESOLUTION_DIGITS_RE.test(parts[1]!)) &&
    (parts.length === 2 ||
      (parts.length === 3 &&
        NUMERIC_SKU_VARIANT_RE.test(parts[2]!) &&
        !NUMERIC_SKU_UNIT_SUFFIXES.has(parts[2]!)))
  ) {
    pushTokenIfModelCode(`${parts[0]}${parts[1]}`, out, seen);
    return;
  }

  for (const part of parts) {
    pushTokenIfModelCode(part, out, seen);
  }
}

export function stripGiftSuffix(rawTitle: string): string {
  const bounded = sanitizeInputText(rawTitle);
  if (!bounded) return '';
  const cut = bounded.search(/(?<!\s)\s+(?:tặng|kèm|quà\s+tặng)(?![\p{L}\d])/iu);
  return cut > 0 ? bounded.slice(0, cut) : bounded;
}

/**
 * Extracts normalized alphanumeric model-code tokens from a product title or model string.
 * Excludes storage capacities, connectivity tags, display resolutions, physical units, nutrition
 * tags, and years.
 */
export function extractModelCodeTokens(text: string): string[] {
  const sanitized = sanitizeInputText(text);
  if (!sanitized) return [];
  const normalized = sanitized.normalize('NFC').toLowerCase();
  const rawTokens = denseArrayElements(normalized.split(/[\s,()[\]{};:+|]+/), MAX_SAFE_ARRAY_ITEMS);
  const out: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawTokens) {
    if (typeof raw !== 'string') continue;
    const clean = trimEdgePunctuation(raw);
    if (!clean) continue;
    if (clean.includes('/')) {
      if (REGION_SLASH_CODES.has(clean)) continue;
      for (const slashPart of denseArrayElements(clean.split('/'), MAX_SAFE_ARRAY_ITEMS)) {
        if (typeof slashPart !== 'string') continue;
        const sub = trimEdgePunctuation(slashPart);
        processCleanSegment(sub, out, seen);
      }
      continue;
    }
    processCleanSegment(clean, out, seen);
  }

  return out;
}

/**
 * Extracts display diagonal size in inches from either an explicit inch annotation
 * (`13 inch`, `15.6"`, `27''`, `55-inch`) or, when `categorySlug` is omitted or `'tvs'`,
 * a TV model code (`UA55M8XHA` -> 55).
 * Explicit inch annotations take precedence so non-TV tokens like `24H2` never override `15.6 inch`.
 */
export function extractExplicitScreenSizeInches(
  text: string,
  options?: { categorySlug?: string | null }
): number | null {
  const sanitized = sanitizeInputText(text);
  if (!sanitized) return null;
  const bounded = sanitized.normalize('NFC');
  const m = bounded.match(EXPLICIT_INCH_RE);
  if (m?.[1]) {
    const parsed = Number.parseFloat(m[1]);
    if (
      Number.isFinite(parsed) &&
      parsed >= MIN_SCREEN_SIZE_INCH &&
      parsed <= MAX_SCREEN_SIZE_INCH
    ) {
      return parsed;
    }
  }
  const rawCategorySlug = isPlainRecord(options) ? ownProp(options, 'categorySlug') : undefined;
  const categorySlug = sanitizeCategorySlug(rawCategorySlug);
  if (!categorySlug || categorySlug === 'tvs') {
    const tvModelInches = extractTvScreenSizeFromModelCode(bounded);
    if (tvModelInches !== null && Number.isFinite(tvModelInches)) {
      return tvModelInches;
    }
  }
  return null;
}

function singleDistinctCapacityHp(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const first = values[0]!;
  for (let i = 1; i < values.length; i += 1) {
    if (Math.abs(values[i]! - first) >= AC_HP_EPSILON) {
      return null;
    }
  }
  return first;
}

function btuToCapacityHp(btu: number): number | null {
  if (!Number.isFinite(btu)) return null;
  if (btu >= 6500 && btu <= 10500) return 1;
  if (btu >= 11000 && btu <= 14500) return 1.5;
  if (btu >= 16000 && btu <= 20500) return 2;
  if (btu >= 21000 && btu <= 26500) return 2.5;
  if (btu >= 27000 && btu <= 32000) return 3;
  if (btu >= 33000 && btu <= 40000) return 4;
  if (btu >= 41000 && btu <= 54000) return 5;
  return null;
}

function extractExplicitAcCapacityHp(
  bounded: string,
  allowSlugDecimalHp = false
): { found: boolean; value: number | null } {
  const hpValues: number[] = [];
  for (const m of bounded.matchAll(AC_EXPLICIT_HP_RE)) {
    const raw = m[1];
    if (!raw) continue;
    const parsed = Number.parseFloat(raw.replace(',', '.'));
    if (Number.isFinite(parsed) && parsed >= MIN_AC_HP && parsed <= MAX_AC_HP) {
      hpValues.push(parsed);
    }
  }
  if (allowSlugDecimalHp) {
    for (const m of bounded.matchAll(AC_SLUG_DECIMAL_HP_RE)) {
      const raw = m[1];
      if (!raw) continue;
      const parsed = Number.parseInt(raw, 10) / 10;
      if (Number.isFinite(parsed) && parsed >= MIN_AC_HP && parsed <= MAX_AC_HP) {
        hpValues.push(parsed);
      }
    }
  }
  if (hpValues.length > 0) {
    return { found: true, value: singleDistinctCapacityHp(hpValues) };
  }

  const btuValues: number[] = [];
  for (const m of bounded.matchAll(AC_EXPLICIT_BTU_RE)) {
    const raw = m[1];
    if (!raw) continue;
    const btu = Number.parseInt(raw.replace(/[.,]/g, ''), 10);
    const hp = btuToCapacityHp(btu);
    if (hp !== null) btuValues.push(hp);
  }
  if (btuValues.length > 0) {
    return { found: true, value: singleDistinctCapacityHp(btuValues) };
  }

  const kValues: number[] = [];
  for (const m of bounded.matchAll(AC_SHORTHAND_BTU_K_RE)) {
    const raw = m[1];
    if (!raw) continue;
    const hp = AC_SHORTHAND_K_TO_HP.get(raw);
    if (hp !== undefined) kValues.push(hp);
  }
  if (kValues.length > 0) {
    return { found: true, value: singleDistinctCapacityHp(kValues) };
  }

  return { found: false, value: null };
}

function extractTrailingDecimalAcCapacityHp(bounded: string): number | null {
  const trimmed = bounded.trim();
  if (!trimmed) return null;
  const m = trimmed.match(AC_TRAILING_DECIMAL_HP_RE);
  if (!m?.[1]) return null;
  const parsed = Number.parseFloat(m[1].replace(',', '.'));
  return Number.isFinite(parsed) && parsed >= MIN_AC_HP && parsed <= MAX_AC_HP ? parsed : null;
}

/**
 * Extracts air-conditioner cooling capacity normalized to HP (e.g. `1.0 HP` / `9000 BTU` / `9K`
 * -> `1`, `1.5 HP` / `12000 BTU` / `12K` -> `1.5`) so Tier 2 fuzzy matching never merges
 * different-capacity models like `Xiaomi Mijia Pro Eco Star 1.0` and `1.5` (DOS/Rate#3493).
 * Only activates for `air-conditioners` or titles that explicitly name an air conditioner.
 */
export function extractAirConditionerCapacityHp(
  text: string,
  options?: { categorySlug?: string | null }
): number | null {
  const sanitized = sanitizeInputText(text);
  if (!sanitized) return null;
  const bounded = sanitized.normalize('NFC');
  const rawCategorySlug = isPlainRecord(options) ? ownProp(options, 'categorySlug') : undefined;
  const categorySlug = sanitizeCategorySlug(rawCategorySlug);
  if (categorySlug !== null && categorySlug !== 'air-conditioners') {
    return null;
  }
  if (categorySlug === null && !AC_TITLE_KEYWORD_RE.test(bounded)) {
    return null;
  }
  const explicit = extractExplicitAcCapacityHp(bounded);
  if (explicit.found) return explicit.value;
  return extractTrailingDecimalAcCapacityHp(bounded);
}

function keyModelSegment(key?: string | null): string {
  const safeKey = sanitizeInputText(key);
  if (!safeKey) return '';
  const parsed = splitModelKey(safeKey);
  const base = parsed ? parsed.itemKey : safeKey;
  const colonIdx = base.indexOf(':');
  if (colonIdx === -1) return base;
  const afterBrand = base.slice(colonIdx + 1);
  const secondColon = afterBrand.indexOf(':');
  return secondColon === -1 ? afterBrand : afterBrand.slice(0, secondColon);
}

function areModelCodesCompatible(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  // Regional letter-only suffix extension (e.g. UA55M8XHA vs UA55M8XHAXXV,
  // 55QNED80 vs 55QNED80TSA, QA55Q60D vs QA55Q60DAKXXV).
  // Require 2..5 trailing letters so distinct 1-letter suffixes (U2724D vs U2724DE) are rejected.
  if (short.length >= 6 && long.startsWith(short)) {
    const suffix = long.slice(short.length);
    if (/^[a-z]{2,5}$/.test(suffix)) return true;
  }
  return false;
}

function alphaSkeleton(code: string): string {
  let out = '';
  let inDigits = false;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]!;
    if (isAsciiDigit(ch)) {
      if (!inDigits) {
        out += '#';
        inDigits = true;
      }
    } else {
      inDigits = false;
      out += ch;
    }
  }
  return out;
}

function digitRuns(code: string): string {
  const runs: string[] = [];
  let cur = '';
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]!;
    if (isAsciiDigit(ch)) {
      cur += ch;
    } else if (cur) {
      runs.push(cur);
      cur = '';
    }
  }
  if (cur) runs.push(cur);
  return runs.join(',');
}

function collectCandidateScreenSize(
  title: string,
  model?: string | null,
  rawTitle?: string | null,
  categorySlug?: string | null
): number | null {
  const opts = { categorySlug };
  const fromTitle = extractExplicitScreenSizeInches(title, opts);
  if (fromTitle !== null) return fromTitle;
  if (model) {
    const fromModel = extractExplicitScreenSizeInches(model, opts);
    if (fromModel !== null) return fromModel;
  }
  if (rawTitle) {
    return extractExplicitScreenSizeInches(stripGiftSuffix(rawTitle), opts);
  }
  return null;
}

function collectMatchScreenSize(
  name?: string | null,
  key?: string | null,
  categorySlug?: string | null
): number | null {
  const opts = { categorySlug };
  const fromName = name ? extractExplicitScreenSizeInches(name, opts) : null;
  if (fromName !== null) return fromName;
  const seg = keyModelSegment(key);
  if (!seg) return null;
  // Check raw hyphenated segment first so codes like `sharp:2t-c32bd1x` stay intact,
  // then fall back to space-separated tokens for keys like `samsung:smart-tv-55-inch-ua55...`.
  return (
    extractExplicitScreenSizeInches(seg, opts) ??
    extractExplicitScreenSizeInches(seg.replaceAll('-', ' '), opts)
  );
}

function collectCandidateAirConditionerCapacityHp(
  title: string,
  model?: string | null,
  rawTitle?: string | null
): number | null {
  const sources = [title, model ?? '', rawTitle ? stripGiftSuffix(rawTitle) : ''];
  for (const src of sources) {
    if (!src) continue;
    const explicit = extractExplicitAcCapacityHp(src.normalize('NFC'));
    if (explicit.found) return explicit.value;
  }
  const fromTitleTrailing = extractTrailingDecimalAcCapacityHp(title.normalize('NFC'));
  if (fromTitleTrailing !== null) return fromTitleTrailing;
  if (model) {
    return extractTrailingDecimalAcCapacityHp(model.normalize('NFC'));
  }
  return null;
}

function collectMatchAirConditionerCapacityHp(
  name?: string | null,
  key?: string | null
): number | null {
  if (name) {
    const explicit = extractExplicitAcCapacityHp(name.normalize('NFC'));
    if (explicit.found) return explicit.value;
  }
  const seg = keyModelSegment(key);
  if (seg) {
    const explicitSeg = extractExplicitAcCapacityHp(seg.normalize('NFC'), true);
    if (explicitSeg.found) return explicitSeg.value;
    const spaced = seg.replaceAll('-', ' ').normalize('NFC');
    const explicitSpaced = extractExplicitAcCapacityHp(spaced, true);
    if (explicitSpaced.found) return explicitSpaced.value;
  }
  if (name) {
    return extractTrailingDecimalAcCapacityHp(name.normalize('NFC'));
  }
  return null;
}

function parseCameraGeneration(...candidates: Array<string | undefined>): number | null {
  for (const raw of candidates) {
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (lower === '2' || lower === 'ii') return 2;
    if (lower === '3' || lower === 'iii') return 3;
    if (lower === '4' || lower === 'iv') return 4;
    if (lower === '5' || lower === 'v') return 5;
    if (lower === '6' || lower === 'vi') return 6;
  }
  return null;
}

function formatCameraIdentity(base: string, gen: number | null, suffix = ''): string {
  const cleanBase = base.toLowerCase().replace(/[\s_-]+/g, '');
  const cleanSuffix = suffix.toLowerCase();
  return gen !== null && gen >= 2
    ? `${cleanBase}-mk${gen}${cleanSuffix}`
    : `${cleanBase}${cleanSuffix}`;
}

/**
 * Extracts canonical camera body identities (including short 2-char body codes such as `R6`, `R8`,
 * `R5`, `R7`, `A7`, `Z6`, `Z8`, `X4`, `X5` and `Mark II`/`III`/`IV` generations) from a camera
 * title or model key segment (DOS/Rate#4531). Returns `null` when no camera model is found or when
 * more than one distinct camera body is named (e.g., compatibility lists like "R5 / R6 / R7").
 */
export function extractCameraModelIdentity(text: string): string | null {
  const sanitized = sanitizeInputText(text);
  if (!sanitized) return null;
  const bounded = sanitized.normalize('NFC');
  const ids = new Set<string>();

  for (const m of bounded.matchAll(CAMERA_CANON_EOS_R_BARE_RE)) {
    if (m[0]) ids.add('eos-r');
  }
  for (const m of bounded.matchAll(CAMERA_CANON_EOS_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(m[1], parseCameraGeneration(m[2], m[3], m[4], m[5])));
  }
  for (const m of bounded.matchAll(CAMERA_CANON_R_SHORT_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(m[1], parseCameraGeneration(m[2], m[3], m[4], m[5])));
  }
  for (const m of bounded.matchAll(CAMERA_CANON_GX_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(m[1], parseCameraGeneration(m[2], m[3], m[4], m[5])));
  }
  for (const m of bounded.matchAll(CAMERA_SONY_ILCE_RE)) {
    if (m[1]) {
      ids.add(formatCameraIdentity(`a${m[1]}`, parseCameraGeneration(m[2])));
    } else if (m[3]) {
      ids.add(formatCameraIdentity(`a${m[3]}`, null));
    }
  }
  for (const m of bounded.matchAll(CAMERA_SONY_ALPHA_RE)) {
    if (m[1]) {
      ids.add(formatCameraIdentity(`a${m[1]}`, parseCameraGeneration(m[2], m[3], m[4], m[5])));
    }
  }
  for (const m of bounded.matchAll(CAMERA_SONY_BODY_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(m[1], parseCameraGeneration(m[2], m[3], m[4], m[5])));
  }
  for (const m of bounded.matchAll(CAMERA_NIKON_Z_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(m[1], parseCameraGeneration(m[2], m[3], m[4], m[5])));
  }
  for (const m of bounded.matchAll(CAMERA_NIKON_D_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(m[1], null));
  }
  for (const m of bounded.matchAll(CAMERA_FUJI_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(m[1], parseCameraGeneration(m[2], m[3], m[4], m[5])));
  }
  for (const m of bounded.matchAll(CAMERA_INSTA360_EXPLICIT_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(m[1], null));
  }
  for (const m of bounded.matchAll(CAMERA_INSTA360_X_SHORT_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(m[1], null));
  }
  for (const m of bounded.matchAll(CAMERA_DJI_ACTION_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(`action${m[1]}`, null));
  }
  for (const m of bounded.matchAll(CAMERA_DJI_POCKET_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(`pocket${m[1]}`, null));
  }
  for (const m of bounded.matchAll(CAMERA_GOPRO_HERO_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(`hero${m[1]}`, null));
  }
  for (const m of bounded.matchAll(CAMERA_LUMIX_RE)) {
    if (m[1]) {
      ids.add(
        formatCameraIdentity(m[1], parseCameraGeneration(m[2], m[3], m[4], m[5]), m[6] ?? '')
      );
    }
  }
  for (const m of bounded.matchAll(CAMERA_RICOH_GR_RE)) {
    if (m[1]) ids.add(formatCameraIdentity('gr', parseCameraGeneration(m[1]), m[2] ?? ''));
  }
  for (const m of bounded.matchAll(CAMERA_LEICA_RE)) {
    if (m[1]) ids.add(formatCameraIdentity(m[1], null));
  }

  return ids.size === 1 ? [...ids][0]! : null;
}

function collectCandidateCameraIdentity(
  title: string,
  model?: string | null,
  rawTitle?: string | null,
  candidateKey?: string | null
): string | null {
  const fromTitle = extractCameraModelIdentity(title);
  if (fromTitle !== null) return fromTitle;
  if (model) {
    const fromModel = extractCameraModelIdentity(model);
    if (fromModel !== null) return fromModel;
  }
  if (rawTitle) {
    const fromRaw = extractCameraModelIdentity(stripGiftSuffix(rawTitle));
    if (fromRaw !== null) return fromRaw;
  }
  const seg = keyModelSegment(candidateKey);
  if (seg) {
    return extractCameraModelIdentity(seg.replaceAll('-', ' '));
  }
  return null;
}

function collectMatchCameraIdentity(name?: string | null, key?: string | null): string | null {
  if (name) {
    const fromName = extractCameraModelIdentity(name);
    if (fromName !== null) return fromName;
  }
  const seg = keyModelSegment(key);
  if (seg) {
    return extractCameraModelIdentity(seg.replaceAll('-', ' '));
  }
  return null;
}

function collectCandidateModelCodes(
  title: string,
  model?: string | null,
  rawTitle?: string | null
): string[] {
  const codes = extractModelCodeTokens(title);
  const seen = new Set(codes);
  if (model) {
    for (const tok of extractModelCodeTokens(model)) {
      if (!seen.has(tok)) {
        seen.add(tok);
        codes.push(tok);
      }
    }
  }
  if (codes.length === 0 && rawTitle) {
    for (const tok of extractModelCodeTokens(stripGiftSuffix(rawTitle))) {
      if (!seen.has(tok)) {
        seen.add(tok);
        codes.push(tok);
      }
    }
  }
  return codes;
}

function collectMatchModelCodes(name?: string | null, key?: string | null): string[] {
  const fromName = name ? extractModelCodeTokens(name) : [];
  if (fromName.length > 0) return fromName;
  const seg = keyModelSegment(key);
  if (!seg) return [];
  return extractModelCodeTokens(seg);
}

const DUAL_4G_5G_MODEL_PATTERNS: ReadonlyArray<{
  baseKey: string;
  pattern: RegExp;
}> = [...DUAL_4G_5G_PHONE_ITEM_KEYS]
  .sort((a, b) => b.length - a.length)
  .map(baseKey => {
    const [, modelSlug = ''] = baseKey.split(':');
    const escapedTokens = modelSlug
      .split('-')
      .filter(Boolean)
      .map(tok => tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const endsWithPro = modelSlug.endsWith('-pro');
    const trailingGuard = endsWithPro
      ? '(?![\\s-]*(?:\\+|(?:plus|max|ultra)(?![\\p{L}\\d])))'
      : '(?![\\s-]*(?:\\+|(?:pro|plus|max|ultra|fe|lite|se)(?![\\p{L}\\d])))';
    return {
      baseKey,
      pattern: new RegExp(
        `(?<![\\p{L}\\d])${escapedTokens.join('[\\s-]+')}${trailingGuard}(?![\\p{L}\\d])`,
        'iu'
      ),
    };
  });

function extractItemKeyFromAnyKey(key?: string | null): string {
  const safeKey = sanitizeOptionalText(key)?.toLowerCase() ?? '';
  if (!safeKey) return '';
  const parsed = splitModelKey(safeKey);
  if (parsed) return parsed.itemKey;
  const parts = safeKey.split(':');
  if (
    parts.length === 2 &&
    /^[a-z0-9-]+$/.test(parts[0] ?? '') &&
    /^[a-z0-9-]+$/.test(parts[1] ?? '')
  ) {
    return `${parts[0]}:${parts[1]}`;
  }
  return '';
}

function resolveAirpods4Variant(
  itemKey: string,
  primaryText: string,
  extraText?: string | null
): 'airpods-4' | 'airpods-4-anc' | null {
  if (itemKey === 'apple:airpods-4') return 'airpods-4';
  if (itemKey === 'apple:airpods-4-anc') return 'airpods-4-anc';
  if (itemKey) return null;
  const combined = [primaryText, extraText ?? ''].filter(Boolean).join(' ');
  if (!combined) return null;
  const isGen4 =
    (/\bair\s{0,2}pods?\s{0,2}(?:gen(?:eration)?\s{0,2})?4(?:[\s-]{0,3}anc)?\b/iu.test(combined) ||
      /\bmxp(?:63|93)(?:[a-z]{1,2}(?:\/a)?)?\b/iu.test(combined)) &&
    !/\bair\s{0,2}pods?\s{0,2}(?:pro|max)\b/iu.test(combined);
  if (!isGen4) return null;
  return isAirpods4AncTitle(combined) ? 'airpods-4-anc' : 'airpods-4';
}

function resolveDual4g5gVariant(
  itemKey: string,
  primaryText: string,
  modelText?: string | null,
  rawText?: string | null
): { baseKey: string; is5g: boolean } | null {
  if (itemKey) {
    if (DUAL_4G_5G_PHONE_ITEM_KEYS.has(itemKey)) {
      return { baseKey: itemKey, is5g: false };
    }
    if (itemKey.endsWith('-5g')) {
      const baseKey = itemKey.slice(0, -3);
      if (DUAL_4G_5G_PHONE_ITEM_KEYS.has(baseKey)) {
        return { baseKey, is5g: true };
      }
    }
    return null;
  }
  const combined = [primaryText, modelText ?? ''].filter(Boolean).join(' ');
  if (!combined) return null;
  for (const { baseKey, pattern } of DUAL_4G_5G_MODEL_PATTERNS) {
    if (pattern.test(combined)) {
      const textFor5g = rawText || primaryText;
      return { baseKey, is5g: hasOwnProduct5gToken(textFor5g) };
    }
  }
  return null;
}

function resolveSplitTabletVariant(
  itemKey: string,
  primaryText: string,
  modelText?: string | null,
  rawText?: string | null
): { family: string; variant: string } | null {
  if (itemKey) {
    if (itemKey === 'samsung:galaxy-tab-s10-fe' || itemKey === 'samsung:galaxy-tab-s10-fe-5g') {
      return { family: 'samsung:galaxy-tab-s10-fe', variant: itemKey };
    }
    if (
      itemKey === 'xiaomi:redmi-pad-2' ||
      itemKey === 'xiaomi:redmi-pad-2-wifi-6gb' ||
      itemKey === 'xiaomi:redmi-pad-2-4g'
    ) {
      return { family: 'xiaomi:redmi-pad-2', variant: itemKey };
    }
    return null;
  }
  const text = rawText || [primaryText, modelText ?? ''].filter(Boolean).join(' ');
  if (!text) return null;
  const tabS10Fe = resolveSamsungTabS10FeVariant(text);
  if (tabS10Fe !== null) {
    return {
      family: 'samsung:galaxy-tab-s10-fe',
      variant: tabS10Fe === '5g' ? 'samsung:galaxy-tab-s10-fe-5g' : 'samsung:galaxy-tab-s10-fe',
    };
  }
  const redmiPad2 = resolveRedmiPad2Variant(text);
  if (redmiPad2 !== null) {
    const variant =
      redmiPad2 === '4g'
        ? 'xiaomi:redmi-pad-2-4g'
        : redmiPad2 === 'wifi-6gb'
          ? 'xiaomi:redmi-pad-2-wifi-6gb'
          : 'xiaomi:redmi-pad-2';
    return { family: 'xiaomi:redmi-pad-2', variant };
  }
  return null;
}

/**
 * Detects whether a Tier 2 fuzzy match candidate provably conflicts on screen size or model code.
 * Returns `null` when either side lacks enough identity tokens or when all tokens are compatible.
 */
export function detectFuzzyIdentityConflict(
  candidate: {
    title: string;
    model?: string | null;
    rawTitle?: string | null;
    categorySlug?: string | null;
    modelKey?: string | null;
  },
  match: { name?: string | null; key?: string | null }
): FuzzyIdentityConflict | null {
  if (!isPlainRecord(candidate) || !isPlainRecord(match)) {
    return null;
  }

  const title = sanitizeInputText(ownProp(candidate, 'title'));
  const model = sanitizeOptionalText(ownProp(candidate, 'model'));
  const rawTitle = sanitizeOptionalText(ownProp(candidate, 'rawTitle'));
  const categorySlug = sanitizeCategorySlug(ownProp(candidate, 'categorySlug'));
  const candidateModelKey = sanitizeOptionalText(ownProp(candidate, 'modelKey'));

  const matchName = sanitizeOptionalText(ownProp(match, 'name'));
  const matchKey = sanitizeOptionalText(ownProp(match, 'key'));

  const candItemKey = extractItemKeyFromAnyKey(candidateModelKey);
  const matchItemKey = extractItemKeyFromAnyKey(matchKey);

  const candAirpods4 = resolveAirpods4Variant(candItemKey, rawTitle ?? title, model);
  const matchAirpods4 = resolveAirpods4Variant(matchItemKey, matchName ?? '');
  if (candAirpods4 !== null && matchAirpods4 !== null && candAirpods4 !== matchAirpods4) {
    return {
      kind: 'model_code',
      candidateValue: candAirpods4,
      matchValue: matchAirpods4,
    };
  }

  const candDual = resolveDual4g5gVariant(candItemKey, title, model, rawTitle);
  const matchDual = resolveDual4g5gVariant(matchItemKey, matchName ?? '');
  if (
    candDual !== null &&
    matchDual !== null &&
    candDual.baseKey === matchDual.baseKey &&
    candDual.is5g !== matchDual.is5g
  ) {
    return {
      kind: 'model_code',
      candidateValue: candDual.is5g ? `${candDual.baseKey}-5g` : candDual.baseKey,
      matchValue: matchDual.is5g ? `${matchDual.baseKey}-5g` : matchDual.baseKey,
    };
  }

  const candSplitTablet = resolveSplitTabletVariant(candItemKey, title, model, rawTitle);
  const matchSplitTablet = resolveSplitTabletVariant(matchItemKey, matchName ?? '');
  if (
    candSplitTablet !== null &&
    matchSplitTablet !== null &&
    candSplitTablet.family === matchSplitTablet.family &&
    candSplitTablet.variant !== matchSplitTablet.variant
  ) {
    return {
      kind: 'model_code',
      candidateValue: candSplitTablet.variant,
      matchValue: matchSplitTablet.variant,
    };
  }

  const sizeA = collectCandidateScreenSize(title, model, rawTitle, categorySlug);
  const sizeB = collectMatchScreenSize(matchName, matchKey, categorySlug);
  if (sizeA !== null && sizeB !== null && Math.abs(sizeA - sizeB) >= SCREEN_SIZE_EPSILON) {
    return {
      kind: 'screen_size',
      candidateValue: `${sizeA}inch`,
      matchValue: `${sizeB}inch`,
    };
  }

  const isAirConditionerContext =
    categorySlug === 'air-conditioners' ||
    (categorySlug === null &&
      (AC_TITLE_KEYWORD_RE.test(title) ||
        (model !== undefined && AC_TITLE_KEYWORD_RE.test(model)) ||
        (rawTitle !== undefined && AC_TITLE_KEYWORD_RE.test(stripGiftSuffix(rawTitle)))));
  if (isAirConditionerContext) {
    const capA = collectCandidateAirConditionerCapacityHp(title, model, rawTitle);
    const capB = collectMatchAirConditionerCapacityHp(matchName, matchKey);
    if (capA !== null && capB !== null && Math.abs(capA - capB) >= AC_HP_EPSILON) {
      return {
        kind: 'capacity_hp',
        candidateValue: `${capA}hp`,
        matchValue: `${capB}hp`,
      };
    }
  }

  const isCameraContext =
    categorySlug === 'cameras' ||
    (categorySlug === null &&
      (CAMERA_CONTEXT_RE.test(title) ||
        (model !== undefined && CAMERA_CONTEXT_RE.test(model)) ||
        (rawTitle !== undefined && CAMERA_CONTEXT_RE.test(stripGiftSuffix(rawTitle)))));
  if (isCameraContext) {
    const camA = collectCandidateCameraIdentity(title, model, rawTitle, candidateModelKey);
    const camB = collectMatchCameraIdentity(matchName, matchKey);
    if (camA !== null && camB !== null && camA !== camB) {
      return {
        kind: 'model_code',
        candidateValue: camA,
        matchValue: camB,
      };
    }
  }

  const codesA = denseArrayElements(
    collectCandidateModelCodes(title, model, rawTitle),
    MAX_SAFE_ARRAY_ITEMS
  ).filter((code): code is string => typeof code === 'string' && code.length > 0);
  const codesB = denseArrayElements(
    collectMatchModelCodes(matchName, matchKey),
    MAX_SAFE_ARRAY_ITEMS
  ).filter((code): code is string => typeof code === 'string' && code.length > 0);
  if (codesA.length === 0 || codesB.length === 0) return null;

  let anyCompatible = false;
  for (const a of codesA) {
    for (const b of codesB) {
      if (areModelCodesCompatible(a, b)) {
        anyCompatible = true;
        break;
      }
    }
    if (anyCompatible) break;
  }
  if (!anyCompatible) {
    return {
      kind: 'model_code',
      candidateValue: codesA[0]!,
      matchValue: codesB[0]!,
    };
  }

  const unmatchedA = codesA.filter(a => !codesB.some(b => areModelCodesCompatible(a, b)));
  const unmatchedB = codesB.filter(b => !codesA.some(a => areModelCodesCompatible(a, b)));
  if (unmatchedA.length > 0 && unmatchedB.length > 0) {
    for (const a of unmatchedA) {
      const skelA = alphaSkeleton(a);
      const digitsA = digitRuns(a);
      for (const b of unmatchedB) {
        if (skelA === alphaSkeleton(b) && digitsA !== digitRuns(b)) {
          return {
            kind: 'model_code',
            candidateValue: a,
            matchValue: b,
          };
        }
      }
    }
  }

  return null;
}
