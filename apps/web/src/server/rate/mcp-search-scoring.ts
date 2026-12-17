import 'server-only';
import { plausibleOffers } from '@repo/shared-data/rules';
import {
  buildAlphanumericSearchVariants,
  sanitizeBoundedSearchText,
} from '@/lib/alphanumeric-search';
import { isOfferCurrent, isOfferUnavailable } from '@/lib/product-market-stats';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  type MasterProduct,
  type MerchantOffer,
} from '@/lib/rate-api';

const MAX_QUERY_LEN = 256;
const MAX_FIELD_LEN = 1024;
const MAX_WORDS = 64;
const MAX_CANDIDATES = 64;
const MAX_OFFERS_PER_PRODUCT = 5_000;
const DEFAULT_MAX_RECALL_QUERIES = 4;

const TECH_DEVICE_CATEGORIES = new Set<string>([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
]);

const UNSAFE_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
]);

/**
 * Variant-family / model-tier words that separate distinct sibling SKUs
 * (for example base "Redmi Pad 2" vs "Redmi Pad 2 Pro", "iPhone 16" vs
 * "iPhone 16 Pro" / "16 Plus" / "16 Pro Max", "AirPods 4" vs "AirPods 4 ANC",
 * "Garmin Forerunner 165" vs "Forerunner 165 Music", "Watch8" vs "Watch8 Classic").
 */
const VARIANT_TIER_WORDS = new Set<string>([
  'pro',
  'plus',
  'max',
  'ultra',
  'fe',
  'mini',
  'air',
  'se',
  'lite',
  'fold',
  'flip',
  'neo',
  'slim',
  'edge',
  'classic',
  'music',
  'anc',
  'solar',
]);

/**
 * Brand and generic family head nouns. A query containing ONLY these words
 * (for example "iPhone", "MacBook", "Samsung Galaxy", "AirPods") is a broad
 * family browse query rather than a specific model pin, so sibling tiers are
 * ranked rather than excluded. As soon as a specific generation/chip/series
 * identifier is present (for example "16", "2", "4", "165", "M4", "A16", "S25"),
 * strict tier conflict guarding activates.
 */
const BROAD_FAMILY_OR_BRAND_WORDS = new Set<string>([
  'apple',
  'samsung',
  'xiaomi',
  'oppo',
  'vivo',
  'realme',
  'honor',
  'huawei',
  'google',
  'pixel',
  'oneplus',
  'nothing',
  'motorola',
  'nokia',
  'sony',
  'asus',
  'acer',
  'lenovo',
  'dell',
  'hp',
  'msi',
  'lg',
  'gigabyte',
  'razer',
  'microsoft',
  'surface',
  'garmin',
  'amazfit',
  'fitbit',
  'coros',
  'bose',
  'jbl',
  'sennheiser',
  'anker',
  'soundcore',
  'marshall',
  'beats',
  'edifier',
  'baseus',
  'iphone',
  'ipad',
  'macbook',
  'imac',
  'airpods',
  'watch',
  'galaxy',
  'tab',
  'buds',
  'redmi',
  'poco',
  'mi',
  'note',
  'pad',
  'vivobook',
  'zenbook',
  'tuf',
  'rog',
  'aspire',
  'nitro',
  'predator',
  'swift',
  'loq',
  'legion',
  'ideapad',
  'thinkpad',
  'thinkbook',
  'yoga',
  'inspiron',
  'xps',
  'latitude',
  'pavilion',
  'envy',
  'omnibook',
  'victus',
  'omen',
  'modern',
  'katana',
  'cyborg',
  'prestige',
  'forerunner',
  'fenix',
  'venu',
  'instinct',
  'epix',
  'vivoactive',
]);

/**
 * Product-line / device-family nouns (distinct from pure manufacturer brands).
 * Used to distinguish pure chipset browse queries ("Snapdragon 8 Elite",
 * "Intel Core Ultra 7", "Apple M4") from specific device-model queries
 * ("MacBook Air 13 M4", "iPad A16", "ASUS Vivobook S14 Core Ultra 7").
 */
const DEVICE_PRODUCT_LINE_WORDS = new Set<string>([
  'iphone',
  'ipad',
  'macbook',
  'imac',
  'airpods',
  'watch',
  'galaxy',
  'tab',
  'buds',
  'redmi',
  'poco',
  'note',
  'pad',
  'pixel',
  'surface',
  'vivobook',
  'zenbook',
  'tuf',
  'rog',
  'aspire',
  'nitro',
  'predator',
  'swift',
  'loq',
  'legion',
  'ideapad',
  'thinkpad',
  'thinkbook',
  'yoga',
  'inspiron',
  'xps',
  'latitude',
  'pavilion',
  'envy',
  'omnibook',
  'victus',
  'omen',
  'modern',
  'katana',
  'cyborg',
  'prestige',
  'forerunner',
  'fenix',
  'venu',
  'instinct',
  'epix',
  'vivoactive',
]);

const CHIPSET_BROWSE_KEYWORDS = new Set<string>([
  'snapdragon',
  'dimensity',
  'helio',
  'exynos',
  'bionic',
  'kirin',
  'tensor',
  'ryzen',
  'athlon',
  'intel',
  'core',
  'pentium',
  'celeron',
  'xeon',
  'qualcomm',
  'mediatek',
  'amd',
]);

const SINGLE_LETTER_SERIES_PREFIXES = new Set<string>([
  'a',
  'b',
  'c',
  'e',
  'f',
  'g',
  'i',
  'k',
  'm',
  'n',
  'p',
  'q',
  'r',
  's',
  't',
  'u',
  'v',
  'w',
  'x',
  'z',
]);

const MULTI_WORD_NOISE_PHRASES: ReadonlyArray<readonly string[]> = [
  ['dien', 'thoai', 'di', 'dong'],
  ['dien', 'thoai'],
  ['may', 'tinh', 'xach', 'tay'],
  ['may', 'tinh', 'bang'],
  ['dong', 'ho', 'thong', 'minh'],
  ['dong', 'ho'],
  ['tai', 'nghe', 'khong', 'day'],
  ['tai', 'nghe', 'bluetooth'],
  ['tai', 'nghe'],
  ['khong', 'day'],
  ['true', 'wireless'],
  ['chinh', 'hang'],
  ['ban', 'thuong'],
  ['ban', 'quoc', 'te'],
  ['quoc', 'te'],
  ['viet', 'nam'],
  ['gia', 'bao', 'nhieu'],
  ['gia', 'ban'],
  ['gia', 're', 'nhat'],
  ['gia', 'tot', 'nhat'],
  ['re', 'nhat'],
  ['tot', 'nhat'],
  ['mua', 'o', 'dau'],
  ['bo', 'nho', 'trong'],
  ['bo', 'nho', 'ram'],
  ['bo', 'nho'],
  ['luu', 'tru'],
  ['man', 'hinh'],
  ['vi', 'xu', 'ly'],
  ['the', 'he'],
  ['vn', 'a'],
  ['ll', 'a'],
  ['zp', 'a'],
  ['sa', 'a'],
];

const SINGLE_WORD_NOISE = new Set<string>([
  'smartphone',
  'smartphones',
  'phone',
  'tablet',
  'tablets',
  'laptop',
  'laptops',
  'notebook',
  'smartwatch',
  'smartwatches',
  'earbud',
  'earbuds',
  'headphone',
  'headphones',
  'tws',
  'official',
  'genuine',
  'price',
  'buy',
  'vietnam',
  'vna',
  'ban',
  'gia',
  'moi',
  'ram',
  'ssd',
  'rom',
  'storage',
  'memory',
  'nvme',
  'ufs',
  'lpddr4x',
  'lpddr5',
  'lpddr5x',
  'ddr4',
  'ddr5',
  'only',
  'with',
  'and',
  'for',
  'the',
  'inch',
  'inches',
  'chip',
  'cpu',
  'soc',
  'processor',
]);

const RAM_CAPACITY_LABELS = new Set<string>(['ram', 'memory']);
const STORAGE_CAPACITY_LABELS = new Set<string>([
  'ssd',
  'rom',
  'storage',
  'nvme',
  'ufs',
]);

/**
 * Soft marketing/connector words that do not invalidate a model match when
 * omitted on one side (for example "Acer Gaming Aspire 7" vs "Acer Aspire 7",
 * or "Apple Watch 11" vs "Apple Watch Series 11").
 */
const SOFT_MODEL_CONNECTOR_WORDS = new Set<string>(['gaming', 'series', 'gen']);

const STANDARD_CAPACITY_GB_TIERS = new Set<number>([
  2, 3, 4, 6, 8, 12, 16, 18, 24, 32, 36, 48, 64, 128, 256, 512, 1024, 2048,
  4096, 8192,
]);

const SHORTHAND_RAM_GB_TIERS = new Set<number>([
  2, 3, 4, 6, 8, 12, 16, 18, 24, 32, 36, 48, 64,
]);

const SHORTHAND_STORAGE_GB_TIERS = new Set<number>([
  32, 64, 128, 256, 512, 1024, 2048, 4096, 8192,
]);

const APPLE_SILICON_CHIP_WORDS = new Set<string>([
  'm1',
  'm2',
  'm3',
  'm4',
  'm5',
]);

const WIFI_WLAN_STANDARD_GENERATIONS = new Set<string>(['6', '6e', '7']);

const VALID_NOMINAL_SCREEN_INCHES = new Set<number>([
  10, 11, 12, 13, 14, 15, 16, 17, 18,
]);

const ACCESSORY_NOISE_PHRASES: ReadonlyArray<readonly string[]> = [
  ['op', 'lung'],
  ['bao', 'da'],
  ['kinh', 'cuong', 'luc'],
  ['cuong', 'luc'],
  ['mieng', 'dan'],
  ['dan', 'man', 'hinh'],
  ['day', 'deo'],
  ['cu', 'sac'],
  ['cap', 'sac'],
  ['tui', 'chong', 'soc'],
  ['tempered', 'glass'],
  ['screen', 'protector'],
];

const ACCESSORY_SINGLE_WORDS = new Set<string>([
  'case',
  'cover',
  'strap',
  'band',
  'protector',
  'sleeve',
  'pouch',
]);

const NON_ACCESSORY_CASE_PREFIX_WORDS = new Set<string>([
  'charging',
  'aluminum',
  'aluminium',
  'titanium',
  'steel',
  'stainless',
  'ceramic',
  'metal',
  'alloy',
]);

const NON_ACCESSORY_BAND_PREFIX_WORDS = new Set<string>([
  'dual',
  'tri',
  'multi',
  'quad',
  'wide',
  'ultra',
  'smart',
  'mi',
  'fitness',
]);

const PROMO_GIFT_INTRODUCER_WORDS = new Set<string>([
  'tang',
  'qua',
  'free',
  'gift',
  'gifts',
  'bonus',
]);

const BOX_INCLUSION_INTRODUCER_WORDS = new Set<string>([
  'kem',
  'with',
  'including',
  'includes',
  'included',
]);

const PROMO_PREAMBLE_FILLER_WORDS = new Set<string>([
  'mua',
  'combo',
  'bo',
  'set',
  'phu',
  'kien',
  'gia',
  're',
  'sale',
  'hot',
  'deal',
  'giam',
  'sieu',
  'soc',
  'chinh',
  'hang',
  'moi',
  'fullbox',
  'ngay',
]);

export type McpTechDeviceCategorySlug =
  'smartphones' | 'tablets' | 'laptops' | 'smartwatches' | 'earbuds';

export type McpConnectivityRequirement =
  'neutral' | '5g' | '4g_only' | 'cellular_lte' | 'wifi_only' | 'gps_only';

export interface McpSpecScopePin {
  baseSlug: string;
  pin: string;
  ramGb: number | null;
  storageGb: number | null;
  mmSize: string | null;
  screenInch: number | null;
  partTerms: string[];
  connectivity: McpConnectivityRequirement;
}

export interface ParsedMcpSearchQuery {
  rawText: string;
  hasReplacementChar: boolean;
  categoryHint: string;
  inferredTechCategory: McpTechDeviceCategorySlug | null;
  coreTerms: string[];
  softTerms: string[];
  mtmHyphenGroups: string[][];
  tierCounts: Map<string, number>;
  forbidsAnc: boolean;
  hasSpecificModelIdentifier: boolean;
  ramGb: number | null;
  storageGb: number | null;
  flexibleCapacityGb: number | null;
  connectivity: McpConnectivityRequirement;
  mmSizes: string[];
  screenInch: number | null;
  appleChipWord: string | null;
}

export interface RankedMcpSearchCandidate {
  product: MasterProduct;
  offers: MerchantOffer[];
  score: number;
  specScopePin?: string | null;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeGetOwn(target: unknown, key: string): unknown {
  if (!isPlainRecord(target) || UNSAFE_PROP_KEYS.has(key.toLowerCase())) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(target, key)
      ? target[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function safeDenseArray<T = unknown>(value: unknown, maxLen: number): T[] {
  if (!safeIsArray(value)) return [];
  const out: T[] = [];
  let len = 0;
  try {
    const rawLen = value.length;
    len =
      typeof rawLen === 'number' && Number.isSafeInteger(rawLen) && rawLen > 0
        ? Math.min(rawLen, maxLen)
        : 0;
  } catch {
    return [];
  }
  for (let i = 0; i < len; i += 1) {
    try {
      if (!Object.prototype.hasOwnProperty.call(value, i)) continue;
      out.push(value[i] as T);
    } catch {
      continue;
    }
  }
  return out;
}

function toWellFormedBounded(raw: string, maxUnits: number): string {
  if (maxUnits <= 0 || raw.length === 0) return '';
  let out = '';
  for (let i = 0; i < raw.length && out.length < maxUnits; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (out.length + 2 > maxUnits) {
            break;
          }
          out += raw[i]! + raw[i + 1]!;
          i += 1;
          continue;
        }
      }
      out += '\uFFFD';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += raw[i]!;
    }
  }
  return out;
}

function safeText(value: unknown, maxLen = MAX_FIELD_LEN): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  return toWellFormedBounded(value, maxLen);
}

function safePositiveNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  return null;
}

function safeBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

export function isCoreTechDeviceCategory(categorySlug: unknown): boolean {
  if (typeof categorySlug !== 'string') return false;
  return TECH_DEVICE_CATEGORIES.has(categorySlug.trim().toLowerCase());
}

export function isTechDeviceSearchCategory(categorySlug: unknown): boolean {
  if (typeof categorySlug !== 'string') return false;
  const normalized = categorySlug.trim().toLowerCase();
  return normalized === 'all' || TECH_DEVICE_CATEGORIES.has(normalized);
}

function hasIllFormedOrReplacementChar(rawInput: unknown): boolean {
  if (typeof rawInput !== 'string' || rawInput.length === 0) return false;
  return toWellFormedBounded(rawInput, MAX_QUERY_LEN * 2).includes('\uFFFD');
}

function isPureDigits(word: string): boolean {
  if (word.length === 0 || word.length > 6) return false;
  for (let i = 0; i < word.length; i += 1) {
    const c = word.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

/**
 * Linear-time ASCII fold: NFD accent stripping, Vietnamese d-stroke folding,
 * glued model "+" expansion ("S24+" -> "s24 plus", while keeping "8GB+256GB"
 * as separate capacities and standalone " + " as conjunction), and promo SIM
 * gift removal ("tang sim 5g", "[kem esim 5g]").
 */
function foldToAsciiWordsAndMeta(
  rawInput: string,
  maxLen: number
): {
  words: string[];
  mtmHyphenGroups: string[][];
} {
  const bounded = safeText(rawInput, maxLen);
  if (!bounded) {
    return { words: [], mtmHyphenGroups: [] };
  }

  const folded = bounded
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd');

  // Extract hyphenated alphanumeric SKU/MTM compounds (for example
  // "s3407va-ly147w", "a715-59g-53rh", "15irh11e-83y9003vvn") in a single
  // linear character scan before punctuation is collapsed to spaces.
  const mtmHyphenGroups: string[][] = [];
  const rawWhitespaceChunks = folded.split(/\s+/);
  for (
    let i = 0;
    i < rawWhitespaceChunks.length && mtmHyphenGroups.length < 8;
    i += 1
  ) {
    const chunk = rawWhitespaceChunks[i]!.replace(
      /^[^a-z0-9]+|[^a-z0-9+]+$/g,
      ''
    );
    if (!chunk.includes('-')) continue;
    const subParts = chunk.split('-').filter((p) => p.length > 0);
    if (subParts.length < 2 || subParts.length > 6) continue;
    // Do not treat "<N>-inch" or "wi-fi" as an MTM compound.
    if (
      (subParts.length === 2 && subParts[0] === 'wi' && subParts[1] === 'fi') ||
      (subParts.length === 2 &&
        isPureDigits(subParts[0]!) &&
        subParts[1] === 'inch')
    ) {
      continue;
    }
    const hasMixedAlnumPart = subParts.some((p) => {
      let sawLetter = false;
      let sawDigit = false;
      for (let k = 0; k < p.length; k += 1) {
        const code = p.charCodeAt(k);
        if (code >= 97 && code <= 122) sawLetter = true;
        else if (code >= 48 && code <= 57) sawDigit = true;
      }
      return sawLetter && sawDigit && p.length >= 3;
    });
    if (hasMixedAlnumPart) {
      mtmHyphenGroups.push(subParts);
    }
  }

  // Strip bracketed promo gift clauses in a linear O(n) character pass while
  // preserving leading/trailing non-promo sub-clauses or nested device specs
  // (e.g. "(5G - Tang bao da)", "(8GB/128GB - Tang op lung)",
  // "(Apple iPad A16 5G 128GB [Tang bao da])", "[Op lung - Khuyen mai] ...").
  const promoBracketClauseRe =
    /\b(?:tang|qua|voucher|uu\s+dai|khuyen\s+mai|gifts?|bonus|(?:kem|free)\s+(?:sim|esim|data|qua|voucher|op|bao|day|sac))\b/;
  const simPlanContinuationRe =
    /\b(?:sim|esim|data|thang|ngay|nam|mien\s+phi|khong\s+gioi\s+han|toc\s+do\s+cao)\b/;
  const cellularIdentityRe = /\b(?:wi[-\s]?fi\s*\+|cellular|gps\s*\+)\b/;
  const unbracketedChars: string[] = [];
  let pos = 0;
  while (pos < folded.length) {
    const ch = folded[pos]!;
    const closeCh =
      ch === '[' ? ']' : ch === '(' ? ')' : ch === '\u3010' ? '\u3011' : '';
    if (closeCh) {
      const closeIdx = folded.indexOf(closeCh, pos + 1);
      if (closeIdx !== -1 && closeIdx - pos <= 160) {
        const inner = folded.slice(pos + 1, closeIdx);
        const hasNestedOpenBracket =
          inner.includes('[') ||
          inner.includes('(') ||
          inner.includes('\u3010');
        if (!hasNestedOpenBracket && promoBracketClauseRe.test(inner)) {
          const subClauses = inner.split(/\s*(?:\s-\s|[;|]|,(?!\d))\s*/);
          const keptParts: string[] = [];
          let sawPromoInBracket = false;
          for (let c = 0; c < subClauses.length; c += 1) {
            const subClause = subClauses[c]!.trim();
            if (!subClause) continue;
            const promoMatch = promoBracketClauseRe.exec(subClause);
            if (promoMatch) {
              const promoSuffix = subClause.slice(promoMatch.index);
              if (cellularIdentityRe.test(promoSuffix)) {
                keptParts.push(subClause);
              } else {
                sawPromoInBracket = true;
                const prefix = subClause.slice(0, promoMatch.index).trim();
                if (prefix) keptParts.push(prefix);
              }
            } else if (
              sawPromoInBracket &&
              !cellularIdentityRe.test(subClause) &&
              simPlanContinuationRe.test(subClause)
            ) {
              // Drop SIM-plan continuation clauses in the same promo bracket
              // (for example "[Tang SIM - Data 5G khong gioi han]").
              continue;
            } else {
              keptParts.push(subClause);
            }
          }
          if (sawPromoInBracket) {
            unbracketedChars.push(
              keptParts.length > 0 ? ` ${keptParts.join(' ')} ` : ' '
            );
            pos = closeIdx + 1;
            continue;
          }
        }
      }
    }
    unbracketedChars.push(ch);
    pos += 1;
  }
  const unbracketed = unbracketedChars.join('');

  // Expand "<digits>\" " screen quotes ("14\"" -> "14 inch"), normalize
  // RAM/storage shorthand pairs ("4G/128GB", "4G/128G", "WiFi 6+128GB",
  // "RAM 4G") BEFORE tokenization and connectivity/Wi-Fi-6 detection, and
  // expand glued model trailing "+" ("s24+" -> "s24 plus", "fe+" -> "fe plus")
  // without turning "8gb+256gb" or "6+128gb" into "plus".
  const preNormalized = unbracketed
    .replace(/(\b\d{2}(?:\.\d)?)\s*"/g, '$1 inch ')
    .replace(
      /\b(\d{1,2})\s*(gb|g)?\s*[+/]\s*(\d{1,4})\s*(tb|t|gb|g)?\b/g,
      (
        full: string,
        rawRam: string,
        rawRamUnit: string | undefined,
        rawStorage: string,
        rawStorageUnit: string | undefined,
        offset: number,
        source: string
      ) => {
        // Protect numeric "Plus" model suffixes followed by storage (e.g.
        // "iPhone 16+ 256GB", "iPhone 16+256GB", "iPhone 8+64GB",
        // "Samsung Galaxy S 24+ 256GB") while keeping "6+128GB" and
        // "Wi-Fi 6 + 128GB" RAM/storage shorthand.
        if (!rawRamUnit && full.includes('+')) {
          if (/\d\+\s/.test(full)) {
            return full;
          }
          const prefixBefore = source
            .slice(Math.max(0, offset - 20), offset)
            .trimEnd();
          if (/(?:^|[\s(])(?:iphone|s)$/.test(prefixBefore)) {
            const storageSuffix = rawStorageUnit ?? '';
            return `${rawRam} plus ${rawStorage}${storageSuffix}`;
          }
        }
        const ramNum = Number(rawRam);
        const storageRawNum = Number(rawStorage);
        const isTb = rawStorageUnit === 'tb' || rawStorageUnit === 't';
        const storageGb = isTb ? storageRawNum * 1024 : storageRawNum;
        const hasAnyUnit = Boolean(rawRamUnit || rawStorageUnit);
        if (
          !SHORTHAND_RAM_GB_TIERS.has(ramNum) ||
          !SHORTHAND_STORAGE_GB_TIERS.has(storageGb) ||
          storageGb <= ramNum ||
          (!hasAnyUnit && storageGb < 64)
        ) {
          return full;
        }
        const storageNormalized = isTb
          ? `${storageRawNum}tb`
          : `${storageRawNum}gb`;
        return `ram ${ramNum}gb rom ${storageNormalized}`;
      }
    )
    .replace(/\bram\s*[:=-]?\s*(\d{1,2})\s*g\b/g, (full, rawRam: string) =>
      SHORTHAND_RAM_GB_TIERS.has(Number(rawRam)) ? `ram ${rawRam}gb` : full
    )
    .replace(
      /\b(\d{1,2})\s*g\s+ram\b(?!\s*[:=-]?\s*(?:2|3|4|6|8|12|16|18|24|32|36|48|64)\s*(?:gb|g)\b)/g,
      (full, rawRam: string) =>
        SHORTHAND_RAM_GB_TIERS.has(Number(rawRam)) ? `${rawRam}gb ram` : full
    )
    .replace(
      /\b(\d{1,4}\s*(?:gb|tb))\s*[+/]\s*(\d{2,4}\s*(?:gb|tb))\b/g,
      '$1 $2'
    )
    .replace(/\b([a-z0-9]{1,12})\+(?=\s|$|[),;\]])/g, (_all, stem: string) => {
      if (
        stem === 'wifi' ||
        stem === 'fi' ||
        stem === 'gps' ||
        stem === 'sim' ||
        /^\d+(?:gb|tb)$/.test(stem)
      ) {
        return stem;
      }
      return `${stem} plus`;
    });

  // Tokenize into lowercase [a-z0-9.]+ tokens (preserving decimal dots only
  // inside numbers like "13.6" or "3.5" so "3.5 mm" is never confused with "35mm").
  const rawTokens: string[] = [];
  let current = '';
  for (let i = 0; i < preNormalized.length; i += 1) {
    const code = preNormalized.charCodeAt(i);
    const isAlnum = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    const isDecimalDot =
      code === 46 &&
      current.length > 0 &&
      isPureDigits(current) &&
      i + 1 < preNormalized.length &&
      preNormalized.charCodeAt(i + 1) >= 48 &&
      preNormalized.charCodeAt(i + 1) <= 57;
    if (isAlnum || isDecimalDot) {
      current += preNormalized[i]!;
    } else if (current.length > 0) {
      if (rawTokens.length < MAX_WORDS * 2) {
        rawTokens.push(current);
      }
      current = '';
    }
  }
  if (current.length > 0 && rawTokens.length < MAX_WORDS * 2) {
    rawTokens.push(current);
  }

  // Skip unbracketed promo SIM gift clauses ("tang sim 5g", "kem esim 5g",
  // "tang ngay 01 esim 5g 6gb/ngay") in a bounded token span so gift SIMs
  // never trigger cellular/RAM mismatches AND trailing product/spec tokens on
  // mid-title promos ("Tang SIM 5G khi mua iPad A16 WiFi 128GB") survive.
  const simGiftPreWords = new Set([
    'ngay',
    'them',
    'mien',
    'phi',
    'free',
    'qua',
    'goi',
    'the',
    'combo',
    'voucher',
    'uu',
    'dai',
    'data',
    '4g',
    '5g',
    'lte',
    '1',
    '01',
    '2',
    '02',
  ]);
  const simGiftPostWords = new Set([
    'sim',
    'esim',
    '4g',
    '5g',
    'lte',
    'data',
    'toc',
    'do',
    'cao',
    'khung',
    'khong',
    'gioi',
    'han',
    'mien',
    'phi',
    'free',
    'thang',
    'nam',
    'ngay',
    'day',
    'viettel',
    'vinaphone',
    'mobifone',
    'vietnamobile',
    'wintel',
    'local',
    'sky',
    'fpt',
  ]);
  const words: string[] = [];
  for (let i = 0; i < rawTokens.length && words.length < MAX_WORDS; i += 1) {
    const w = rawTokens[i]!;
    if (w === 'tang' || w === 'kem') {
      let simIdx = -1;
      for (let k = i + 1; k < Math.min(rawTokens.length, i + 6); k += 1) {
        const candidate = rawTokens[k]!;
        if (candidate === 'sim' || candidate === 'esim') {
          simIdx = k;
          break;
        }
        if (!simGiftPreWords.has(candidate)) {
          break;
        }
      }
      if (simIdx !== -1) {
        let endIdx = simIdx + 1;
        const maxEnd = Math.min(rawTokens.length, simIdx + 14);
        while (endIdx < maxEnd) {
          const tok = rawTokens[endIdx]!;
          const nextTok =
            endIdx + 1 < rawTokens.length ? rawTokens[endIdx + 1]! : '';
          const afterNextTok =
            endIdx + 2 < rawTokens.length ? rawTokens[endIdx + 2]! : '';
          if (simGiftPostWords.has(tok)) {
            endIdx += 1;
            continue;
          }
          if (
            isPureDigits(tok) &&
            tok.length <= 3 &&
            (nextTok === 'thang' ||
              nextTok === 'nam' ||
              nextTok === 'ngay' ||
              nextTok === 'day' ||
              (nextTok === 'gb' &&
                (afterNextTok === 'ngay' ||
                  afterNextTok === 'day' ||
                  afterNextTok === 'thang' ||
                  afterNextTok === 'data')))
          ) {
            endIdx += nextTok === 'gb' ? 2 : 1;
            continue;
          }
          if (
            tok.endsWith('gb') &&
            isPureDigits(tok.slice(0, -2)) &&
            (nextTok === 'ngay' ||
              nextTok === 'day' ||
              nextTok === 'thang' ||
              nextTok === 'data')
          ) {
            endIdx += 1;
            continue;
          }
          break;
        }
        words.push(w);
        i = endIdx - 1;
        continue;
      }
    }
    words.push(w);
  }

  return { words, mtmHyphenGroups };
}

function parseCapacityTokenGb(
  word: string,
  nextWord?: string
): { gb: number; consumed: 1 | 2 } | null {
  if (word.length >= 3 && (word.endsWith('gb') || word.endsWith('tb'))) {
    const unit = word.slice(-2);
    const numStr = word.slice(0, -2);
    if (isPureDigits(numStr)) {
      const n = Number(numStr);
      const gb = unit === 'tb' ? n * 1024 : n;
      if (STANDARD_CAPACITY_GB_TIERS.has(gb)) {
        return { gb, consumed: 1 };
      }
    }
  }
  if (
    nextWord &&
    (nextWord === 'gb' || nextWord === 'tb') &&
    isPureDigits(word)
  ) {
    const n = Number(word);
    const gb = nextWord === 'tb' ? n * 1024 : n;
    if (STANDARD_CAPACITY_GB_TIERS.has(gb)) {
      return { gb, consumed: 2 };
    }
  }
  return null;
}

const MIN_SMARTWATCH_MM = 28;
const MAX_SMARTWATCH_MM = 59;

function parseMmToken(
  word: string,
  prevWord?: string,
  nextWord?: string
): { mm: string; consumed: 1 | 2 } | null {
  // Ignore dimensions like "315.2 x 223.4 x 17.9 mm" or "3.5 mm".
  if (prevWord === 'x') return null;
  if (word.endsWith('mm') && word.length >= 4 && word.length <= 5) {
    const numStr = word.slice(0, -2);
    if (isPureDigits(numStr)) {
      const val = Number(numStr);
      if (val >= MIN_SMARTWATCH_MM && val <= MAX_SMARTWATCH_MM) {
        return { mm: String(val), consumed: 1 };
      }
    }
  }
  if (nextWord === 'mm' && isPureDigits(word)) {
    const val = Number(word);
    if (val >= MIN_SMARTWATCH_MM && val <= MAX_SMARTWATCH_MM) {
      return { mm: String(val), consumed: 2 };
    }
  }
  return null;
}

function normalizeNominalScreenInch(rawDiagonal: number): number | null {
  if (
    !Number.isFinite(rawDiagonal) ||
    rawDiagonal < 9.5 ||
    rawDiagonal > 18.9
  ) {
    return null;
  }
  if (rawDiagonal >= 10.8 && rawDiagonal <= 11.4) return 11;
  if (rawDiagonal >= 12.8 && rawDiagonal <= 13.7) return 13;
  if (rawDiagonal >= 13.9 && rawDiagonal <= 14.6) return 14;
  if (rawDiagonal >= 15.0 && rawDiagonal <= 15.8) return 15;
  if (rawDiagonal >= 15.9 && rawDiagonal <= 16.5) return 16;
  const rounded = Math.round(rawDiagonal);
  return VALID_NOMINAL_SCREEN_INCHES.has(rounded) ? rounded : null;
}

function parseExplicitInchToken(
  word: string,
  nextWord?: string
): { inch: number; consumed: 1 | 2 } | null {
  if (word.endsWith('inch') && word.length > 4) {
    const numPart = word.slice(0, -4);
    const val = Number(numPart);
    const norm = normalizeNominalScreenInch(val);
    if (norm !== null) return { inch: norm, consumed: 1 };
  }
  if (
    (nextWord === 'inch' || nextWord === 'inches') &&
    /^\d{2}(?:\.\d)?$/.test(word)
  ) {
    const norm = normalizeNominalScreenInch(Number(word));
    if (norm !== null) return { inch: norm, consumed: 2 };
  }
  return null;
}

const NON_SCREEN_AFTER_WORDS = new Set<string>([
  'gb',
  'tb',
  'mm',
  'core',
  'cores',
  'nhan',
  'cpu',
  'gpu',
  'thang',
  'trieu',
  'ngay',
  'nam',
]);

/**
 * Extracts bare Apple MacBook (`13|14|15|16`) and iPad Air / iPad Pro (`11|13`)
 * screen diagonals when `"inch"` is omitted (e.g. `"Apple MacBook Air M4 15 256GB"`,
 * `"MacBook Air 13 M4"`, `"iPad Air 11 M4"`, `"iPad Pro M4 13 256GB"`).
 */
function extractBareAppleScreenInches(words: readonly string[]): number[] {
  let hasMacbook = false;
  let hasIpad = false;
  let hasAirOrPro = false;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (w === 'macbook') hasMacbook = true;
    else if (w === 'ipad') hasIpad = true;
    else if (w === 'air' || w === 'pro') hasAirOrPro = true;
  }
  const hasIpadAirOrPro = hasIpad && hasAirOrPro;
  if (!hasMacbook && !hasIpadAirOrPro) return [];

  const found: number[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    if (!/^\d{2}(?:\.\d)?$/.test(w)) continue;
    const prev = i >= 1 ? words[i - 1]! : '';
    const next = i + 1 < words.length ? words[i + 1]! : '';
    if (NON_SCREEN_AFTER_WORDS.has(next)) continue;
    const isValidAppleScreenPosition =
      prev === 'macbook' ||
      prev === 'air' ||
      prev === 'pro' ||
      APPLE_SILICON_CHIP_WORDS.has(prev) ||
      (APPLE_SILICON_CHIP_WORDS.has(next) &&
        prev !== 'gen' &&
        prev !== 'he' &&
        prev !== 'giam' &&
        prev !== 'ios' &&
        prev !== 'ipados' &&
        prev !== 'macos');
    if (!isValidAppleScreenPosition) continue;
    const norm = normalizeNominalScreenInch(Number(w));
    if (norm === null) continue;
    const valid =
      (hasMacbook &&
        (norm === 13 || norm === 14 || norm === 15 || norm === 16)) ||
      (hasIpadAirOrPro && (norm === 11 || norm === 13));
    if (valid && !found.includes(norm)) {
      found.push(norm);
    }
  }
  return found;
}

/**
 * Canonicalizes alphanumeric model words so "Buds 3" == "Buds3",
 * "Watch 8" == "Watch8", "TabS10" == "Tab S10", "TabA9" == "Tab A9",
 * "FindX8" == "Find X8", "MateX6" == "Mate X6", "WatchGT5" == "Watch GT 5",
 * "A 56" == "A56", and "WF1000XM5" == "WF-1000XM5", while strictly preserving
 * digit-first suffixes ("16" != "16e", "14" != "14t", "3" != "32").
 */
function canonicalizeModelWordSequence(words: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length && out.length < MAX_WORDS; i += 1) {
    const w = words[i]!;
    if (!w) continue;

    // Join single-letter series prefix + pure digits ("a" + "56" -> "a56",
    // "s" + "14" -> "s14", "m" + "4" -> "m4").
    if (
      w.length === 1 &&
      SINGLE_LETTER_SERIES_PREFIXES.has(w) &&
      i + 1 < words.length &&
      isPureDigits(words[i + 1]!)
    ) {
      out.push(`${w}${words[i + 1]!}`);
      i += 1;
      continue;
    }

    // Glued series stems aligned with `GLUED_SERIES_STEMS` in `alphanumeric-search.ts`:
    // 1. "tabs10" / "taba9" (or "tabs" + "10" / "taba" + "9") -> ["tab", "s10" / "a9"]
    if (w.startsWith('tabs') || w.startsWith('taba')) {
      const rest = w.slice(4);
      if (rest.length > 0 && /^\d/.test(rest)) {
        out.push('tab', w.slice(3));
        continue;
      }
      if (
        rest.length === 0 &&
        i + 1 < words.length &&
        isPureDigits(words[i + 1]!)
      ) {
        out.push('tab', `${w.slice(3)}${words[i + 1]!}`);
        i += 1;
        continue;
      }
    }

    // 2. "findx8" / "matex6" (or "findx" + "8" / "matex" + "6") -> ["find" / "mate", "x8" / "x6"]
    if (w.startsWith('findx') || w.startsWith('matex')) {
      const stem = w.slice(0, 4);
      const rest = w.slice(5);
      if (rest.length > 0 && /^\d/.test(rest)) {
        out.push(stem, `x${rest}`);
        continue;
      }
      if (
        rest.length === 0 &&
        i + 1 < words.length &&
        isPureDigits(words[i + 1]!)
      ) {
        out.push(stem, `x${words[i + 1]!}`);
        i += 1;
        continue;
      }
    }

    // 3. "watchgt5" (or "watchgt" + "5") -> ["watch", "gt", "5"]
    if (w.startsWith('watchgt')) {
      const rest = w.slice(7);
      if (rest.length > 0 && /^\d/.test(rest)) {
        out.push('watch', 'gt', rest);
        continue;
      }
      if (
        rest.length === 0 &&
        i + 1 < words.length &&
        isPureDigits(words[i + 1]!)
      ) {
        out.push('watch', 'gt', words[i + 1]!);
        i += 1;
        continue;
      }
    }

    // Multi-letter series word glued directly to digits ("buds3" -> ["buds", "3"],
    // "watch8" -> ["watch", "8"], "wf1000xm5" -> ["wf", "1000xm5"]).
    // Single-letter prefixes ("a56", "s25", "m4", "s3407va", "a715") and
    // digit-first words ("16e", "14t", "15irh11e") remain intact.
    let letterPrefixLen = 0;
    while (
      letterPrefixLen < w.length &&
      w.charCodeAt(letterPrefixLen) >= 97 &&
      w.charCodeAt(letterPrefixLen) <= 122
    ) {
      letterPrefixLen += 1;
    }
    if (
      letterPrefixLen >= 2 &&
      letterPrefixLen < w.length &&
      w.charCodeAt(letterPrefixLen) >= 48 &&
      w.charCodeAt(letterPrefixLen) <= 57
    ) {
      const prefix = w.slice(0, letterPrefixLen);
      const rest = w.slice(letterPrefixLen);
      if (
        prefix !== 'wifi' &&
        prefix !== 'ddr' &&
        prefix !== 'lpddr' &&
        prefix !== 'gddr' &&
        prefix !== 'ufs' &&
        (!VARIANT_TIER_WORDS.has(prefix) || /^\d{1,2}i?$/.test(rest))
      ) {
        out.push(prefix, rest);
        continue;
      }
    }

    out.push(w);
  }
  return out;
}

function matchPhraseAt(
  words: readonly string[],
  startIdx: number,
  phrases: ReadonlyArray<readonly string[]>
): number {
  for (let p = 0; p < phrases.length; p += 1) {
    const phrase = phrases[p]!;
    if (startIdx + phrase.length > words.length) continue;
    let allMatch = true;
    for (let k = 0; k < phrase.length; k += 1) {
      if (words[startIdx + k] !== phrase[k]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) return phrase.length;
  }
  return 0;
}

function isGpuVramContext(words: readonly string[], idx: number): boolean {
  const prev1 = idx >= 1 ? words[idx - 1] : '';
  const prev2 = idx >= 2 ? words[idx - 2] : '';
  const next1 = idx + 1 < words.length ? words[idx + 1] : '';
  if (
    next1 === 'gddr5' ||
    next1 === 'gddr6' ||
    next1 === 'gddr6x' ||
    next1 === 'gddr7' ||
    next1 === 'vram' ||
    prev1 === 'vram'
  ) {
    return true;
  }
  if (
    (prev2 === 'rtx' || prev2 === 'gtx' || prev2 === 'rx') &&
    prev1 !== undefined &&
    /^\d{3,4}(?:ti|m|s)?$/.test(prev1)
  ) {
    return true;
  }
  return false;
}

function isCapacityLabelWord(word: string): boolean {
  return RAM_CAPACITY_LABELS.has(word) || STORAGE_CAPACITY_LABELS.has(word);
}

/**
 * Classifies a parsed capacity token at `capStartIdx` as `'ram'`, `'storage'`,
 * or unlabeled (`null`) while recording the bound label index in
 * `consumedLabelIndices` so a trailing label (e.g. `"8GB RAM 256GB ROM"` or
 * `"8GB RAM 256GB"`) is never reused as a leading label for the following
 * capacity token, and an intervening prefix label (e.g. `"8GB ROM 256GB"` or
 * `"16GB SSD 512GB"`) is left for the second capacity token.
 */
function classifyLabeledCapacityRole(
  words: readonly string[],
  capStartIdx: number,
  capConsumed: 1 | 2,
  capGb: number,
  consumedLabelIndices: Set<number>
): 'ram' | 'storage' | null {
  const prevIdx = capStartIdx - 1;
  if (prevIdx >= 0 && !consumedLabelIndices.has(prevIdx)) {
    const prevWord = words[prevIdx]!;
    if (RAM_CAPACITY_LABELS.has(prevWord)) {
      consumedLabelIndices.add(prevIdx);
      return 'ram';
    }
    if (STORAGE_CAPACITY_LABELS.has(prevWord)) {
      consumedLabelIndices.add(prevIdx);
      return 'storage';
    }
  }

  const afterIdx = capStartIdx + capConsumed;
  if (afterIdx < words.length && !consumedLabelIndices.has(afterIdx)) {
    const afterWord = words[afterIdx]!;
    const isRamLabel = RAM_CAPACITY_LABELS.has(afterWord);
    const isStorageLabel = STORAGE_CAPACITY_LABELS.has(afterWord);
    if (isRamLabel || isStorageLabel) {
      const nextCapIdx = afterIdx + 1;
      const nextCap =
        nextCapIdx < words.length && !isGpuVramContext(words, nextCapIdx)
          ? parseCapacityTokenGb(
              words[nextCapIdx]!,
              nextCapIdx + 1 < words.length ? words[nextCapIdx + 1] : undefined
            )
          : null;
      if (nextCap !== null) {
        const afterNextCapIdx = nextCapIdx + nextCap.consumed;
        const nextCapHasOwnTrailingLabel =
          afterNextCapIdx < words.length &&
          isCapacityLabelWord(words[afterNextCapIdx]!);
        if (!nextCapHasOwnTrailingLabel) {
          if (isRamLabel && capGb > nextCap.gb) {
            return null;
          }
          if (isStorageLabel && capGb < nextCap.gb) {
            return null;
          }
        }
      }
      consumedLabelIndices.add(afterIdx);
      return isRamLabel ? 'ram' : 'storage';
    }
  }

  return null;
}

/**
 * Recognizes CPU sub-family words that happen to share spelling with device
 * sibling tiers ("Intel Core Ultra 7", "Snapdragon X Plus") so they are matched
 * as processor model tokens rather than device sibling tiers.
 */
function isCpuSubfamilyTierToken(
  words: readonly string[],
  idx: number
): boolean {
  const w = words[idx];
  const prev1 = idx >= 1 ? words[idx - 1] : '';
  const prev2 = idx >= 2 ? words[idx - 2] : '';
  if (w === 'ultra' && prev1 === 'core') {
    return true;
  }
  if (w === 'plus' && prev1 === 'x' && prev2 === 'snapdragon') {
    return true;
  }
  return false;
}

function detectChipsetBrowseQuery(
  coreTerms: readonly string[],
  tierCounts: ReadonlyMap<string, number>,
  mtmHyphenGroups: readonly (readonly string[])[]
): boolean {
  if (coreTerms.length === 0 || mtmHyphenGroups.length > 0) {
    return false;
  }
  if ((tierCounts.get('se') ?? 0) > 0) {
    return false;
  }
  for (let i = 0; i < coreTerms.length; i += 1) {
    if (DEVICE_PRODUCT_LINE_WORDS.has(coreTerms[i]!)) {
      return false;
    }
  }

  const firstChipKeywordIdx = coreTerms.findIndex((t) =>
    CHIPSET_BROWSE_KEYWORDS.has(t)
  );
  if (firstChipKeywordIdx !== -1) {
    // Allow optional manufacturer brand word(s) before the chipset keyword
    // (e.g. "Xiaomi Snapdragon 8 Elite", "Samsung Exynos 2400", "ASUS Core Ultra 7"),
    // while keeping "Xiaomi 15 Snapdragon 8 Elite" (`15` before `snapdragon`) as a
    // specific device model query.
    for (let i = 0; i < firstChipKeywordIdx; i += 1) {
      if (!BROAD_FAMILY_OR_BRAND_WORDS.has(coreTerms[i]!)) {
        return false;
      }
    }
    return true;
  }

  // Pure Apple Silicon chip browse ("Apple M4", "M4 16GB 256GB", "Apple M4 Pro").
  const hasAppleSilicon = coreTerms.some((t) =>
    APPLE_SILICON_CHIP_WORDS.has(t)
  );
  if (
    hasAppleSilicon &&
    coreTerms.every(
      (t) =>
        APPLE_SILICON_CHIP_WORDS.has(t) || BROAD_FAMILY_OR_BRAND_WORDS.has(t)
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Strips leading/trailing Vietnamese and English category/marketing noise
 * phrases ("Dien thoai", "Dong ho thong minh", "May tinh bang", "Tai nghe",
 * "Chinh hang", "VN/A") while keeping brand, model, and variant qualifiers.
 */
export function stripSearchCategoryNoise(rawQuery: unknown): string {
  const hasReplacement = hasIllFormedOrReplacementChar(rawQuery);
  const clean = sanitizeBoundedSearchText(rawQuery, MAX_QUERY_LEN);
  if (!clean || hasReplacement) return clean;
  const { words } = foldToAsciiWordsAndMeta(clean, MAX_QUERY_LEN);
  if (words.length === 0) return clean;

  const kept: string[] = [];
  let idx = 0;
  while (idx < words.length) {
    // Preserve Vietnamese ANC phrases before noise stripping.
    if (
      idx + 2 < words.length &&
      words[idx] === 'khong' &&
      (words[idx + 1] === 'chong' || words[idx + 1] === 'khu') &&
      words[idx + 2] === 'on'
    ) {
      idx += 3;
      continue;
    }
    if (
      idx + 1 < words.length &&
      (words[idx] === 'chong' || words[idx] === 'khu') &&
      words[idx + 1] === 'on'
    ) {
      kept.push('anc');
      idx += 2;
      if (
        idx + 1 < words.length &&
        words[idx] === 'chu' &&
        words[idx + 1] === 'dong'
      ) {
        idx += 2;
      }
      continue;
    }

    const phraseLen = matchPhraseAt(words, idx, MULTI_WORD_NOISE_PHRASES);
    if (phraseLen > 0) {
      idx += phraseLen;
      continue;
    }
    const w = words[idx]!;
    if (SINGLE_WORD_NOISE.has(w)) {
      idx += 1;
      continue;
    }
    kept.push(w);
    idx += 1;
  }

  return kept.length > 0 ? kept.join(' ') : clean;
}

/**
 * Infers an unambiguous core tech category (`'laptops' | 'tablets' | 'smartphones'
 * | 'smartwatches' | 'earbuds'`) when a query explicitly names a single device
 * category noun before any gift/compatibility preposition (e.g. `"Laptop Apple"`,
 * `"Máy tính bảng Xiaomi"`, `"Điện thoại Samsung 256GB"`). Returns `null` when
 * zero or multiple categories are named.
 */
export function inferExplicitTechCategoryFromQuery(
  rawQuery: unknown
): McpTechDeviceCategorySlug | null {
  if (hasIllFormedOrReplacementChar(rawQuery)) return null;
  const clean = sanitizeBoundedSearchText(rawQuery, MAX_QUERY_LEN);
  if (!clean) return null;
  const { words } = foldToAsciiWordsAndMeta(clean, MAX_QUERY_LEN);
  if (words.length === 0) return null;

  const matched = new Set<McpTechDeviceCategorySlug>();
  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    if (
      idx > 0 &&
      (PROMO_GIFT_INTRODUCER_WORDS.has(w) ||
        BOX_INCLUSION_INTRODUCER_WORDS.has(w) ||
        w === 'cho' ||
        w === 'for')
    ) {
      break;
    }
    const phonePhraseLen = matchPhraseAt(words, idx, [
      ['dien', 'thoai', 'di', 'dong'],
      ['dien', 'thoai'],
    ]);
    if (phonePhraseLen > 0) {
      matched.add('smartphones');
      idx += phonePhraseLen;
      continue;
    }
    const laptopPhraseLen = matchPhraseAt(words, idx, [
      ['may', 'tinh', 'xach', 'tay'],
    ]);
    if (laptopPhraseLen > 0) {
      matched.add('laptops');
      idx += laptopPhraseLen;
      continue;
    }
    const tabletPhraseLen = matchPhraseAt(words, idx, [
      ['may', 'tinh', 'bang'],
    ]);
    if (tabletPhraseLen > 0) {
      matched.add('tablets');
      idx += tabletPhraseLen;
      continue;
    }
    const watchPhraseLen = matchPhraseAt(words, idx, [
      ['dong', 'ho', 'thong', 'minh'],
    ]);
    if (watchPhraseLen > 0) {
      matched.add('smartwatches');
      idx += watchPhraseLen;
      continue;
    }
    const earbudPhraseLen = matchPhraseAt(words, idx, [
      ['tai', 'nghe', 'khong', 'day'],
      ['tai', 'nghe', 'bluetooth'],
      ['tai', 'nghe'],
    ]);
    if (earbudPhraseLen > 0) {
      matched.add('earbuds');
      idx += earbudPhraseLen;
      continue;
    }
    if (
      w === 'laptop' ||
      w === 'laptops' ||
      w === 'notebook' ||
      w === 'notebooks'
    ) {
      matched.add('laptops');
    } else if (w === 'tablet' || w === 'tablets') {
      matched.add('tablets');
    } else if (
      w === 'smartphone' ||
      w === 'smartphones' ||
      w === 'phone' ||
      w === 'phones'
    ) {
      matched.add('smartphones');
    } else if (w === 'smartwatch' || w === 'smartwatches') {
      matched.add('smartwatches');
    } else if (
      w === 'earbud' ||
      w === 'earbuds' ||
      w === 'headphone' ||
      w === 'headphones' ||
      w === 'tws'
    ) {
      matched.add('earbuds');
    }
    idx += 1;
  }

  if (matched.size !== 1) return null;
  return [...matched][0]!;
}

/**
 * Parses a natural-language Vietnamese or English shopping query into:
 * - core model terms (required on matching candidates)
 * - strict variant-family tier counts ("pro", "plus", "max", "ultra", "fe",
 *   "mini", "air", "se", "anc", "music", "classic", ...)
 * - soft spec qualifiers (RAM GB, storage GB, WiFi vs 5G/4G/LTE/GPS, mm case
 *   sizes, nominal screen inches, Apple Silicon chip words, hyphenated MTMs).
 */
export function parseMcpSearchSpecQualifiers(
  rawQuery: unknown,
  categoryHint: unknown = 'all'
): ParsedMcpSearchQuery {
  const hasReplacementChar = hasIllFormedOrReplacementChar(rawQuery);
  const rawText = sanitizeBoundedSearchText(rawQuery, MAX_QUERY_LEN);
  const normalizedCategory =
    typeof categoryHint === 'string'
      ? categoryHint.trim().toLowerCase()
      : 'all';
  const inferredTechCategory =
    normalizedCategory === 'all'
      ? inferExplicitTechCategoryFromQuery(rawQuery)
      : null;
  const effectiveCategory = inferredTechCategory ?? normalizedCategory;

  const emptyResult: ParsedMcpSearchQuery = {
    rawText,
    hasReplacementChar,
    categoryHint: normalizedCategory,
    inferredTechCategory,
    coreTerms: [],
    softTerms: [],
    mtmHyphenGroups: [],
    tierCounts: new Map(),
    forbidsAnc: false,
    hasSpecificModelIdentifier: false,
    ramGb: null,
    storageGb: null,
    flexibleCapacityGb: null,
    connectivity: 'neutral',
    mmSizes: [],
    screenInch: null,
    appleChipWord: null,
  };
  if (!rawText) return emptyResult;

  const { words, mtmHyphenGroups } = foldToAsciiWordsAndMeta(
    rawText,
    MAX_QUERY_LEN
  );
  if (words.length === 0) return emptyResult;

  const tierCounts = new Map<string, number>();
  let forbidsAnc = false;
  let wants5g = false;
  let wants4gExplicit = false;
  let wantsCellularLte = false;
  let wantsWifi = false;
  let wantsGpsOrBt = false;
  const mmSizes: string[] = [];
  let screenInch: number | null = null;
  let explicitRamGb: number | null = null;
  let explicitStorageGb: number | null = null;
  const unlabeledCapacities: number[] = [];
  const consumedCapacityLabelIndices = new Set<number>();

  const nonSpecModelWords: string[] = [];
  const softTerms: string[] = [];

  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    const prev = i >= 1 ? words[i - 1] : undefined;
    const next = i + 1 < words.length ? words[i + 1] : undefined;

    // 1. Vietnamese & English ANC phrases ("khong chong on" vs "chong on" / "khu on").
    if ((w === 'khong' || w === 'without' || w === 'no') && next === 'anc') {
      forbidsAnc = true;
      i += 2;
      continue;
    }
    if (
      i + 2 < words.length &&
      w === 'khong' &&
      (words[i + 1] === 'chong' || words[i + 1] === 'khu') &&
      words[i + 2] === 'on'
    ) {
      forbidsAnc = true;
      i += 3;
      if (
        i + 1 < words.length &&
        words[i] === 'chu' &&
        words[i + 1] === 'dong'
      ) {
        i += 2;
      }
      continue;
    }
    if ((w === 'chong' || w === 'khu') && next === 'on') {
      tierCounts.set('anc', (tierCounts.get('anc') ?? 0) + 1);
      i += 2;
      if (
        i + 1 < words.length &&
        words[i] === 'chu' &&
        words[i + 1] === 'dong'
      ) {
        i += 2;
      }
      continue;
    }
    if (
      i + 2 < words.length &&
      w === 'active' &&
      words[i + 1] === 'noise' &&
      (words[i + 2] === 'cancelling' ||
        words[i + 2] === 'cancellation' ||
        words[i + 2] === 'canceling')
    ) {
      tierCounts.set('anc', (tierCounts.get('anc') ?? 0) + 1);
      i += 3;
      continue;
    }

    // 2. Multi-word conversational/category noise phrases.
    const phraseLen = matchPhraseAt(words, i, MULTI_WORD_NOISE_PHRASES);
    if (phraseLen > 0) {
      i += phraseLen;
      continue;
    }

    // 3. Explicit millimeter case size ("42mm", "44 mm", "46mm").
    const mmParsed = parseMmToken(w, prev, next);
    if (mmParsed) {
      if (!mmSizes.includes(mmParsed.mm)) {
        mmSizes.push(mmParsed.mm);
      }
      i += mmParsed.consumed;
      continue;
    }

    // 4. Explicit screen size ("13 inch", "11-inch", "14\"").
    const inchParsed = parseExplicitInchToken(w, next);
    if (inchParsed) {
      if (screenInch === null) {
        screenInch = inchParsed.inch;
      }
      i += inchParsed.consumed;
      continue;
    }

    // 5. Capacity tokens ("6GB", "16GB", "128GB", "256GB", "512GB", "1TB").
    const capParsed = parseCapacityTokenGb(w, next);
    if (capParsed) {
      if (!isGpuVramContext(words, i)) {
        const role = classifyLabeledCapacityRole(
          words,
          i,
          capParsed.consumed,
          capParsed.gb,
          consumedCapacityLabelIndices
        );
        if (role === 'ram') {
          explicitRamGb = capParsed.gb;
        } else if (role === 'storage') {
          explicitStorageGb = capParsed.gb;
        } else {
          unlabeledCapacities.push(capParsed.gb);
        }
      }
      i += capParsed.consumed;
      continue;
    }

    // 6. Connectivity qualifiers ("WiFi", "Wi-Fi", "5G", "4G", "LTE", "Cellular", "eSIM", "GPS", "Bluetooth").
    if (w === 'wifi' || (w === 'wi' && next === 'fi')) {
      const step = w === 'wi' ? 2 : 1;
      // "Wi-Fi 6" / "Wi-Fi 6E" / "Wi-Fi 7" denotes IEEE 802.11 WLAN standard,
      // not a tablet Wi-Fi-only SKU selector or model number "6"/"7".
      if (isWifiWlanStandardGenerationAt(words, i + step)) {
        i += step + 1;
        continue;
      }
      wantsWifi = true;
      i += step;
      continue;
    }
    if (w === '5g' || (w === '5' && next === 'g')) {
      wants5g = true;
      i += w === '5' ? 2 : 1;
      continue;
    }
    if (w === '4g' || (w === '4' && next === 'g')) {
      wants4gExplicit = true;
      i += w === '4' ? 2 : 1;
      continue;
    }
    if (w === 'lte' || w === 'cellular' || w === 'esim') {
      wantsCellularLte = true;
      i += 1;
      continue;
    }
    if (w === 'gps' || w === 'bluetooth') {
      wantsGpsOrBt = true;
      i += 1;
      continue;
    }

    // 7. Single-word noise or soft connectors.
    if (SINGLE_WORD_NOISE.has(w)) {
      i += 1;
      continue;
    }
    if (SOFT_MODEL_CONNECTOR_WORDS.has(w)) {
      softTerms.push(w);
      i += 1;
      continue;
    }

    nonSpecModelWords.push(w);
    i += 1;
  }

  // Classify unlabeled capacities into RAM vs Storage.
  let ramGb = explicitRamGb;
  let storageGb = explicitStorageGb;
  let flexibleCapacityGb: number | null = null;

  if (unlabeledCapacities.length >= 2) {
    const sorted = [...new Set(unlabeledCapacities)].sort((a, b) => a - b);
    if (sorted.length >= 2) {
      const smallest = sorted[0]!;
      const largest = sorted[sorted.length - 1]!;
      if (smallest <= 128 && largest >= 64 && smallest < largest) {
        if (ramGb === null) ramGb = smallest;
        if (storageGb === null) storageGb = largest;
      } else if (storageGb === null) {
        storageGb = largest;
      }
    } else if (sorted.length === 1) {
      unlabeledCapacities.length = 1;
      unlabeledCapacities[0] = sorted[0]!;
    }
  }
  if (unlabeledCapacities.length === 1) {
    const singleCap = unlabeledCapacities[0]!;
    if (ramGb !== null && storageGb === null && singleCap > ramGb) {
      storageGb = singleCap;
    } else if (storageGb !== null && ramGb === null && singleCap < storageGb) {
      ramGb = singleCap;
    } else if (effectiveCategory === 'smartwatches') {
      if (storageGb === null) storageGb = singleCap;
    } else if (effectiveCategory === 'laptops') {
      if (singleCap >= 128) {
        if (storageGb === null) storageGb = singleCap;
      } else if (singleCap <= 48) {
        if (ramGb === null) ramGb = singleCap;
      } else {
        flexibleCapacityGb = singleCap;
      }
    } else if (singleCap >= 64) {
      if (storageGb === null) storageGb = singleCap;
    } else if (singleCap <= 24) {
      if (ramGb === null) ramGb = singleCap;
    } else {
      flexibleCapacityGb = singleCap;
    }
  }

  // Canonicalize model/tier tokens FIRST so glued tokens like "Flip6" / "Fold6" /
  // "Mini7" / "SE3" produce identical tierCounts and coreTerms as spaced "Flip 6" /
  // "Fold 6", and never collapse adjacent single-letter prefixes across a tier
  // ("Z Flip 6" keeps "z" and "6" separate rather than merging into "z6").
  const canonicalAllModelWords =
    canonicalizeModelWordSequence(nonSpecModelWords);
  const canonicalRawModelWords: string[] = [];
  for (let k = 0; k < canonicalAllModelWords.length; k += 1) {
    const token = canonicalAllModelWords[k]!;
    if (
      VARIANT_TIER_WORDS.has(token) &&
      !isCpuSubfamilyTierToken(canonicalAllModelWords, k)
    ) {
      tierCounts.set(token, (tierCounts.get(token) ?? 0) + 1);
      continue;
    }
    canonicalRawModelWords.push(token);
  }

  // Detect bare Apple MacBook / iPad Air / iPad Pro screen-size tokens
  // (for example "MacBook Air 13 M4", "MacBook Pro 14 M4", "iPad Air 11 M4",
  // "iPad Pro 13 M4") where "11"/"13"/"14"/"15"/"16" is a screen diagonal
  // rather than a generation or CPU-core number.
  const hasGenConnector = softTerms.includes('gen');
  const bareQueryAppleInches =
    screenInch === null && !hasGenConnector
      ? extractBareAppleScreenInches(canonicalAllModelWords)
      : [];
  const detectedBareAppleInch =
    bareQueryAppleInches.length > 0 ? bareQueryAppleInches[0]! : null;
  if (screenInch === null && detectedBareAppleInch !== null) {
    screenInch = detectedBareAppleInch;
  }

  let appleChipWord: string | null = null;
  for (let k = 0; k < canonicalRawModelWords.length; k += 1) {
    if (APPLE_SILICON_CHIP_WORDS.has(canonicalRawModelWords[k]!)) {
      appleChipWord = canonicalRawModelWords[k]!;
      break;
    }
  }

  let consumedBareAppleInch = false;
  const coreTerms: string[] = [];
  for (let k = 0; k < canonicalRawModelWords.length; k += 1) {
    const term = canonicalRawModelWords[k]!;
    if (
      !consumedBareAppleInch &&
      detectedBareAppleInch !== null &&
      /^\d{2}(?:\.\d)?$/.test(term) &&
      normalizeNominalScreenInch(Number(term)) === detectedBareAppleInch
    ) {
      consumedBareAppleInch = true;
      continue;
    }
    if (!coreTerms.includes(term)) {
      coreTerms.push(term);
    }
  }

  // Determine connectivity requirement.
  let connectivity: McpConnectivityRequirement = 'neutral';
  if (wants5g && !wants4gExplicit) {
    connectivity = '5g';
  } else if (wants4gExplicit && !wants5g) {
    connectivity = '4g_only';
  } else if (wantsCellularLte && !wants5g) {
    connectivity = 'cellular_lte';
  } else if (wantsWifi && !wants5g && !wants4gExplicit && !wantsCellularLte) {
    connectivity = 'wifi_only';
  } else if (
    wantsGpsOrBt &&
    !wants5g &&
    !wants4gExplicit &&
    !wantsCellularLte
  ) {
    connectivity = 'gps_only';
  }

  // Determine whether the query identifies a specific device model/generation
  // (as opposed to a broad brand/family browse query like "iPhone" / "MacBook"
  // or a cross-tier chipset browse query like "Snapdragon 8 Elite" / "Apple M4" /
  // "Intel Core Ultra 7").
  const isChipsetBrowseQuery = detectChipsetBrowseQuery(
    coreTerms,
    tierCounts,
    mtmHyphenGroups
  );
  const hasSpecificModelIdentifier =
    !isChipsetBrowseQuery &&
    (coreTerms.some(
      (term) =>
        (term === 'x' && coreTerms.includes('iphone')) ||
        (!BROAD_FAMILY_OR_BRAND_WORDS.has(term) &&
          !isIncompleteSeriesPrefixTerm(term))
    ) ||
      (tierCounts.get('se') ?? 0) > 0);

  return {
    rawText,
    hasReplacementChar,
    categoryHint: normalizedCategory,
    inferredTechCategory,
    coreTerms,
    softTerms,
    mtmHyphenGroups,
    tierCounts,
    forbidsAnc,
    hasSpecificModelIdentifier,
    ramGb,
    storageGb,
    flexibleCapacityGb,
    connectivity,
    mmSizes,
    screenInch,
    appleChipWord,
  };
}

function formatStorageLabel(storageGb: number): string {
  if (storageGb >= 1024 && storageGb % 1024 === 0) {
    return `${storageGb / 1024}TB`;
  }
  return `${storageGb}GB`;
}

/**
 * Builds a small, prioritized list of fallback search queries for
 * `rate.search_master_products` (which applies contiguous `ILIKE '%<search>%'`),
 * ordered from most specific (soft RAM / WiFi / wrapper stripped, storage &
 * screen size retained, Apple `<chip> <size> inch` order normalized, hyphenated
 * MTM spaced) to broader base-model recall.
 *
 * Returns `[]` whenever the raw query has no soft-spec, wrapper, hyphen, or
 * alphanumeric rewrites (so simple direct queries incur zero extra DB calls).
 */
export function buildSoftSpecRecallQueries(
  rawQuery: unknown,
  options?: {
    category?: unknown;
    maxQueries?: number;
    includeAlphanumericVariants?: boolean;
  }
): string[] {
  const category = options?.category ?? 'all';
  if (!isTechDeviceSearchCategory(category)) {
    return [];
  }
  const parsed = parseMcpSearchSpecQualifiers(rawQuery, category);
  if (!parsed.rawText || parsed.hasReplacementChar) {
    return [];
  }
  if (parsed.coreTerms.length === 0 && parsed.tierCounts.size === 0) {
    return [];
  }

  const maxQueries = Math.max(
    1,
    Math.min(options?.maxQueries ?? DEFAULT_MAX_RECALL_QUERIES, 12)
  );
  const rawLower = parsed.rawText.toLowerCase();
  const seen = new Set<string>([rawLower]);
  const candidates: string[] = [];

  const pushCandidate = (q: string): void => {
    const trimmed = q.replace(/\s+/g, ' ').trim();
    if (trimmed.length < 2) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (candidates.length < maxQueries) {
      candidates.push(trimmed);
    }
  };

  // Reconstruct ordered base model phrase (core terms + tier words in original
  // relative appearance order, without soft RAM/WiFi/wrapper words).
  const { words } = foldToAsciiWordsAndMeta(parsed.rawText, MAX_QUERY_LEN);
  const orderedModelAndTiers: string[] = [];
  const orderedWithSeriesConnectors: string[] = [];
  const orderedWithoutMtmTail: string[] = [];
  const mtmTailParts = new Set<string>();
  for (let g = 0; g < parsed.mtmHyphenGroups.length; g += 1) {
    const group = parsed.mtmHyphenGroups[g]!;
    // Keep first part of MTM (e.g. "15irh11e" or "s3407va" or "a715") in the
    // broader stem query and mark trailing regional sub-parts (e.g. "83y9003vvn").
    for (let k = 1; k < group.length; k += 1) {
      mtmTailParts.add(group[k]!);
    }
  }

  let idx = 0;
  while (idx < words.length) {
    const w = words[idx]!;
    const prev = idx >= 1 ? words[idx - 1] : undefined;
    const next = idx + 1 < words.length ? words[idx + 1] : undefined;

    if ((w === 'khong' || w === 'without' || w === 'no') && next === 'anc') {
      idx += 2;
      continue;
    }
    if (
      idx + 2 < words.length &&
      w === 'khong' &&
      (words[idx + 1] === 'chong' || words[idx + 1] === 'khu') &&
      words[idx + 2] === 'on'
    ) {
      idx += 3;
      if (
        idx + 1 < words.length &&
        words[idx] === 'chu' &&
        words[idx + 1] === 'dong'
      ) {
        idx += 2;
      }
      continue;
    }
    if ((w === 'chong' || w === 'khu') && next === 'on') {
      orderedModelAndTiers.push('ANC');
      orderedWithoutMtmTail.push('ANC');
      idx += 2;
      if (
        idx + 1 < words.length &&
        words[idx] === 'chu' &&
        words[idx + 1] === 'dong'
      ) {
        idx += 2;
      }
      continue;
    }

    const phraseLen = matchPhraseAt(words, idx, MULTI_WORD_NOISE_PHRASES);
    if (phraseLen > 0) {
      idx += phraseLen;
      continue;
    }
    const mmParsed = parseMmToken(w, prev, next);
    if (mmParsed) {
      idx += mmParsed.consumed;
      continue;
    }
    const inchParsed = parseExplicitInchToken(w, next);
    if (inchParsed) {
      idx += inchParsed.consumed;
      continue;
    }
    const capParsed = parseCapacityTokenGb(w, next);
    if (capParsed) {
      idx += capParsed.consumed;
      continue;
    }
    if (w === 'wifi' || (w === 'wi' && next === 'fi')) {
      const step = w === 'wi' ? 2 : 1;
      const afterWifi = idx + step < words.length ? words[idx + step] : '';
      idx +=
        afterWifi === '6' || afterWifi === '6e' || afterWifi === '7'
          ? step + 1
          : step;
      continue;
    }
    if (
      w === '5g' ||
      w === '4g' ||
      w === 'lte' ||
      w === 'cellular' ||
      w === 'esim' ||
      w === 'gps' ||
      w === 'bluetooth'
    ) {
      idx += 1;
      continue;
    }
    if ((w === '5' || w === '4') && next === 'g') {
      idx += 2;
      continue;
    }
    if (SINGLE_WORD_NOISE.has(w)) {
      idx += 1;
      continue;
    }
    if (SOFT_MODEL_CONNECTOR_WORDS.has(w)) {
      if (w === 'series' || w === 'gen') {
        orderedWithSeriesConnectors.push(w);
      }
      idx += 1;
      continue;
    }
    // Skip bare Apple screen size here; we emit canonical `<chip> <size> inch` below.
    if (
      parsed.screenInch !== null &&
      /^\d{2}(?:\.\d)?$/.test(w) &&
      normalizeNominalScreenInch(Number(w)) === parsed.screenInch &&
      !NON_SCREEN_AFTER_WORDS.has(next ?? '') &&
      (words.includes('macbook') || words.includes('ipad'))
    ) {
      idx += 1;
      continue;
    }

    orderedModelAndTiers.push(w);
    orderedWithSeriesConnectors.push(w);
    if (!mtmTailParts.has(w)) {
      orderedWithoutMtmTail.push(w);
    }
    idx += 1;
  }

  // Re-hyphenate preserved MTM groups for a hyphen-preserved variant AND keep
  // a space-separated variant (for example "A715-59G-53RH" AND "15IRH11E 83Y9003VVN").
  let hyphenatedBase = orderedModelAndTiers.join(' ');
  for (let g = 0; g < parsed.mtmHyphenGroups.length; g += 1) {
    const group = parsed.mtmHyphenGroups[g]!;
    const spaced = group.join(' ');
    const hyphenated = group.join('-');
    if (hyphenatedBase.includes(spaced)) {
      hyphenatedBase = hyphenatedBase.replace(spaced, hyphenated);
    }
  }
  const spacedBase = orderedModelAndTiers.join(' ');
  const seriesConnectorBase = orderedWithSeriesConnectors.join(' ');
  const storageSuffix =
    parsed.storageGb !== null ? ` ${formatStorageLabel(parsed.storageGb)}` : '';
  const fiveGSuffix = parsed.connectivity === '5g' ? ' 5G' : '';
  const mmSuffix = parsed.mmSizes.length === 1 ? ` ${parsed.mmSizes[0]}mm` : '';
  const watchConnSuffix =
    parsed.connectivity === 'cellular_lte'
      ? ' LTE'
      : parsed.connectivity === 'gps_only'
        ? ' GPS'
        : '';

  // 1. Apple `<Model> <Chip> <Size> inch <Storage>` canonical layout
  //    (for example "MacBook Air M4 13 inch 256GB", "iPad Air M4 11 inch 128GB").
  if (parsed.screenInch !== null && parsed.appleChipWord !== null) {
    const withoutChip = orderedModelAndTiers.filter(
      (t) => t !== parsed.appleChipWord
    );
    const applePrefix = `${withoutChip.join(' ')} ${parsed.appleChipWord}`;
    pushCandidate(
      `${applePrefix} ${parsed.screenInch} inch${fiveGSuffix}${storageSuffix}`
    );
    pushCandidate(
      `${applePrefix} ${parsed.screenInch}-inch${fiveGSuffix}${storageSuffix}`
    );
    pushCandidate(`${applePrefix}${fiveGSuffix}`);
  }

  // 1b. Smartwatch millimeter + connectivity recall queries so queries such as
  //     "Apple Watch Series 11 42mm eSIM" or "Galaxy Watch 8 44mm GPS" recall
  //     dedicated mm/connectivity rows (preserving "Series"/"Gen" for ILIKE
  //     matches) before falling back to the base family.
  const watchRecallBase = seriesConnectorBase || hyphenatedBase;
  if (watchRecallBase && (mmSuffix || watchConnSuffix)) {
    if (mmSuffix && watchConnSuffix) {
      pushCandidate(`${watchRecallBase}${mmSuffix}${watchConnSuffix}`);
    }
    if (mmSuffix) {
      pushCandidate(`${watchRecallBase}${mmSuffix}`);
    }
    if (watchConnSuffix) {
      pushCandidate(`${watchRecallBase}${watchConnSuffix}`);
    }
    if (seriesConnectorBase && seriesConnectorBase !== hyphenatedBase) {
      pushCandidate(seriesConnectorBase);
    }
  }

  // 2. Soft-spec stripped query retaining 5G + Storage (e.g. "iPad A16 128GB",
  //    "Xiaomi Redmi Note 14 128GB", "Xiaomi Redmi Note 15 Pro 5G 256GB").
  if (hyphenatedBase) {
    pushCandidate(`${hyphenatedBase}${fiveGSuffix}${storageSuffix}`);
  }
  if (spacedBase && spacedBase !== hyphenatedBase) {
    pushCandidate(`${spacedBase}${fiveGSuffix}${storageSuffix}`);
  }
  // 2b. Also emit base + storage without 5G (e.g. "iPhone 16 128GB" from
  //     "iPhone 16 5G 128GB") because most smartphone catalog titles omit "5G".
  if (fiveGSuffix && storageSuffix && hyphenatedBase) {
    pushCandidate(`${hyphenatedBase}${storageSuffix}`);
  }

  // 3. Base model + 5G without storage.
  if (fiveGSuffix && hyphenatedBase) {
    pushCandidate(`${hyphenatedBase}${fiveGSuffix}`);
  }

  // 4. Base model without storage or connectivity qualifiers (recalls parent
  //    clusters and lets `filterAndRankMcpSearchCandidates` enforce strict guards).
  if (hyphenatedBase) {
    pushCandidate(hyphenatedBase);
  }
  if (spacedBase && spacedBase !== hyphenatedBase) {
    pushCandidate(spacedBase);
  }

  // 5. If Vietnamese `chong on` added `ANC`, also emit the base family name
  //    without `ANC` in case `ANC` is stored on `variant_name` or `slug`.
  if ((parsed.tierCounts.get('anc') ?? 0) > 0) {
    const withoutAnc = orderedModelAndTiers
      .filter((t) => t.toLowerCase() !== 'anc')
      .join(' ');
    if (withoutAnc) {
      pushCandidate(withoutAnc);
    }
  }

  // 6. Laptop MTM stem fallback without trailing regional part code
  //    (e.g. "Lenovo LOQ 15IRH11E" from "Lenovo LOQ 15IRH11E-83Y9003VVN").
  if (
    orderedWithoutMtmTail.length >= 2 &&
    orderedWithoutMtmTail.length < orderedModelAndTiers.length
  ) {
    pushCandidate(orderedWithoutMtmTail.join(' '));
  }

  // 7. Brand + chipset browse fallback (e.g. "Apple M4" -> "m4",
  //    "Xiaomi Snapdragon 8 Elite" -> "snapdragon 8 elite") when a device line
  //    noun sits between brand and chip in product titles.
  if (
    !parsed.hasSpecificModelIdentifier &&
    orderedModelAndTiers.length >= 2 &&
    BROAD_FAMILY_OR_BRAND_WORDS.has(orderedModelAndTiers[0]!) &&
    !DEVICE_PRODUCT_LINE_WORDS.has(orderedModelAndTiers[0]!)
  ) {
    pushCandidate(orderedModelAndTiers.slice(1).join(' '));
  }

  // 8. Optional alphanumeric spacing variants for custom readers that do not
  //    route through `rate-api.ts` `getMasterProducts`.
  if (options?.includeAlphanumericVariants) {
    const snapshot = [parsed.rawText, ...candidates];
    for (
      let s = 0;
      s < snapshot.length && candidates.length < maxQueries;
      s += 1
    ) {
      const variants = buildAlphanumericSearchVariants(snapshot[s]!, 4);
      for (let v = 0; v < variants.length; v += 1) {
        pushCandidate(variants[v]!);
      }
    }
  }

  return candidates;
}

interface ExtractedCandidateProfile {
  category: string;
  modelTermSet: Set<string>;
  tierCounts: Map<string, number>;
  ramGbs: Set<number>;
  storageGbs: Set<number>;
  flexibleCaps: Set<number>;
  screenInches: Set<number>;
  mmSizes: Set<string>;
  hasExplicit5g: boolean;
  hasExplicit4gOnlyIdentity: boolean;
  hasExplicit4gOrLte: boolean;
  hasExplicitCellularIdentity: boolean;
  hasExplicitWifiOnlyIdentity: boolean;
  hasExplicitGpsOnlyIdentity: boolean;
}

function isWifiWlanStandardGenerationAt(
  words: readonly string[],
  afterIdx: number
): boolean {
  if (afterIdx >= words.length) return false;
  const afterWifi = words[afterIdx]!;
  if (!WIFI_WLAN_STANDARD_GENERATIONS.has(afterWifi)) {
    return false;
  }
  const afterNext =
    afterIdx + 1 < words.length ? words[afterIdx + 1] : undefined;
  if (parseCapacityTokenGb(afterWifi, afterNext) !== null) {
    return false;
  }
  return true;
}

function hasStandaloneWifiQualifierToken(words: readonly string[]): boolean {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    const next = i + 1 < words.length ? words[i + 1] : undefined;
    if (w === 'wifi' || (w === 'wi' && next === 'fi')) {
      const step = w === 'wi' ? 2 : 1;
      if (!isWifiWlanStandardGenerationAt(words, i + step)) {
        return true;
      }
      i += step + 1;
      continue;
    }
    i += 1;
  }
  return false;
}

function countTierWordsInText(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  if (!text) return counts;
  const { words: rawWords } = foldToAsciiWordsAndMeta(text, MAX_FIELD_LEN);
  const words = canonicalizeModelWordSequence(rawWords);
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    const next = i + 1 < words.length ? words[i + 1] : undefined;
    if (
      (w === 'khong' || w === 'without' || w === 'no') &&
      (next === 'anc' ||
        ((next === 'chong' || next === 'khu') && words[i + 2] === 'on'))
    ) {
      i += next === 'anc' ? 2 : 3;
      continue;
    }
    if ((w === 'chong' || w === 'khu') && next === 'on') {
      counts.set('anc', (counts.get('anc') ?? 0) + 1);
      i += 2;
      continue;
    }
    if (VARIANT_TIER_WORDS.has(w) && !isCpuSubfamilyTierToken(words, i)) {
      counts.set(w, (counts.get(w) ?? 0) + 1);
    }
    i += 1;
  }
  return counts;
}

function extractCapacitiesFromLabeledSpecText(
  text: string,
  targetSet: Set<number>
): void {
  if (!text) return;
  const { words } = foldToAsciiWordsAndMeta(text, MAX_FIELD_LEN);
  let i = 0;
  while (i < words.length) {
    if (isGpuVramContext(words, i)) {
      i += 1;
      continue;
    }
    const next = i + 1 < words.length ? words[i + 1] : undefined;
    const cap = parseCapacityTokenGb(words[i]!, next);
    if (cap) {
      targetSet.add(cap.gb);
      i += cap.consumed;
      continue;
    }
    i += 1;
  }
}

function extractCandidateProfile(
  product: MasterProduct
): ExtractedCandidateProfile {
  const category = getMasterProductCategorySlug(product);
  const name = safeText(safeGetOwn(product, 'name'));
  const slug = safeText(safeGetOwn(product, 'slug'));
  const brand = safeText(safeGetOwn(product, 'brand'));
  const model = safeText(safeGetOwn(product, 'model'));
  const modelKey = safeText(safeGetOwn(product, 'model_key'));
  const variantName = safeText(safeGetOwn(product, 'variant_name'));

  const keySpecs = safeGetOwn(product, 'key_specs');
  const specifications = safeGetOwn(product, 'specifications');
  const specHardware = safeGetOwn(specifications, 'hardware');
  const specDisplay = safeGetOwn(specifications, 'display');
  const specCellular = safeGetOwn(specifications, 'cellular');

  const chipText = [
    safeText(safeGetOwn(keySpecs, 'chip')),
    safeText(safeGetOwn(keySpecs, 'chipset')),
    safeText(safeGetOwn(specHardware, 'chipset')),
  ]
    .filter(Boolean)
    .join(' ');

  // Count tier words strictly per full identity string (taking max across name,
  // slug, and brand+model so "MacBook Pro M4 Pro" counts 2 without double-counting
  // across name + slug, and CPU names like "Helio G200-Ultra" never pollute tiers).
  const tierSources = [
    name,
    slug.replace(/@.*$/, ''),
    brand && model ? `${brand} ${model}` : model,
  ].filter(Boolean);
  const tierCounts = new Map<string, number>();
  for (let s = 0; s < tierSources.length; s += 1) {
    const srcCounts = countTierWordsInText(tierSources[s]!);
    for (const [tier, cnt] of srcCounts.entries()) {
      const prevMax = tierCounts.get(tier) ?? 0;
      if (cnt > prevMax) tierCounts.set(tier, cnt);
    }
  }
  // Also allow explicit tier badges in `variant_name` (such as `variant_name: "ANC"`)
  // when `name` omitted them, capped at >= 1 rather than adding to `name`.
  if (variantName) {
    const varTiers = countTierWordsInText(variantName);
    for (const [tier, cnt] of varTiers.entries()) {
      if ((tierCounts.get(tier) ?? 0) === 0 && cnt > 0) {
        tierCounts.set(tier, cnt);
      }
    }
  }

  const identityCombined = [name, slug, brand, model, modelKey, variantName]
    .filter(Boolean)
    .join(' ');
  const { words: idWords } = foldToAsciiWordsAndMeta(
    `${identityCombined} ${chipText}`,
    MAX_FIELD_LEN * 2
  );
  const canonicalTerms = canonicalizeModelWordSequence(idWords);
  const modelTermSet = new Set<string>(canonicalTerms);

  // Extract structured RAM, storage, screen sizes, case sizes, and connectivity.
  const ramGbs = new Set<number>();
  const storageGbs = new Set<number>();
  const screenInches = new Set<number>();
  const mmSizes = new Set<string>();

  const directRam =
    safePositiveNumber(safeGetOwn(product, 'ram_gb')) ??
    safePositiveNumber(safeGetOwn(specHardware, 'ram_gb')) ??
    safePositiveNumber(safeGetOwn(keySpecs, 'ram_gb'));
  if (directRam !== null && STANDARD_CAPACITY_GB_TIERS.has(directRam)) {
    ramGbs.add(directRam);
  }

  const directStorage =
    safePositiveNumber(safeGetOwn(product, 'storage_gb')) ??
    safePositiveNumber(safeGetOwn(specHardware, 'storage_gb')) ??
    safePositiveNumber(safeGetOwn(keySpecs, 'storage_gb'));
  if (directStorage !== null && STANDARD_CAPACITY_GB_TIERS.has(directStorage)) {
    storageGbs.add(directStorage);
  }

  extractCapacitiesFromLabeledSpecText(
    safeText(safeGetOwn(keySpecs, 'ram')),
    ramGbs
  );
  extractCapacitiesFromLabeledSpecText(
    safeText(safeGetOwn(keySpecs, 'storage')),
    storageGbs
  );

  // Also inspect capacities in `name` / `slug` / `variant_name` when numeric
  // columns were omitted on test fixtures or legacy rows.
  const { words: titleWords } = foldToAsciiWordsAndMeta(
    [name, slug, variantName].filter(Boolean).join(' '),
    MAX_FIELD_LEN
  );
  const titleCaps: number[] = [];
  const consumedTitleLabelIndices = new Set<number>();
  for (let i = 0; i < titleWords.length; i += 1) {
    const w = titleWords[i]!;
    const prev = i >= 1 ? titleWords[i - 1] : undefined;
    const next = i + 1 < titleWords.length ? titleWords[i + 1] : undefined;

    const mm = parseMmToken(w, prev, next);
    if (mm) {
      mmSizes.add(mm.mm);
    }
    const inch = parseExplicitInchToken(w, next);
    if (inch) {
      screenInches.add(inch.inch);
    }
    if (!isGpuVramContext(titleWords, i)) {
      const cap = parseCapacityTokenGb(w, next);
      if (cap) {
        const role = classifyLabeledCapacityRole(
          titleWords,
          i,
          cap.consumed,
          cap.gb,
          consumedTitleLabelIndices
        );
        if (role === 'ram') {
          if (ramGbs.size === 0) ramGbs.add(cap.gb);
        } else if (role === 'storage') {
          if (storageGbs.size === 0) storageGbs.add(cap.gb);
        } else if (!titleCaps.includes(cap.gb)) {
          titleCaps.push(cap.gb);
        }
      }
    }
  }

  const flexibleCaps = new Set<number>();
  if (storageGbs.size === 0 && ramGbs.size === 0 && titleCaps.length > 0) {
    const sortedCaps = [...titleCaps].sort((a, b) => a - b);
    if (category === 'smartwatches') {
      storageGbs.add(sortedCaps[sortedCaps.length - 1]!);
    } else if (sortedCaps.length >= 2) {
      const low = sortedCaps[0]!;
      const high = sortedCaps[sortedCaps.length - 1]!;
      if (low <= 128 && high >= 64 && low < high) {
        ramGbs.add(low);
        storageGbs.add(high);
      } else {
        storageGbs.add(high);
      }
    } else {
      const single = sortedCaps[0]!;
      if (category === 'laptops') {
        if (single >= 128) {
          storageGbs.add(single);
        } else if (single <= 48) {
          ramGbs.add(single);
        } else {
          flexibleCaps.add(single);
        }
      } else if (single >= 64) {
        storageGbs.add(single);
      } else if (single <= 24) {
        ramGbs.add(single);
      } else {
        flexibleCaps.add(single);
      }
    }
  } else if (storageGbs.size === 0 && ramGbs.size > 0 && titleCaps.length > 0) {
    const maxRam = Math.max(...ramGbs);
    const higher = titleCaps.filter((c) => c > maxRam).sort((a, b) => a - b);
    if (higher.length > 0) {
      storageGbs.add(higher[higher.length - 1]!);
    }
  } else if (ramGbs.size === 0 && storageGbs.size > 0 && titleCaps.length > 0) {
    const minStorage = Math.min(...storageGbs);
    const lower = titleCaps
      .filter((c) => c <= 128 && c < minStorage)
      .sort((a, b) => a - b);
    if (lower.length > 0) {
      ramGbs.add(lower[0]!);
    }
  }

  // Also recognize bare Apple MacBook / iPad Air / iPad Pro screen diagonals
  // (for example "Apple MacBook Air M4 15 256GB") before falling back to
  // numeric `screen_size_inch`.
  if (screenInches.size === 0) {
    const bareAppleInches = extractBareAppleScreenInches(
      canonicalizeModelWordSequence(titleWords)
    );
    for (let b = 0; b < bareAppleInches.length; b += 1) {
      screenInches.add(bareAppleInches[b]!);
    }
  }
  if (screenInches.size === 0) {
    const directDiagonal =
      safePositiveNumber(safeGetOwn(product, 'screen_size_inch')) ??
      safePositiveNumber(safeGetOwn(specDisplay, 'size_inch'));
    if (directDiagonal !== null) {
      const normInch = normalizeNominalScreenInch(directDiagonal);
      if (normInch !== null) {
        screenInches.add(normInch);
      }
    }
  }

  // Connectivity markers on product identity & cellular specs (never `wlan`!).
  const idWordSet = new Set<string>(titleWords);
  const keySpecConnText = [
    safeText(safeGetOwn(keySpecs, 'connectivity')),
    safeText(safeGetOwn(keySpecs, 'network')),
    safeText(safeGetOwn(keySpecs, 'cellular')),
    safeText(safeGetOwn(specCellular, 'technology')),
  ]
    .filter(Boolean)
    .join(' ');
  const { words: connWords } = foldToAsciiWordsAndMeta(
    keySpecConnText,
    MAX_FIELD_LEN
  );
  const connWordSet = new Set<string>(connWords);

  const has5gFlag =
    safeBoolean(safeGetOwn(product, 'has_5g')) === true ||
    safeBoolean(safeGetOwn(specCellular, 'has_5g')) === true;
  const hasExplicitNo5gFlag =
    safeBoolean(safeGetOwn(product, 'has_5g')) === false ||
    safeBoolean(safeGetOwn(specCellular, 'has_5g')) === false;

  const hasExplicit5g =
    has5gFlag || idWordSet.has('5g') || connWordSet.has('5g');
  const hasExplicit4gOnlyIdentity =
    !hasExplicit5g &&
    (hasExplicitNo5gFlag ||
      idWordSet.has('4g') ||
      idWordSet.has('lte') ||
      connWordSet.has('4g') ||
      connWordSet.has('lte'));
  const hasExplicit4gOrLte =
    idWordSet.has('4g') ||
    idWordSet.has('lte') ||
    idWordSet.has('cellular') ||
    idWordSet.has('esim') ||
    connWordSet.has('lte') ||
    connWordSet.has('4g');
  const hasExplicitCellularIdentity =
    has5gFlag ||
    idWordSet.has('5g') ||
    idWordSet.has('4g') ||
    idWordSet.has('lte') ||
    idWordSet.has('cellular') ||
    idWordSet.has('esim');
  const wifiIdentitySources = [
    name,
    slug.replace(/@.*$/, ''),
    variantName,
  ].filter(Boolean);
  const hasStandaloneWifiOnProduct = wifiIdentitySources.some((src) =>
    hasStandaloneWifiQualifierToken(
      foldToAsciiWordsAndMeta(src, MAX_FIELD_LEN).words
    )
  );
  const hasExplicitWifiOnlyIdentity =
    !hasExplicitCellularIdentity && hasStandaloneWifiOnProduct;
  const hasExplicitGpsOnlyIdentity =
    !hasExplicitCellularIdentity &&
    (idWordSet.has('gps') || idWordSet.has('bluetooth'));

  return {
    category,
    modelTermSet,
    tierCounts,
    ramGbs,
    storageGbs,
    flexibleCaps,
    screenInches,
    mmSizes,
    hasExplicit5g,
    hasExplicit4gOnlyIdentity,
    hasExplicit4gOrLte,
    hasExplicitCellularIdentity,
    hasExplicitWifiOnlyIdentity,
    hasExplicitGpsOnlyIdentity,
  };
}

interface OfferSpecSignals {
  isAccessory: boolean;
  terms: Set<string>;
  ramGbs: Set<number>;
  storageGbs: Set<number>;
  flexibleCaps: Set<number>;
  screenInches: Set<number>;
  mmSizes: Set<string>;
  has5g: boolean;
  has4gExplicit: boolean;
  has4gOrLte: boolean;
  hasCellular: boolean;
  hasWifi: boolean;
  hasGpsOrBt: boolean;
}

function isAccessoryTokenMatchAt(
  words: readonly string[],
  idx: number,
  category: string
): number {
  const phraseLen = matchPhraseAt(words, idx, ACCESSORY_NOISE_PHRASES);
  if (phraseLen > 0) {
    return phraseLen;
  }
  const word = words[idx]!;
  if (!ACCESSORY_SINGLE_WORDS.has(word)) {
    return 0;
  }
  const prev = idx >= 1 ? words[idx - 1]! : '';
  const prev2 = idx >= 2 ? words[idx - 2] : undefined;
  const next = idx + 1 < words.length ? words[idx + 1]! : '';

  if (word === 'case') {
    if (NON_ACCESSORY_CASE_PREFIX_WORDS.has(prev)) {
      return 0;
    }
    if (idx >= 1 && parseMmToken(prev, prev2, word) !== null) {
      return 0;
    }
    if (
      category === 'earbuds' &&
      prev === 'magsafe' &&
      next !== 'for' &&
      next !== 'cho' &&
      words.slice(0, idx).includes('airpods')
    ) {
      return 0;
    }
  } else if (word === 'band') {
    if (NON_ACCESSORY_BAND_PREFIX_WORDS.has(prev)) {
      return 0;
    }
  }
  return 1;
}

/**
 * Classifies whether an offer title represents a standalone accessory listing
 * (e.g. "Op lung Xiaomi Redmi Note 15 Pro", "Case for iPhone 16", "Day deo Watch8")
 * rather than a primary device offer mentioning bundled gifts or in-box components
 * (e.g. "Xiaomi Redmi Note 15 Pro 5G 8GB 256GB tang op lung",
 * "iPad A16 WiFi 128GB kem bao da", "AirPods 4 USB-C Charging Case",
 * "Apple Watch Series 11 42mm Aluminum Case with Sport Band").
 */
function isStandaloneAccessoryOfferTitle(
  words: readonly string[],
  category: string
): boolean {
  let hasSubstantiveDeviceToken = false;
  let activeGiftClauseStart = -1;
  let activeInclusionClauseStart = -1;

  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    const next = i + 1 < words.length ? words[i + 1] : '';

    if (hasSubstantiveDeviceToken) {
      if (
        PROMO_GIFT_INTRODUCER_WORDS.has(w) ||
        (w === 'khuyen' && next === 'mai')
      ) {
        if (activeGiftClauseStart === -1) {
          activeGiftClauseStart = i;
        }
      } else if (BOX_INCLUSION_INTRODUCER_WORDS.has(w)) {
        activeInclusionClauseStart = i;
      }
    }

    const accLen = isAccessoryTokenMatchAt(words, i, category);
    if (accLen > 0) {
      const coveredByPromoGift =
        activeGiftClauseStart !== -1 && i > activeGiftClauseStart;
      const coveredByInclusion =
        activeInclusionClauseStart !== -1 &&
        i > activeInclusionClauseStart &&
        i - activeInclusionClauseStart <= 6;
      if (!coveredByPromoGift && !coveredByInclusion) {
        return true;
      }
      i += accLen - 1;
      continue;
    }

    if (
      !hasSubstantiveDeviceToken &&
      !PROMO_PREAMBLE_FILLER_WORDS.has(w) &&
      !PROMO_GIFT_INTRODUCER_WORDS.has(w) &&
      !BOX_INCLUSION_INTRODUCER_WORDS.has(w) &&
      !(isPureDigits(w) && w.length <= 2)
    ) {
      hasSubstantiveDeviceToken = true;
    }
  }

  return false;
}

function inspectOfferTitleSignals(
  rawTitle: string,
  category: string
): OfferSpecSignals {
  const { words } = foldToAsciiWordsAndMeta(rawTitle, MAX_FIELD_LEN);
  const isAccessory = isStandaloneAccessoryOfferTitle(words, category);

  const canonicalWords = canonicalizeModelWordSequence(words);
  const terms = new Set<string>(canonicalWords);
  const ramGbs = new Set<number>();
  const storageGbs = new Set<number>();
  const screenInches = new Set<number>();
  const unlabeledCaps: number[] = [];
  const consumedLabelIndices = new Set<number>();
  const mmSizes = new Set<string>();
  let has5g = false;
  let has4gExplicit = false;
  let has4gOrLte = false;
  let hasWifi = false;
  let hasGpsOrBt = false;

  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    const prev = i >= 1 ? words[i - 1] : undefined;
    const next = i + 1 < words.length ? words[i + 1] : undefined;

    const mm = parseMmToken(w, prev, next);
    if (mm) {
      mmSizes.add(mm.mm);
      i += mm.consumed;
      continue;
    }
    const inch = parseExplicitInchToken(w, next);
    if (inch) {
      screenInches.add(inch.inch);
      i += inch.consumed;
      continue;
    }
    if (!isGpuVramContext(words, i)) {
      const cap = parseCapacityTokenGb(w, next);
      if (cap) {
        const role = classifyLabeledCapacityRole(
          words,
          i,
          cap.consumed,
          cap.gb,
          consumedLabelIndices
        );
        if (role === 'ram') {
          ramGbs.add(cap.gb);
        } else if (role === 'storage') {
          storageGbs.add(cap.gb);
        } else {
          unlabeledCaps.push(cap.gb);
        }
        i += cap.consumed;
        continue;
      }
    }
    if (w === 'wifi' || (w === 'wi' && next === 'fi')) {
      const step = w === 'wi' ? 2 : 1;
      if (isWifiWlanStandardGenerationAt(words, i + step)) {
        i += step + 1;
        continue;
      }
      hasWifi = true;
      i += step;
      continue;
    }
    if (w === '5g' || (w === '5' && next === 'g')) {
      has5g = true;
      i += w === '5' ? 2 : 1;
      continue;
    }
    if (w === '4g' || (w === '4' && next === 'g')) {
      has4gExplicit = true;
      has4gOrLte = true;
      i += w === '4' ? 2 : 1;
      continue;
    }
    if (w === 'lte') {
      has4gExplicit = true;
      has4gOrLte = true;
      i += 1;
      continue;
    }
    if (w === 'cellular' || w === 'esim') {
      has4gOrLte = true;
      i += 1;
      continue;
    }
    if (w === 'gps' || w === 'bluetooth') {
      hasGpsOrBt = true;
      i += 1;
      continue;
    }
    i += 1;
  }

  if (unlabeledCaps.length >= 2) {
    const sorted = [...new Set(unlabeledCaps)].sort((a, b) => a - b);
    if (sorted.length >= 2) {
      const low = sorted[0]!;
      const high = sorted[sorted.length - 1]!;
      if (low <= 128 && high >= 64 && low < high) {
        ramGbs.add(low);
        storageGbs.add(high);
      } else {
        storageGbs.add(high);
      }
    } else if (sorted.length === 1) {
      unlabeledCaps.length = 1;
      unlabeledCaps[0] = sorted[0]!;
    }
  }
  const flexibleCaps = new Set<number>();
  if (unlabeledCaps.length === 1) {
    const single = unlabeledCaps[0]!;
    if (
      ramGbs.size > 0 &&
      storageGbs.size === 0 &&
      single > Math.max(...ramGbs)
    ) {
      storageGbs.add(single);
    } else if (
      storageGbs.size > 0 &&
      ramGbs.size === 0 &&
      single < Math.min(...storageGbs)
    ) {
      ramGbs.add(single);
    } else if (category === 'smartwatches') {
      storageGbs.add(single);
    } else if (category === 'laptops') {
      if (single >= 128) {
        storageGbs.add(single);
      } else if (single <= 48) {
        ramGbs.add(single);
      } else {
        flexibleCaps.add(single);
      }
    } else if (single >= 64) {
      storageGbs.add(single);
    } else if (single <= 24) {
      ramGbs.add(single);
    } else {
      flexibleCaps.add(single);
    }
  }

  if (screenInches.size === 0) {
    const bareAppleInches = extractBareAppleScreenInches(canonicalWords);
    for (let b = 0; b < bareAppleInches.length; b += 1) {
      screenInches.add(bareAppleInches[b]!);
    }
  }

  return {
    isAccessory,
    terms,
    ramGbs,
    storageGbs,
    flexibleCaps,
    screenInches,
    mmSizes,
    has5g,
    has4gExplicit,
    has4gOrLte,
    hasCellular: has5g || has4gOrLte,
    hasWifi,
    hasGpsOrBt,
  };
}

function checkTierConflict(
  parsedQuery: ParsedMcpSearchQuery,
  profile: ExtractedCandidateProfile
): boolean {
  if (parsedQuery.forbidsAnc && (profile.tierCounts.get('anc') ?? 0) > 0) {
    return true;
  }

  // Every tier explicitly requested in the query must exist on the candidate.
  for (const [tier, reqCount] of parsedQuery.tierCounts.entries()) {
    if ((profile.tierCounts.get(tier) ?? 0) < reqCount) {
      return true;
    }
  }

  // When the query pins a specific model/generation/chip (e.g. "iPhone 16",
  // "Redmi Pad 2", "AirPods 4", "Forerunner 165", "MacBook Pro M4"), reject
  // any candidate carrying extra unrequested sibling tier words ("Pro", "Plus",
  // "Max", "Ultra", "ANC", "Music", "Classic", "FE", "Mini", "SE", "Lite", ...).
  if (parsedQuery.hasSpecificModelIdentifier) {
    for (const [tier, candCount] of profile.tierCounts.entries()) {
      const reqCount = parsedQuery.tierCounts.get(tier) ?? 0;
      if (candCount !== reqCount) {
        return true;
      }
    }
  }

  return false;
}

function isIncompleteSeriesPrefixTerm(term: string): boolean {
  return term.length === 1 && SINGLE_LETTER_SERIES_PREFIXES.has(term);
}

/**
 * Matches a required core query term against a candidate's canonical model
 * tokens. Preserves strict token equality for fully specified models (`s25`,
 * `a56`, `16`, `pro`, `ultra`) while allowing incomplete single-letter series
 * prefixes (`s` -> `s25`, `a` -> `a56`, `x` -> `x8`) to match series-digit
 * tokens without false-matching alphabetic words (`s` never matches `samsung`).
 */
function candidateTermSetMatchesCoreTerm(
  termSet: ReadonlySet<string>,
  term: string
): boolean {
  if (termSet.has(term)) return true;
  if (!isIncompleteSeriesPrefixTerm(term)) return false;
  for (const candidateTerm of termSet) {
    if (
      candidateTerm.length > 1 &&
      candidateTerm.startsWith(term) &&
      candidateTerm.charCodeAt(1) >= 48 &&
      candidateTerm.charCodeAt(1) <= 57
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Fast product-level conflict check (runnable BEFORE loading offers) that
 * returns `true` only when a candidate has an unambiguous product-level
 * conflict that no offer listing could rescue.
 */
export function hasDefinitiveProductLevelConflict(
  parsedQuery: ParsedMcpSearchQuery,
  product: MasterProduct
): boolean {
  if (!parsedQuery.rawText || parsedQuery.hasReplacementChar) {
    return false;
  }
  const profile = extractCandidateProfile(product);
  if (!TECH_DEVICE_CATEGORIES.has(profile.category)) {
    return false;
  }
  if (
    parsedQuery.categoryHint === 'all' &&
    parsedQuery.inferredTechCategory !== null &&
    profile.category !== parsedQuery.inferredTechCategory
  ) {
    return true;
  }

  // 1. Strict variant-family tier conflict ("Pro" vs base, "ANC" vs base, etc.).
  if (checkTierConflict(parsedQuery, profile)) {
    return true;
  }

  // 2. Core model terms (excluding trailing laptop MTM part codes that might
  //    appear only on offer titles; primary model/series/generation words must
  //    appear on the product itself).
  const mtmTailParts = new Set<string>();
  for (let g = 0; g < parsedQuery.mtmHyphenGroups.length; g += 1) {
    const grp = parsedQuery.mtmHyphenGroups[g]!;
    for (let k = 1; k < grp.length; k += 1) {
      mtmTailParts.add(grp[k]!);
    }
  }
  for (let i = 0; i < parsedQuery.coreTerms.length; i += 1) {
    const term = parsedQuery.coreTerms[i]!;
    if (mtmTailParts.has(term)) continue;
    if (!candidateTermSetMatchesCoreTerm(profile.modelTermSet, term)) {
      return true;
    }
  }

  // 3. Explicit fixed storage conflict (e.g. query 128GB vs product 256GB).
  if (
    parsedQuery.storageGb !== null &&
    profile.storageGbs.size > 0 &&
    !profile.storageGbs.has(parsedQuery.storageGb)
  ) {
    return true;
  }

  // 4. Explicit fixed RAM conflict (when product itself declares fixed RAM(s)
  //    and none match query.ramGb).
  if (
    parsedQuery.ramGb !== null &&
    profile.ramGbs.size > 0 &&
    !profile.ramGbs.has(parsedQuery.ramGb)
  ) {
    return true;
  }

  // 4b. Flexible capacity conflict when both RAM and storage are fixed on the
  //     master product and neither matches `flexibleCapacityGb`.
  if (
    parsedQuery.flexibleCapacityGb !== null &&
    profile.ramGbs.size > 0 &&
    !profile.ramGbs.has(parsedQuery.flexibleCapacityGb) &&
    profile.storageGbs.size > 0 &&
    !profile.storageGbs.has(parsedQuery.flexibleCapacityGb)
  ) {
    return true;
  }

  // 5. Explicit screen-size conflict (e.g. MacBook Air 13 vs 15-inch, iPad Air 11 vs 13-inch).
  if (
    parsedQuery.screenInch !== null &&
    profile.screenInches.size > 0 &&
    !profile.screenInches.has(parsedQuery.screenInch)
  ) {
    return true;
  }

  // 6. Explicit millimeter case-size conflict on the master product itself
  //    (e.g. 42mm query vs 46mm master product).
  if (parsedQuery.mmSizes.length > 0 && profile.mmSizes.size > 0) {
    const hasRequestedMm = parsedQuery.mmSizes.some((mm) =>
      profile.mmSizes.has(mm)
    );
    if (!hasRequestedMm) {
      return true;
    }
  }

  // 7. Definitive product-level connectivity conflicts:
  //    - WiFi-only query on tablet/watch rejects explicit cellular master ("5G", "LTE", "Cellular", "4G").
  //    - 4G-only query rejects explicit 5G, WiFi-only, or GPS-only watch master.
  //    - GPS-only watch query rejects explicit cellular master ("Watch 44mm GPS" vs "Watch 44mm LTE").
  //    - Cellular/LTE/eSIM query rejects explicit WiFi-only or GPS/Bluetooth-only watch master
  //      even when millimeter case size already matches ("Watch 42mm LTE" vs "Watch 42mm GPS").
  //    - 5G query rejects master whose own title explicitly declares WiFi-only, 4G-only, or GPS-only watch.
  if (
    parsedQuery.connectivity === 'wifi_only' &&
    (profile.category === 'tablets' || profile.category === 'smartwatches') &&
    profile.hasExplicitCellularIdentity
  ) {
    return true;
  }
  if (
    parsedQuery.connectivity === '4g_only' &&
    (profile.hasExplicit5g ||
      profile.hasExplicitWifiOnlyIdentity ||
      (profile.category === 'smartwatches' &&
        profile.hasExplicitGpsOnlyIdentity))
  ) {
    return true;
  }
  if (
    parsedQuery.connectivity === 'gps_only' &&
    profile.category === 'smartwatches' &&
    profile.hasExplicitCellularIdentity
  ) {
    return true;
  }
  if (
    parsedQuery.connectivity === 'cellular_lte' &&
    (profile.hasExplicitWifiOnlyIdentity ||
      (profile.category === 'smartwatches' &&
        profile.hasExplicitGpsOnlyIdentity))
  ) {
    return true;
  }
  if (
    parsedQuery.connectivity === '5g' &&
    (profile.hasExplicitWifiOnlyIdentity ||
      (profile.category === 'smartphones' &&
        profile.hasExplicit4gOnlyIdentity) ||
      (profile.category === 'smartwatches' &&
        profile.hasExplicitGpsOnlyIdentity))
  ) {
    return true;
  }

  return false;
}

function hasValidPositiveOfferPrice(offer: MerchantOffer): boolean {
  const raw = safeGetOwn(offer, 'price_current');
  let n = NaN;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    if (raw.length <= 64 && !/\p{Cc}/u.test(raw)) {
      const trimmed = raw.trim();
      if (
        trimmed.length > 0 &&
        trimmed.length <= 32 &&
        !/^[+-]?0[xbo]/i.test(trimmed)
      ) {
        n = Number(trimmed);
      }
    }
  }
  return Number.isFinite(n) && n > 0 && n <= MAX_VALID_VND_PRICE;
}

function getPlausibleActiveOffers(
  rawOffers: readonly MerchantOffer[]
): MerchantOffer[] {
  const inStock: MerchantOffer[] = [];
  for (let i = 0; i < rawOffers.length && i < MAX_OFFERS_PER_PRODUCT; i += 1) {
    const offer = rawOffers[i]!;
    if (!isPlainRecord(offer)) continue;
    if (
      isOfferUnavailable(offer) ||
      !isOfferCurrent(offer) ||
      !hasValidPositiveOfferPrice(offer)
    ) {
      continue;
    }
    inStock.push(offer);
  }
  if (inStock.length === 0) return [];
  try {
    return plausibleOffers(inStock);
  } catch {
    return inStock;
  }
}

interface ScopedProductSpecOffersResult {
  matches: boolean;
  scopedOffers: MerchantOffer[];
  specScopePin: string | null;
  hasConfirmed5g: boolean;
}

function connectivityToPinSegment(
  connectivity: McpConnectivityRequirement
): string | null {
  switch (connectivity) {
    case 'wifi_only':
      return 'wifi';
    case '5g':
      return '5g';
    case '4g_only':
      return '4g';
    case 'cellular_lte':
      return 'lte';
    case 'gps_only':
      return 'gps';
    default:
      return null;
  }
}

function pinSegmentToConnectivity(
  token: string
): McpConnectivityRequirement | null {
  switch (token) {
    case 'wifi':
      return 'wifi_only';
    case '5g':
      return '5g';
    case '4g':
      return '4g_only';
    case 'lte':
    case 'cellular':
    case 'esim':
      return 'cellular_lte';
    case 'gps':
    case 'bluetooth':
      return 'gps_only';
    default:
      return null;
  }
}

/**
 * Formats a canonical `@<spec-pin>` suffix (e.g. `ram-12gb`, `rom-256gb`,
 * `wifi`, `ram-8gb-rom-256gb-wifi`) for multi-variant parent products whose
 * offers were disambiguated by RAM, storage, millimeter size, or connectivity.
 */
export function buildMcpSpecScopePinSuffix(params: {
  ramGb?: number | null;
  storageGb?: number | null;
  mmSize?: string | null;
  screenInch?: number | null;
  partTerms?: readonly string[];
  connectivity?: McpConnectivityRequirement;
}): string | null {
  const segments: string[] = [];
  const ramGb = params.ramGb ?? null;
  if (
    typeof ramGb === 'number' &&
    ramGb <= 128 &&
    STANDARD_CAPACITY_GB_TIERS.has(ramGb)
  ) {
    segments.push(`ram-${ramGb}gb`);
  }
  const storageGb = params.storageGb ?? null;
  if (
    typeof storageGb === 'number' &&
    STANDARD_CAPACITY_GB_TIERS.has(storageGb)
  ) {
    segments.push(`rom-${storageGb}gb`);
  }
  const mmSize = params.mmSize ?? null;
  if (typeof mmSize === 'string' && /^\d{2}$/.test(mmSize)) {
    const mmNum = Number(mmSize);
    if (mmNum >= MIN_SMARTWATCH_MM && mmNum <= MAX_SMARTWATCH_MM) {
      segments.push(`mm-${mmSize}`);
    }
  }
  const screenInch = params.screenInch ?? null;
  if (
    typeof screenInch === 'number' &&
    VALID_NOMINAL_SCREEN_INCHES.has(screenInch)
  ) {
    segments.push(`inch-${screenInch}`);
  }
  const connSeg = connectivityToPinSegment(params.connectivity ?? 'neutral');
  const reservedConnLen = connSeg ? connSeg.length + 1 : 0;
  const reservedConnParts = connSeg ? 1 : 0;
  let hyphenPartCount = segments.reduce(
    (sum, seg) => sum + seg.split('-').length,
    0
  );
  let currentLen =
    segments.reduce((sum, seg) => sum + seg.length, 0) +
    Math.max(0, segments.length - 1);

  if (params.partTerms && params.partTerms.length > 0) {
    const seenParts = new Set<string>();
    for (let p = 0; p < params.partTerms.length && seenParts.size < 4; p += 1) {
      const cleanPart = params.partTerms[p]!.trim().toLowerCase();
      if (
        /^[a-z0-9]{2,24}$/.test(cleanPart) &&
        !UNSAFE_PROP_KEYS.has(cleanPart) &&
        !seenParts.has(cleanPart)
      ) {
        const candidateSeg = `part-${cleanPart}`;
        const addLen = (segments.length > 0 ? 1 : 0) + candidateSeg.length;
        if (
          hyphenPartCount + 2 + reservedConnParts > 12 ||
          currentLen + addLen + reservedConnLen > 64
        ) {
          break;
        }
        seenParts.add(cleanPart);
        segments.push(candidateSeg);
        hyphenPartCount += 2;
        currentLen += addLen;
      }
    }
  }
  if (connSeg) {
    segments.push(connSeg);
  }
  if (segments.length === 0) return null;
  const joined = segments.join('-');
  return joined.length >= 2 && joined.length <= 64 ? joined : null;
}

/**
 * Parses a `<baseSlug>@<specPin>` identifier emitted by `search_verified_catalog`
 * (e.g. `xiaomi-redmi-note-15-pro-5g-256gb@ram-12gb`, `apple-ipad-a16-128gb@wifi`,
 * or `lenovo-loq-15irh11e-512gb@part-83y9003vvn`).
 * Returns `null` for bare Item storage pins (`iphone-16-pro-max@256gb`),
 * smartwatch millimeter pins (`samsung-galaxy-watch8-32gb@44mm`), or unknown pins.
 */
export function parseMcpSpecScopePin(
  rawToken: unknown
): McpSpecScopePin | null {
  if (typeof rawToken !== 'string') return null;
  const trimmed = rawToken.trim();
  if (!trimmed || trimmed.length > 185) return null;
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0 || trimmed.indexOf('@', atIdx + 1) !== -1) return null;

  const baseSlug = trimmed.slice(0, atIdx);
  const rawPin = trimmed.slice(atIdx + 1);
  if (
    baseSlug.length > 120 ||
    rawPin.length < 2 ||
    rawPin.length > 64 ||
    UNSAFE_PROP_KEYS.has(baseSlug.toLowerCase()) ||
    UNSAFE_PROP_KEYS.has(rawPin.toLowerCase()) ||
    !/^[a-zA-Z0-9._-]+$/.test(baseSlug) ||
    !/^[a-zA-Z0-9-]+$/.test(rawPin)
  ) {
    return null;
  }

  const parts = rawPin
    .toLowerCase()
    .split('-')
    .filter((p) => p.length > 0);
  if (parts.length === 0 || parts.length > 12) return null;

  let ramGb: number | null = null;
  let storageGb: number | null = null;
  let mmSize: string | null = null;
  let screenInch: number | null = null;
  const partTerms: string[] = [];
  let connectivity: McpConnectivityRequirement = 'neutral';

  let i = 0;
  while (i < parts.length) {
    const part = parts[i]!;
    const next = i + 1 < parts.length ? parts[i + 1]! : '';

    if (part === 'ram' || (part.startsWith('ram') && part.length > 3)) {
      if (ramGb !== null) return null;
      const valToken = part === 'ram' ? next : part.slice(3);
      const step = part === 'ram' ? 2 : 1;
      if (step === 2 && !next) return null;
      if (!valToken.endsWith('gb')) return null;
      const numStr = valToken.slice(0, -2);
      if (!isPureDigits(numStr)) return null;
      const gb = Number(numStr);
      if (!STANDARD_CAPACITY_GB_TIERS.has(gb) || gb > 128) return null;
      ramGb = gb;
      i += step;
      continue;
    }

    if (part === 'rom' || (part.startsWith('rom') && part.length > 3)) {
      if (storageGb !== null) return null;
      const valToken = part === 'rom' ? next : part.slice(3);
      const step = part === 'rom' ? 2 : 1;
      if (step === 2 && !next) return null;
      let gb = NaN;
      if (valToken.endsWith('gb')) {
        const numStr = valToken.slice(0, -2);
        if (isPureDigits(numStr)) gb = Number(numStr);
      } else if (valToken.endsWith('tb')) {
        const numStr = valToken.slice(0, -2);
        if (isPureDigits(numStr)) gb = Number(numStr) * 1024;
      }
      if (!STANDARD_CAPACITY_GB_TIERS.has(gb)) return null;
      storageGb = gb;
      i += step;
      continue;
    }

    if (part === 'mm' || (part.startsWith('mm') && part.length > 2)) {
      if (mmSize !== null) return null;
      const valToken = part === 'mm' ? next : part.slice(2);
      const step = part === 'mm' ? 2 : 1;
      if (step === 2 && !next) return null;
      if (!/^\d{2}$/.test(valToken)) return null;
      const mmNum = Number(valToken);
      if (mmNum < MIN_SMARTWATCH_MM || mmNum > MAX_SMARTWATCH_MM) return null;
      mmSize = valToken;
      i += step;
      continue;
    }

    if (part === 'inch' || (part.startsWith('inch') && part.length > 4)) {
      if (screenInch !== null) return null;
      const valToken = part === 'inch' ? next : part.slice(4);
      const step = part === 'inch' ? 2 : 1;
      if (step === 2 && !next) return null;
      if (!/^\d{2}$/.test(valToken)) return null;
      const inchNum = Number(valToken);
      if (!VALID_NOMINAL_SCREEN_INCHES.has(inchNum)) return null;
      screenInch = inchNum;
      i += step;
      continue;
    }

    if (part === 'part') {
      if (
        !next ||
        partTerms.length >= 4 ||
        !/^[a-z0-9]{2,24}$/.test(next) ||
        UNSAFE_PROP_KEYS.has(next)
      ) {
        return null;
      }
      if (!partTerms.includes(next)) {
        partTerms.push(next);
      }
      i += 2;
      continue;
    }

    const conn = pinSegmentToConnectivity(part);
    if (conn !== null) {
      if (connectivity !== 'neutral') return null;
      connectivity = conn;
      i += 1;
      continue;
    }

    return null;
  }

  const canonicalPin = buildMcpSpecScopePinSuffix({
    ramGb,
    storageGb,
    mmSize,
    screenInch,
    partTerms,
    connectivity,
  });
  if (!canonicalPin) return null;

  return {
    baseSlug,
    pin: canonicalPin,
    ramGb,
    storageGb,
    mmSize,
    screenInch,
    partTerms,
    connectivity,
  };
}

/**
 * Checks whether a directly resolved variant slug already encodes every
 * qualifier requested by `pin` (mirroring `slugCarriesMillimeterSize`).
 */
export function slugSatisfiesMcpSpecPin(
  variantSlug: string,
  pin: McpSpecScopePin
): boolean {
  if (typeof variantSlug !== 'string' || !variantSlug) return false;
  const { words } = foldToAsciiWordsAndMeta(variantSlug, 160);
  const canonicalWords = canonicalizeModelWordSequence(words);
  const wordSet = new Set<string>(words);
  const canonicalWordSet = new Set<string>(canonicalWords);
  if (pin.ramGb !== null && !wordSet.has(`${pin.ramGb}gb`)) {
    return false;
  }
  if (pin.storageGb !== null) {
    const hasGb = wordSet.has(`${pin.storageGb}gb`);
    const hasTb =
      pin.storageGb >= 1024 &&
      pin.storageGb % 1024 === 0 &&
      wordSet.has(`${pin.storageGb / 1024}tb`);
    if (!hasGb && !hasTb) return false;
  }
  if (
    pin.mmSize !== null &&
    !wordSet.has(`${pin.mmSize}mm`) &&
    !wordSet.has(pin.mmSize)
  ) {
    return false;
  }
  if (pin.screenInch !== null) {
    const slugInches = new Set<number>();
    for (let i = 0; i < words.length; i += 1) {
      const explicitInch = parseExplicitInchToken(
        words[i]!,
        i + 1 < words.length ? words[i + 1] : undefined
      );
      if (explicitInch) slugInches.add(explicitInch.inch);
    }
    if (slugInches.size === 0) {
      for (const bareInch of extractBareAppleScreenInches(canonicalWords)) {
        slugInches.add(bareInch);
      }
    }
    if (!slugInches.has(pin.screenInch)) {
      return false;
    }
  }
  for (let p = 0; p < pin.partTerms.length; p += 1) {
    if (!canonicalWordSet.has(pin.partTerms[p]!)) {
      return false;
    }
  }
  if (pin.connectivity === '5g' && !wordSet.has('5g')) return false;
  if (
    pin.connectivity === '4g_only' &&
    (!wordSet.has('4g') || wordSet.has('5g'))
  ) {
    return false;
  }
  if (
    pin.connectivity === 'cellular_lte' &&
    !wordSet.has('lte') &&
    !wordSet.has('cellular') &&
    !wordSet.has('esim') &&
    !wordSet.has('5g') &&
    !wordSet.has('4g')
  ) {
    return false;
  }
  if (
    pin.connectivity === 'wifi_only' &&
    (!hasStandaloneWifiQualifierToken(words) ||
      wordSet.has('5g') ||
      wordSet.has('4g') ||
      wordSet.has('lte') ||
      wordSet.has('cellular') ||
      wordSet.has('esim'))
  ) {
    return false;
  }
  if (
    pin.connectivity === 'gps_only' &&
    ((!wordSet.has('gps') && !wordSet.has('bluetooth')) ||
      wordSet.has('lte') ||
      wordSet.has('cellular') ||
      wordSet.has('esim') ||
      wordSet.has('4g') ||
      wordSet.has('5g'))
  ) {
    return false;
  }
  return true;
}

/**
 * Detects whether a slug explicitly encodes a capacity, millimeter size,
 * screen size, or connectivity token that contradicts `pin`.
 */
export function slugHasExplicitConflictWithSpecPin(
  slug: string,
  pin: McpSpecScopePin
): boolean {
  if (typeof slug !== 'string' || !slug) return false;
  const { words } = foldToAsciiWordsAndMeta(slug, 160);
  const canonicalWords = canonicalizeModelWordSequence(words);
  const wordSet = new Set<string>(words);

  if (pin.storageGb !== null) {
    const slugStorageCaps: number[] = [];
    for (let i = 0; i < words.length; i += 1) {
      const cap = parseCapacityTokenGb(
        words[i]!,
        i + 1 < words.length ? words[i + 1] : undefined
      );
      if (cap && cap.gb >= 32) {
        slugStorageCaps.push(cap.gb);
      }
    }
    if (
      slugStorageCaps.length > 0 &&
      !slugStorageCaps.includes(pin.storageGb)
    ) {
      return true;
    }
  }

  if (pin.mmSize !== null) {
    const slugMms: string[] = [];
    for (let i = 0; i < words.length; i += 1) {
      const mm = parseMmToken(
        words[i]!,
        i > 0 ? words[i - 1] : undefined,
        i + 1 < words.length ? words[i + 1] : undefined
      );
      if (mm) slugMms.push(mm.mm);
    }
    if (slugMms.length > 0 && !slugMms.includes(pin.mmSize)) {
      return true;
    }
  }

  if (pin.screenInch !== null) {
    const slugInches = new Set<number>();
    for (let i = 0; i < words.length; i += 1) {
      const explicitInch = parseExplicitInchToken(
        words[i]!,
        i + 1 < words.length ? words[i + 1] : undefined
      );
      if (explicitInch) slugInches.add(explicitInch.inch);
    }
    if (slugInches.size === 0) {
      for (const bareInch of extractBareAppleScreenInches(canonicalWords)) {
        slugInches.add(bareInch);
      }
    }
    if (slugInches.size > 0 && !slugInches.has(pin.screenInch)) {
      return true;
    }
  }

  const hasStandaloneWifiInSlug = hasStandaloneWifiQualifierToken(words);
  const hasExplicitCellularInSlug =
    wordSet.has('5g') ||
    wordSet.has('4g') ||
    wordSet.has('lte') ||
    wordSet.has('cellular') ||
    wordSet.has('esim');
  const hasExplicitGpsOrBtOnlyInSlug =
    (wordSet.has('gps') || wordSet.has('bluetooth')) &&
    !hasExplicitCellularInSlug;
  if (pin.connectivity === 'wifi_only' && hasExplicitCellularInSlug) {
    return true;
  }
  if (
    pin.connectivity === '5g' &&
    (hasStandaloneWifiInSlug ||
      hasExplicitGpsOrBtOnlyInSlug ||
      (wordSet.has('4g') && !wordSet.has('5g')))
  ) {
    return true;
  }
  if (
    pin.connectivity === '4g_only' &&
    (hasStandaloneWifiInSlug ||
      hasExplicitGpsOrBtOnlyInSlug ||
      wordSet.has('5g'))
  ) {
    return true;
  }
  if (
    pin.connectivity === 'cellular_lte' &&
    (hasStandaloneWifiInSlug || hasExplicitGpsOrBtOnlyInSlug)
  ) {
    return true;
  }
  if (pin.connectivity === 'gps_only' && hasExplicitCellularInSlug) {
    return true;
  }

  return false;
}

/**
 * Decides whether `resolvedBaseVariantSlug` (obtained by looking up `baseSlug`
 * without `@<pin>`) should short-circuit before trying pinned sibling lookups.
 * When `item.slug === defaultVariant.slug` (for example `pixel-9a` default 128GB
 * with sibling `pixel-9a-256gb`), returns `false` so callers resolve the pinned
 * sibling variant first before falling back to `resolvedBaseVariantSlug`.
 */
export function shouldPreferDirectBaseVariantForSpecPin(
  baseSlug: string,
  resolvedBaseVariantSlug: string,
  pin: McpSpecScopePin
): boolean {
  if (!resolvedBaseVariantSlug || resolvedBaseVariantSlug.includes('@')) {
    return false;
  }
  if (slugSatisfiesMcpSpecPin(resolvedBaseVariantSlug, pin)) {
    return true;
  }
  if (resolvedBaseVariantSlug.toLowerCase() !== baseSlug.toLowerCase()) {
    return false;
  }
  if (slugHasExplicitConflictWithSpecPin(baseSlug, pin)) {
    return true;
  }
  if (
    pin.storageGb === null &&
    pin.mmSize === null &&
    pin.screenInch === null &&
    pin.connectivity === 'neutral'
  ) {
    return true;
  }
  return false;
}

/**
 * Validates that a `@<storageKey>` fallback target carries `storageKey` as a
 * slug segment without contradicting any connectivity, case-size, or screen-size
 * qualifier in `pin`.
 */
export function slugMatchesStorageFallbackForSpecPin(
  variantSlug: string,
  storageKey: string,
  pin: McpSpecScopePin
): boolean {
  if (
    !variantSlug ||
    variantSlug.includes('@') ||
    !/^[a-z0-9]+$/i.test(storageKey)
  ) {
    return false;
  }
  if (!new RegExp(`(?:^|-)${storageKey}(?:-|$)`, 'i').test(variantSlug)) {
    return false;
  }
  return !slugHasExplicitConflictWithSpecPin(variantSlug, pin);
}

function scopeProductOffersForSpecConstraints(params: {
  profile: ExtractedCandidateProfile;
  rawOffers: readonly MerchantOffer[];
  ramGb: number | null;
  storageGb: number | null;
  mmSizes: readonly string[];
  screenInch: number | null;
  partTerms: readonly string[];
  connectivity: McpConnectivityRequirement;
  strictPin: boolean;
}): ScopedProductSpecOffersResult {
  const {
    profile,
    rawOffers,
    ramGb,
    storageGb,
    mmSizes,
    screenInch,
    partTerms,
    connectivity,
    strictPin,
  } = params;

  if (!TECH_DEVICE_CATEGORIES.has(profile.category)) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }

  // 1. Product-level fixed conflicts against the requested spec constraints.
  const profileHasRam =
    ramGb !== null &&
    (profile.ramGbs.has(ramGb) ||
      (profile.ramGbs.size === 0 &&
        profile.flexibleCaps.has(ramGb) &&
        storageGb !== ramGb));
  const profileHasStorage =
    storageGb !== null &&
    (profile.storageGbs.has(storageGb) ||
      (profile.storageGbs.size === 0 &&
        profile.flexibleCaps.has(storageGb) &&
        ramGb !== storageGb));
  const profileHasFixedRam =
    profile.ramGbs.size > 0 ||
    (profile.category === 'laptops' &&
      profile.storageGbs.size === 0 &&
      profile.flexibleCaps.size > 0 &&
      (storageGb === null || !profile.flexibleCaps.has(storageGb)));
  const profileHasFixedStorage =
    profile.storageGbs.size > 0 ||
    (profile.category !== 'laptops' &&
      profile.ramGbs.size === 0 &&
      profile.flexibleCaps.size > 0 &&
      (ramGb === null || !profile.flexibleCaps.has(ramGb)));

  if (storageGb !== null && profileHasFixedStorage && !profileHasStorage) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (ramGb !== null && profileHasFixedRam && !profileHasRam) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (
    screenInch !== null &&
    profile.screenInches.size > 0 &&
    !profile.screenInches.has(screenInch)
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (
    mmSizes.length > 0 &&
    profile.mmSizes.size > 0 &&
    !mmSizes.some((mm) => profile.mmSizes.has(mm))
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (connectivity === 'wifi_only') {
    if (
      strictPin &&
      ((profile.category !== 'tablets' &&
        profile.category !== 'smartwatches') ||
        profile.hasExplicitCellularIdentity)
    ) {
      return {
        matches: false,
        scopedOffers: [],
        specScopePin: null,
        hasConfirmed5g: false,
      };
    }
    if (
      (profile.category === 'tablets' || profile.category === 'smartwatches') &&
      profile.hasExplicitCellularIdentity
    ) {
      return {
        matches: false,
        scopedOffers: [],
        specScopePin: null,
        hasConfirmed5g: false,
      };
    }
  } else if (
    connectivity === '4g_only' &&
    (profile.hasExplicit5g ||
      profile.hasExplicitWifiOnlyIdentity ||
      (profile.category === 'smartwatches' &&
        profile.hasExplicitGpsOnlyIdentity))
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  } else if (connectivity === 'gps_only') {
    if (strictPin && profile.category !== 'smartwatches') {
      return {
        matches: false,
        scopedOffers: [],
        specScopePin: null,
        hasConfirmed5g: false,
      };
    }
    if (
      profile.category === 'smartwatches' &&
      profile.hasExplicitCellularIdentity
    ) {
      return {
        matches: false,
        scopedOffers: [],
        specScopePin: null,
        hasConfirmed5g: false,
      };
    }
  } else if (
    connectivity === '5g' &&
    (profile.hasExplicitWifiOnlyIdentity ||
      (profile.category === 'smartphones' &&
        profile.hasExplicit4gOnlyIdentity) ||
      (profile.category === 'smartwatches' &&
        profile.hasExplicitGpsOnlyIdentity))
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  } else if (
    connectivity === 'cellular_lte' &&
    (profile.hasExplicitWifiOnlyIdentity ||
      (profile.category === 'smartwatches' &&
        profile.hasExplicitGpsOnlyIdentity))
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }

  const unmatchedPartTerms = partTerms
    .map((pt) => pt.trim().toLowerCase())
    .filter((pt) => pt.length > 0 && !profile.modelTermSet.has(pt));

  const hasAnySpecConstraint =
    ramGb !== null ||
    storageGb !== null ||
    mmSizes.length > 0 ||
    screenInch !== null ||
    unmatchedPartTerms.length > 0 ||
    connectivity !== 'neutral';

  const offerMatchesRam = (sig: OfferSpecSignals, targetRam: number): boolean =>
    sig.ramGbs.has(targetRam) ||
    (sig.ramGbs.size === 0 &&
      sig.flexibleCaps.has(targetRam) &&
      (storageGb !== targetRam || sig.storageGbs.size > 0));
  const offerConflictsRam = (
    sig: OfferSpecSignals,
    targetRam: number
  ): boolean =>
    (sig.ramGbs.size > 0 && !sig.ramGbs.has(targetRam)) ||
    (sig.ramGbs.size === 0 &&
      profile.category === 'laptops' &&
      sig.flexibleCaps.size > 0 &&
      !sig.flexibleCaps.has(targetRam) &&
      !Array.from(sig.flexibleCaps).some(
        (c) => c === storageGb || profile.storageGbs.has(c)
      ));
  const offerMatchesStorage = (
    sig: OfferSpecSignals,
    targetStorage: number
  ): boolean =>
    sig.storageGbs.has(targetStorage) ||
    (sig.storageGbs.size === 0 &&
      sig.flexibleCaps.has(targetStorage) &&
      (ramGb !== targetStorage || sig.ramGbs.size > 0));
  const offerConflictsStorage = (
    sig: OfferSpecSignals,
    targetStorage: number
  ): boolean =>
    (sig.storageGbs.size > 0 && !sig.storageGbs.has(targetStorage)) ||
    (sig.storageGbs.size === 0 &&
      profile.category !== 'laptops' &&
      sig.flexibleCaps.size > 0 &&
      !sig.flexibleCaps.has(targetStorage) &&
      !Array.from(sig.flexibleCaps).some(
        (c) => c === ramGb || profile.ramGbs.has(c)
      ));

  const activeOffers = getPlausibleActiveOffers(rawOffers);
  const activeSignals = activeOffers.map((o) =>
    inspectOfferTitleSignals(safeText(safeGetOwn(o, 'title')), profile.category)
  );
  const nonAccessoryActiveCount = activeSignals.filter(
    (s) => !s.isAccessory
  ).length;
  const anyConflictingActiveRam =
    ramGb !== null &&
    activeSignals.some((s) => !s.isAccessory && offerConflictsRam(s, ramGb));
  const anyConflictingActiveScreen =
    screenInch !== null &&
    activeSignals.some(
      (s) =>
        !s.isAccessory &&
        s.screenInches.size > 0 &&
        !s.screenInches.has(screenInch)
    );

  if (!hasAnySpecConstraint) {
    const hasConfirmed5g =
      profile.hasExplicit5g ||
      activeSignals.some((s) => !s.isAccessory && s.has5g);
    return {
      matches: true,
      scopedOffers: [...rawOffers],
      specScopePin: null,
      hasConfirmed5g,
    };
  }

  // 2. Per-offer filtering: standalone accessory listings are excluded from
  //    `scopedOffers`, while device listings (including those with bundled
  //    promo gifts like "tang op lung") undergo all variant checks.
  const filteredEntries: Array<{
    offer: MerchantOffer;
    sig: OfferSpecSignals;
  }> = [];
  let filteredOutByRam = false;
  let filteredOutByStorage = false;
  let filteredOutByMm = false;
  let filteredOutByScreen = false;
  let filteredOutByPartCode = false;
  let filteredOutByConnectivity = false;
  let filteredOutAccessory = false;

  for (let k = 0; k < rawOffers.length; k += 1) {
    const offer = rawOffers[k]!;
    if (!isPlainRecord(offer)) continue;
    const sig = inspectOfferTitleSignals(
      safeText(safeGetOwn(offer, 'title')),
      profile.category
    );
    if (sig.isAccessory) {
      filteredOutAccessory = true;
      continue;
    }
    if (ramGb !== null && offerConflictsRam(sig, ramGb)) {
      filteredOutByRam = true;
      continue;
    }
    if (storageGb !== null && offerConflictsStorage(sig, storageGb)) {
      filteredOutByStorage = true;
      continue;
    }
    if (
      screenInch !== null &&
      sig.screenInches.size > 0 &&
      !sig.screenInches.has(screenInch)
    ) {
      filteredOutByScreen = true;
      continue;
    }
    if (
      unmatchedPartTerms.length > 0 &&
      !unmatchedPartTerms.every((pt) => sig.terms.has(pt))
    ) {
      filteredOutByPartCode = true;
      continue;
    }
    if (mmSizes.length > 0) {
      if (profile.mmSizes.size === 0) {
        if (!mmSizes.some((mm) => sig.mmSizes.has(mm))) {
          filteredOutByMm = true;
          continue;
        }
      } else if (
        sig.mmSizes.size > 0 &&
        !mmSizes.some((mm) => sig.mmSizes.has(mm))
      ) {
        filteredOutByMm = true;
        continue;
      }
    }
    if (connectivity === '5g') {
      if (profile.category !== 'smartphones') {
        if (!profile.hasExplicit5g && !sig.has5g) {
          filteredOutByConnectivity = true;
          continue;
        }
        if ((sig.hasWifi || sig.has4gExplicit) && !sig.has5g) {
          filteredOutByConnectivity = true;
          continue;
        }
      } else if (sig.has4gExplicit && !sig.has5g) {
        filteredOutByConnectivity = true;
        continue;
      }
    } else if (
      connectivity === 'wifi_only' &&
      (strictPin ||
        profile.category === 'tablets' ||
        profile.category === 'smartwatches')
    ) {
      if (sig.hasCellular) {
        filteredOutByConnectivity = true;
        continue;
      }
    } else if (connectivity === '4g_only') {
      if (sig.has5g) {
        filteredOutByConnectivity = true;
        continue;
      }
      if (
        profile.category !== 'smartphones' &&
        !profile.hasExplicit4gOrLte &&
        !sig.has4gOrLte
      ) {
        filteredOutByConnectivity = true;
        continue;
      }
      if (
        profile.category === 'smartwatches' &&
        (sig.hasWifi || sig.hasGpsOrBt) &&
        !sig.hasCellular
      ) {
        filteredOutByConnectivity = true;
        continue;
      }
    } else if (
      connectivity === 'gps_only' &&
      (strictPin || profile.category === 'smartwatches')
    ) {
      if (sig.hasCellular) {
        filteredOutByConnectivity = true;
        continue;
      }
    } else if (connectivity === 'cellular_lte') {
      if (
        !profile.hasExplicitCellularIdentity &&
        !profile.hasExplicit4gOrLte &&
        !sig.hasCellular
      ) {
        filteredOutByConnectivity = true;
        continue;
      }
      if ((sig.hasWifi || sig.hasGpsOrBt) && !sig.hasCellular) {
        filteredOutByConnectivity = true;
        continue;
      }
    }

    filteredEntries.push({ offer, sig });
  }

  const preNarrowPlausible = getPlausibleActiveOffers(
    filteredEntries.map((e) => e.offer)
  );
  const preNarrowSignals = preNarrowPlausible.map((o) =>
    inspectOfferTitleSignals(safeText(safeGetOwn(o, 'title')), profile.category)
  );

  let matchingActiveRamCount = 0;
  let matchingActiveStorageCount = 0;
  let matchingActiveMmCount = 0;
  let matchingActiveScreenCount = 0;
  let matchingActivePartCount = 0;
  let matchingActive5gCount = 0;
  let matchingActive4gOrLteCount = 0;
  let matchingActiveCellularCount = 0;
  for (let s = 0; s < preNarrowSignals.length; s += 1) {
    const sig = preNarrowSignals[s]!;
    if (sig.isAccessory) continue;
    if (ramGb !== null && offerMatchesRam(sig, ramGb)) {
      matchingActiveRamCount += 1;
    }
    if (storageGb !== null && offerMatchesStorage(sig, storageGb)) {
      matchingActiveStorageCount += 1;
    }
    if (mmSizes.length > 0 && mmSizes.some((mm) => sig.mmSizes.has(mm))) {
      matchingActiveMmCount += 1;
    }
    if (screenInch !== null && sig.screenInches.has(screenInch)) {
      matchingActiveScreenCount += 1;
    }
    if (
      unmatchedPartTerms.length > 0 &&
      unmatchedPartTerms.every((pt) => sig.terms.has(pt))
    ) {
      matchingActivePartCount += 1;
    }
    if (sig.has5g) {
      matchingActive5gCount += 1;
    }
    if (sig.has4gOrLte) {
      matchingActive4gOrLteCount += 1;
    }
    if (sig.hasCellular) {
      matchingActiveCellularCount += 1;
    }
  }

  // 3. Reject when offer evidence contradicts or fails required unfixed qualifiers.
  if (nonAccessoryActiveCount > 0 && preNarrowPlausible.length === 0) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (unmatchedPartTerms.length > 0 && matchingActivePartCount === 0) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (
    storageGb !== null &&
    !profileHasStorage &&
    (nonAccessoryActiveCount > 0 || strictPin) &&
    matchingActiveStorageCount === 0
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (ramGb !== null && !profileHasRam) {
    if (strictPin && matchingActiveRamCount === 0) {
      return {
        matches: false,
        scopedOffers: [],
        specScopePin: null,
        hasConfirmed5g: false,
      };
    }
    if (
      !strictPin &&
      matchingActiveRamCount === 0 &&
      (anyConflictingActiveRam || filteredOutByRam)
    ) {
      return {
        matches: false,
        scopedOffers: [],
        specScopePin: null,
        hasConfirmed5g: false,
      };
    }
  }
  if (screenInch !== null && profile.screenInches.size === 0) {
    if (strictPin && matchingActiveScreenCount === 0) {
      return {
        matches: false,
        scopedOffers: [],
        specScopePin: null,
        hasConfirmed5g: false,
      };
    }
    if (
      !strictPin &&
      matchingActiveScreenCount === 0 &&
      (anyConflictingActiveScreen || filteredOutByScreen)
    ) {
      return {
        matches: false,
        scopedOffers: [],
        specScopePin: null,
        hasConfirmed5g: false,
      };
    }
  }
  if (
    mmSizes.length > 0 &&
    profile.mmSizes.size === 0 &&
    matchingActiveMmCount === 0
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (
    connectivity === '5g' &&
    profile.category !== 'smartphones' &&
    !profile.hasExplicit5g &&
    matchingActive5gCount === 0
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (
    connectivity === '4g_only' &&
    profile.category !== 'smartphones' &&
    !profile.hasExplicit4gOrLte &&
    matchingActive4gOrLteCount === 0 &&
    (rawOffers.length > 0 || strictPin || profile.category === 'smartwatches')
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (
    connectivity === 'cellular_lte' &&
    !profile.hasExplicitCellularIdentity &&
    !profile.hasExplicit4gOrLte &&
    matchingActiveCellularCount === 0
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }
  if (
    strictPin &&
    rawOffers.length === 0 &&
    ((connectivity === 'wifi_only' && !profile.hasExplicitWifiOnlyIdentity) ||
      (connectivity === 'gps_only' && !profile.hasExplicitGpsOnlyIdentity) ||
      (connectivity === '4g_only' && !profile.hasExplicit4gOnlyIdentity) ||
      (connectivity === '5g' && !profile.hasExplicit5g))
  ) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }

  // 4. Narrow unlabeled sibling offers on neutral parent profiles when positive
  //    labeled matches exist so cheaper unlabeled offers cannot undercut the floor.
  let narrowedEntries = filteredEntries;
  if (
    storageGb !== null &&
    !profileHasStorage &&
    matchingActiveStorageCount > 0
  ) {
    const nextEntries = narrowedEntries.filter((e) =>
      offerMatchesStorage(e.sig, storageGb)
    );
    if (nextEntries.length < narrowedEntries.length) {
      filteredOutByStorage = true;
    }
    narrowedEntries = nextEntries;
  }
  if (ramGb !== null && !profileHasRam && matchingActiveRamCount > 0) {
    const nextEntries = narrowedEntries.filter((e) =>
      offerMatchesRam(e.sig, ramGb)
    );
    if (nextEntries.length < narrowedEntries.length) {
      filteredOutByRam = true;
    }
    narrowedEntries = nextEntries;
  }
  if (
    screenInch !== null &&
    profile.screenInches.size === 0 &&
    matchingActiveScreenCount > 0
  ) {
    const nextEntries = narrowedEntries.filter((e) =>
      e.sig.screenInches.has(screenInch)
    );
    if (nextEntries.length < narrowedEntries.length) {
      filteredOutByScreen = true;
    }
    narrowedEntries = nextEntries;
  }

  let finalOffers = narrowedEntries.map((e) => e.offer);
  let finalPlausible = getPlausibleActiveOffers(finalOffers);

  // On connectivity-neutral smartphones queried with `5g`, narrow to explicit
  // 5G-labeled offers only when at least one RAM/storage-matched active offer
  // explicitly confirms 5G (otherwise keep unlabeled offers like "iPhone 16 128GB").
  if (
    connectivity === '5g' &&
    profile.category === 'smartphones' &&
    !profile.hasExplicit5g
  ) {
    const has5gInFinalPlausible = finalPlausible.some(
      (o) =>
        inspectOfferTitleSignals(
          safeText(safeGetOwn(o, 'title')),
          profile.category
        ).has5g
    );
    if (has5gInFinalPlausible) {
      const nextEntries = narrowedEntries.filter((e) => e.sig.has5g);
      if (nextEntries.length < narrowedEntries.length) {
        filteredOutByConnectivity = true;
      }
      narrowedEntries = nextEntries;
      finalOffers = narrowedEntries.map((e) => e.offer);
      finalPlausible = getPlausibleActiveOffers(finalOffers);
    }
  }

  if (nonAccessoryActiveCount > 0 && finalPlausible.length === 0) {
    return {
      matches: false,
      scopedOffers: [],
      specScopePin: null,
      hasConfirmed5g: false,
    };
  }

  const has5gSurvivingOffer = finalPlausible.some(
    (o) =>
      inspectOfferTitleSignals(
        safeText(safeGetOwn(o, 'title')),
        profile.category
      ).has5g
  );
  const hasConfirmed5g = profile.hasExplicit5g || has5gSurvivingOffer;

  // 5. Emit a canonical `@<spec-pin>` suffix whenever offer scoping disambiguated
  //    a multi-variant or neutral parent product so downstream MCP tools
  //    (`get_22_store_offers_and_price_truth`, `compare_devices_by_use_case`,
  //    `calculate_effective_price`, `optimize_combo_cart`) preserve the exact scope.
  const anyOfferExcluded =
    filteredOutByRam ||
    filteredOutByStorage ||
    filteredOutByMm ||
    filteredOutByScreen ||
    filteredOutByPartCode ||
    filteredOutByConnectivity ||
    filteredOutAccessory;

  let specScopePin: string | null = null;
  if (finalPlausible.length > 0 && anyOfferExcluded) {
    const matchedMm =
      mmSizes.find(
        (mm) =>
          profile.mmSizes.has(mm) ||
          preNarrowSignals.some((s) => !s.isAccessory && s.mmSizes.has(mm))
      ) ?? null;
    let pinRam: number | null =
      filteredOutByRam &&
      ramGb !== null &&
      (matchingActiveRamCount > 0 || profileHasRam)
        ? ramGb
        : null;
    let pinStorage: number | null =
      filteredOutByStorage &&
      storageGb !== null &&
      (matchingActiveStorageCount > 0 || profileHasStorage)
        ? storageGb
        : null;
    let pinMm: string | null =
      filteredOutByMm && matchedMm !== null ? matchedMm : null;
    let pinScreenInch: number | null =
      filteredOutByScreen &&
      screenInch !== null &&
      (matchingActiveScreenCount > 0 || profile.screenInches.has(screenInch))
        ? screenInch
        : null;
    let pinPartTerms: string[] =
      filteredOutByPartCode && unmatchedPartTerms.length > 0
        ? unmatchedPartTerms
        : [];
    let pinConnectivity: McpConnectivityRequirement = 'neutral';
    if (
      filteredOutByConnectivity &&
      connectivity === 'wifi_only' &&
      (profile.category === 'tablets' || profile.category === 'smartwatches')
    ) {
      pinConnectivity = 'wifi_only';
    } else if (
      filteredOutByConnectivity &&
      connectivity === 'gps_only' &&
      profile.category === 'smartwatches'
    ) {
      pinConnectivity = 'gps_only';
    } else if (
      filteredOutByConnectivity &&
      (connectivity === '5g' ||
        connectivity === '4g_only' ||
        connectivity === 'cellular_lte')
    ) {
      pinConnectivity = connectivity;
    }

    if (
      filteredOutAccessory &&
      pinRam === null &&
      pinStorage === null &&
      pinMm === null &&
      pinScreenInch === null &&
      pinPartTerms.length === 0 &&
      pinConnectivity === 'neutral'
    ) {
      if (unmatchedPartTerms.length > 0) {
        pinPartTerms = unmatchedPartTerms;
      } else if (
        ramGb !== null &&
        (profileHasRam || matchingActiveRamCount > 0)
      ) {
        pinRam = ramGb;
      } else if (
        storageGb !== null &&
        (profileHasStorage || matchingActiveStorageCount > 0)
      ) {
        pinStorage = storageGb;
      } else if (
        screenInch !== null &&
        (profile.screenInches.has(screenInch) || matchingActiveScreenCount > 0)
      ) {
        pinScreenInch = screenInch;
      } else if (matchedMm !== null) {
        pinMm = matchedMm;
      } else if (
        connectivity === 'wifi_only' &&
        (profile.category === 'tablets' || profile.category === 'smartwatches')
      ) {
        pinConnectivity = 'wifi_only';
      } else if (
        connectivity === 'gps_only' &&
        profile.category === 'smartwatches'
      ) {
        pinConnectivity = 'gps_only';
      } else if (
        connectivity === '5g' ||
        connectivity === '4g_only' ||
        connectivity === 'cellular_lte'
      ) {
        pinConnectivity = connectivity;
      }
    }

    specScopePin = buildMcpSpecScopePinSuffix({
      ramGb: pinRam,
      storageGb: pinStorage,
      mmSize: pinMm,
      screenInch: pinScreenInch,
      partTerms: pinPartTerms,
      connectivity: pinConnectivity,
    });
  }

  return {
    matches: true,
    scopedOffers: finalOffers,
    specScopePin,
    hasConfirmed5g,
  };
}

function resolveFlexibleCapacityConstraint(
  cap: number,
  profile: ExtractedCandidateProfile,
  activeSignals: readonly OfferSpecSignals[]
): {
  matches: boolean;
  ramGb: number | null;
  storageGb: number | null;
} {
  if (profile.ramGbs.has(cap) && !profile.storageGbs.has(cap)) {
    return { matches: true, ramGb: cap, storageGb: null };
  }
  if (profile.storageGbs.has(cap) && !profile.ramGbs.has(cap)) {
    return { matches: true, ramGb: null, storageGb: cap };
  }
  if (profile.ramGbs.has(cap) && profile.storageGbs.has(cap)) {
    const hasRamOffer = activeSignals.some(
      (s) => !s.isAccessory && s.ramGbs.has(cap)
    );
    const hasStorageOffer = activeSignals.some(
      (s) => !s.isAccessory && s.storageGbs.has(cap)
    );
    if (hasStorageOffer && !hasRamOffer) {
      return { matches: true, ramGb: null, storageGb: cap };
    }
    return { matches: true, ramGb: cap, storageGb: null };
  }
  if (profile.flexibleCaps.has(cap)) {
    const hasRamOffer = activeSignals.some(
      (s) => !s.isAccessory && s.ramGbs.has(cap)
    );
    const hasStorageOffer = activeSignals.some(
      (s) => !s.isAccessory && s.storageGbs.has(cap)
    );
    if (profile.category === 'laptops') {
      if (
        profile.ramGbs.size > 0 ||
        (hasStorageOffer && !hasRamOffer && profile.storageGbs.size === 0)
      ) {
        return { matches: true, ramGb: null, storageGb: cap };
      }
      return { matches: true, ramGb: cap, storageGb: null };
    }
    if (
      profile.storageGbs.size > 0 ||
      (hasRamOffer && !hasStorageOffer && profile.ramGbs.size === 0)
    ) {
      return { matches: true, ramGb: cap, storageGb: null };
    }
    return { matches: true, ramGb: null, storageGb: cap };
  }

  const canBeRam =
    profile.ramGbs.size === 0 &&
    !(
      profile.category === 'laptops' &&
      profile.storageGbs.size === 0 &&
      profile.flexibleCaps.size > 0
    );
  const canBeStorage =
    profile.storageGbs.size === 0 &&
    !(
      profile.category !== 'laptops' &&
      profile.ramGbs.size === 0 &&
      profile.flexibleCaps.size > 0
    );
  if (!canBeRam && !canBeStorage) {
    return { matches: false, ramGb: null, storageGb: null };
  }

  const hasRamOffer =
    canBeRam &&
    activeSignals.some(
      (s) =>
        !s.isAccessory &&
        (s.ramGbs.has(cap) ||
          (s.ramGbs.size === 0 &&
            s.flexibleCaps.has(cap) &&
            (profile.category === 'laptops' || !canBeStorage)))
    );
  const hasStorageOffer =
    canBeStorage &&
    activeSignals.some(
      (s) =>
        !s.isAccessory &&
        (s.storageGbs.has(cap) ||
          (s.storageGbs.size === 0 &&
            s.flexibleCaps.has(cap) &&
            (profile.category !== 'laptops' || !canBeRam)))
    );

  if (hasRamOffer && !hasStorageOffer) {
    return { matches: true, ramGb: cap, storageGb: null };
  }
  if (hasStorageOffer && !hasRamOffer) {
    return { matches: true, ramGb: null, storageGb: cap };
  }
  if (hasRamOffer && hasStorageOffer) {
    return profile.category === 'laptops'
      ? { matches: true, ramGb: cap, storageGb: null }
      : { matches: true, ramGb: null, storageGb: cap };
  }

  return { matches: false, ramGb: null, storageGb: null };
}

/**
 * Re-applies a parsed `@<spec-pin>` (`ram-*`, `rom-*`, `mm-*`, `wifi|5g|4g|lte|gps`)
 * to a product and its raw merchant offers inside downstream MCP tools.
 */
export function scopeOffersByMcpSpecPin(params: {
  product: MasterProduct;
  offers: readonly MerchantOffer[];
  pin: McpSpecScopePin;
}): {
  matches: boolean;
  scopedOffers: MerchantOffer[];
} {
  if (!isPlainRecord(params.product)) {
    return { matches: false, scopedOffers: [] };
  }
  const profile = extractCandidateProfile(params.product);
  const rawOffers = safeDenseArray<MerchantOffer>(
    params.offers,
    MAX_OFFERS_PER_PRODUCT
  );
  const res = scopeProductOffersForSpecConstraints({
    profile,
    rawOffers,
    ramGb: params.pin.ramGb,
    storageGb: params.pin.storageGb,
    mmSizes: params.pin.mmSize ? [params.pin.mmSize] : [],
    screenInch: params.pin.screenInch,
    partTerms: params.pin.partTerms,
    connectivity: params.pin.connectivity,
    strictPin: true,
  });
  return {
    matches: res.matches,
    scopedOffers: res.scopedOffers,
  };
}

/**
 * Offer-aware conflict filtering, variant offer scoping, and deterministic
 * soft spec-token relevance ranking for `search_verified_catalog`.
 */
export function filterAndRankMcpSearchCandidates(params: {
  query: unknown;
  category?: unknown;
  sort?: string;
  candidates: readonly MasterProduct[];
  offersList: readonly (readonly MerchantOffer[])[];
}): RankedMcpSearchCandidate[] {
  const candidates = safeDenseArray<MasterProduct>(
    params.candidates,
    MAX_CANDIDATES
  );
  const offersOuter = safeDenseArray<readonly MerchantOffer[]>(
    params.offersList,
    MAX_CANDIDATES
  );
  if (candidates.length === 0) return [];

  const categoryHint = params.category ?? 'all';
  const parsedQuery = parseMcpSearchSpecQualifiers(params.query, categoryHint);

  if (
    !parsedQuery.rawText ||
    parsedQuery.hasReplacementChar ||
    !isTechDeviceSearchCategory(categoryHint)
  ) {
    return candidates.map((product, idx) => ({
      product,
      offers: safeDenseArray<MerchantOffer>(
        offersOuter[idx] ?? [],
        MAX_OFFERS_PER_PRODUCT
      ),
      score: 0,
    }));
  }

  const results: Array<
    RankedMcpSearchCandidate & {
      originalIndex: number;
      isCoreTech: boolean;
      hasConfirmed5g: boolean;
    }
  > = [];

  for (let idx = 0; idx < candidates.length; idx += 1) {
    const product = candidates[idx]!;
    if (!isPlainRecord(product)) continue;

    const rawOffers = safeDenseArray<MerchantOffer>(
      offersOuter[idx] ?? [],
      MAX_OFFERS_PER_PRODUCT
    );
    const profile = extractCandidateProfile(product);

    // Leave non-core-tech categories untouched when `category === 'all'`.
    if (!TECH_DEVICE_CATEGORIES.has(profile.category)) {
      results.push({
        product,
        offers: rawOffers,
        score: 0,
        originalIndex: idx,
        isCoreTech: false,
        hasConfirmed5g: false,
      });
      continue;
    }

    if (hasDefinitiveProductLevelConflict(parsedQuery, product)) {
      continue;
    }

    const activeOffers = getPlausibleActiveOffers(rawOffers);
    const activeSignals = activeOffers.map((o) =>
      inspectOfferTitleSignals(
        safeText(safeGetOwn(o, 'title')),
        profile.category
      )
    );

    // Verify any trailing MTM sub-codes across product terms + non-accessory offer titles.
    let missingCoreOrMtmTerm = false;
    for (let t = 0; t < parsedQuery.coreTerms.length; t += 1) {
      const term = parsedQuery.coreTerms[t]!;
      if (candidateTermSetMatchesCoreTerm(profile.modelTermSet, term)) continue;
      const onOffer = activeSignals.some(
        (sig) =>
          !sig.isAccessory && candidateTermSetMatchesCoreTerm(sig.terms, term)
      );
      if (!onOffer) {
        missingCoreOrMtmTerm = true;
        break;
      }
    }
    if (missingCoreOrMtmTerm) {
      continue;
    }

    let effectiveRamGb = parsedQuery.ramGb;
    let effectiveStorageGb = parsedQuery.storageGb;

    // Resolve flexible capacity (for example standalone 64GB on a laptop or
    // standalone 32GB/48GB on a tablet/phone) against product + offer evidence
    // so multi-variant parents scope offers and emit variant pins properly.
    if (
      parsedQuery.flexibleCapacityGb !== null &&
      effectiveRamGb === null &&
      effectiveStorageGb === null
    ) {
      const resolvedCap = resolveFlexibleCapacityConstraint(
        parsedQuery.flexibleCapacityGb,
        profile,
        activeSignals
      );
      if (!resolvedCap.matches) {
        continue;
      }
      effectiveRamGb = resolvedCap.ramGb;
      effectiveStorageGb = resolvedCap.storageGb;
    }

    // Scope `rawOffers` and verify offer-dependent variant requirements
    // (RAM, storage, millimeter case size, screen size, MTM part codes, connectivity)
    // via the shared spec-scoping engine so `search_verified_catalog` and
    // downstream MCP tools enforce identical variant isolation.
    const requiredOfferPartTerms = parsedQuery.coreTerms.filter(
      (term) => !candidateTermSetMatchesCoreTerm(profile.modelTermSet, term)
    );
    const scopedVariant = scopeProductOffersForSpecConstraints({
      profile,
      rawOffers,
      ramGb: effectiveRamGb,
      storageGb: effectiveStorageGb,
      mmSizes: parsedQuery.mmSizes,
      screenInch: parsedQuery.screenInch,
      partTerms: requiredOfferPartTerms,
      connectivity: parsedQuery.connectivity,
      strictPin: false,
    });
    if (!scopedVariant.matches) {
      continue;
    }
    const scopedOffers = scopedVariant.scopedOffers;
    const survivingPlausible = getPlausibleActiveOffers(scopedOffers);
    const survivingSignals = survivingPlausible.map((o) =>
      inspectOfferTitleSignals(
        safeText(safeGetOwn(o, 'title')),
        profile.category
      )
    );
    const hasConfirmed5g = scopedVariant.hasConfirmed5g;

    // Compute deterministic soft spec-token relevance score.
    let score = 0;

    // 1. Core model term coverage.
    for (let t = 0; t < parsedQuery.coreTerms.length; t += 1) {
      const term = parsedQuery.coreTerms[t]!;
      if (candidateTermSetMatchesCoreTerm(profile.modelTermSet, term)) {
        score += 100;
      } else {
        score += 65;
      }
    }

    // 2. Soft connector match bonus ("gaming", "series").
    for (let s = 0; s < parsedQuery.softTerms.length; s += 1) {
      if (profile.modelTermSet.has(parsedQuery.softTerms[s]!)) {
        score += 15;
      }
    }

    // 3. Variant-family tier alignment.
    let exactTierAlignment = true;
    for (const [tier, candCnt] of profile.tierCounts.entries()) {
      if ((parsedQuery.tierCounts.get(tier) ?? 0) !== candCnt) {
        exactTierAlignment = false;
        break;
      }
    }
    if (exactTierAlignment) {
      score += 120;
    } else {
      // On broad browse queries (e.g. "iPhone", "Galaxy Buds"), gently prefer
      // base models before higher tiers unless sort overrides.
      score -= profile.tierCounts.size * 10;
    }

    // 4. Storage match boost.
    if (effectiveStorageGb !== null) {
      if (
        profile.storageGbs.has(effectiveStorageGb) ||
        profile.flexibleCaps.has(effectiveStorageGb)
      ) {
        score += 95;
      } else if (
        survivingSignals.some(
          (sig) =>
            !sig.isAccessory &&
            (sig.storageGbs.has(effectiveStorageGb!) ||
              sig.flexibleCaps.has(effectiveStorageGb!))
        )
      ) {
        score += 65;
      }
    }

    // 5. RAM match boost.
    if (effectiveRamGb !== null) {
      if (
        profile.ramGbs.has(effectiveRamGb) ||
        profile.flexibleCaps.has(effectiveRamGb)
      ) {
        score += 80;
      } else if (
        survivingSignals.some(
          (sig) =>
            !sig.isAccessory &&
            (sig.ramGbs.has(effectiveRamGb!) ||
              sig.flexibleCaps.has(effectiveRamGb!))
        )
      ) {
        score += 55;
      }
    }

    // 6. Screen-size & millimeter case-size match boost.
    if (parsedQuery.screenInch !== null) {
      if (profile.screenInches.has(parsedQuery.screenInch)) {
        score += 75;
      } else if (
        survivingSignals.some(
          (sig) =>
            !sig.isAccessory && sig.screenInches.has(parsedQuery.screenInch!)
        )
      ) {
        score += 55;
      }
    }
    if (parsedQuery.mmSizes.length > 0) {
      if (parsedQuery.mmSizes.some((mm) => profile.mmSizes.has(mm))) {
        score += 75;
      } else if (
        survivingSignals.some(
          (sig) =>
            !sig.isAccessory &&
            parsedQuery.mmSizes.some((mm) => sig.mmSizes.has(mm))
        )
      ) {
        score += 55;
      }
    }

    // 7. Connectivity match boost (evaluated strictly on surviving scoped offers).
    if (parsedQuery.connectivity === '5g') {
      score += profile.hasExplicit5g ? 85 : hasConfirmed5g ? 60 : 20;
    } else if (parsedQuery.connectivity === 'wifi_only') {
      score += profile.hasExplicitWifiOnlyIdentity
        ? 75
        : !profile.hasExplicitCellularIdentity
          ? 55
          : 0;
    } else if (parsedQuery.connectivity === 'cellular_lte') {
      const hasSurvivingCellular = survivingSignals.some(
        (sig) => !sig.isAccessory && sig.hasCellular
      );
      score +=
        profile.hasExplicitCellularIdentity || profile.hasExplicit4gOrLte
          ? 85
          : hasSurvivingCellular
            ? 65
            : 35;
    } else if (parsedQuery.connectivity === '4g_only') {
      const hasSurviving4g = survivingSignals.some(
        (sig) => !sig.isAccessory && sig.has4gOrLte
      );
      score += profile.hasExplicit4gOrLte ? 80 : hasSurviving4g ? 60 : 40;
    } else if (parsedQuery.connectivity === 'gps_only') {
      const hasSurvivingGpsOrBt = survivingSignals.some(
        (sig) => !sig.isAccessory && sig.hasGpsOrBt && !sig.hasCellular
      );
      score += profile.hasExplicitGpsOnlyIdentity
        ? 85
        : !profile.hasExplicitCellularIdentity
          ? hasSurvivingGpsOrBt
            ? 65
            : 45
          : 0;
    }

    // 8. Prefer in-stock priced products among equally well-matched variants,
    //    and slightly prefer more concise model titles over wordier sub-editions.
    if (survivingPlausible.length > 0) {
      score += 20;
    }
    score -= Math.min(profile.modelTermSet.size, 20);

    results.push({
      product,
      offers: scopedOffers,
      score,
      specScopePin: scopedVariant.specScopePin,
      originalIndex: idx,
      isCoreTech: true,
      hasConfirmed5g,
    });
  }

  // When a specific smartphone model query requests `5g` and at least one
  // matching candidate explicitly confirms 5G (e.g. "Redmi Note 15 Pro 5G" vs
  // unlabeled 4G "Redmi Note 15 Pro"), drop the unconfirmed sibling while still
  // preserving implicit-5G smartphones ("iPhone 16", "Galaxy S25") that have no
  // separate 5G-titled row.
  let finalResults = results;
  if (
    parsedQuery.connectivity === '5g' &&
    parsedQuery.hasSpecificModelIdentifier &&
    results.some((r) => r.isCoreTech && r.hasConfirmed5g)
  ) {
    finalResults = results.filter((r) => !r.isCoreTech || r.hasConfirmed5g);
  }

  const sortMode = params.sort ?? 'default';
  if (sortMode === 'default' && finalResults.length > 1) {
    finalResults.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.originalIndex - b.originalIndex;
    });
  }

  return finalResults.map(({ product, offers, score, specScopePin }) => ({
    product,
    offers,
    score,
    ...(specScopePin ? { specScopePin } : {}),
  }));
}
