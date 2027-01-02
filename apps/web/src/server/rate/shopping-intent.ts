import 'server-only';
import { createHash } from 'node:crypto';
import { getCache } from '@vercel/functions';
import { plausibleOffers } from '@repo/shared-data/rules';
import {
  resolveCompareRamGb,
  resolveCompareStorageGb,
} from '@/lib/compare-spec-extractors';
import { resolveCanonicalItemTarget } from '@/lib/item-page';
import { readExpertScoreOrigin } from '@/lib/expert-citations';
import {
  formatListingPrice,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import { resolveMerchantPricingRisk } from '@/lib/merchant-pricing-risk';
import { evaluateMerchantTrustBadge } from '@/lib/merchant-trust-badge';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import {
  isOfferCurrent,
  isOfferNonNew,
  toOfferAvailability,
  type OfferAvailability,
} from '@/lib/product-market-stats';
import {
  MAX_VALID_VND_PRICE,
  RateDataUnavailableError,
  normalizeOfferOriginalPrice,
  type MasterItemLink,
  type MasterProduct,
  type MasterProductFilterParams,
  type MerchantOffer,
} from '@/lib/rate-api';
import {
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isNonRetailCategoryOrEntity,
  productImageUrl,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveListingPriceCurrency,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-core';
import type { SupportedRateLocale } from '@/lib/rate-i18n';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatStarsText,
  roundScore,
} from '@/lib/rating-display';
import {
  buildShoppingIntentSummary,
  formatStorageChipValue,
} from '@/lib/shopping-intent-summary';
import type {
  ShoppingIntentBestOffer,
  ShoppingIntentCheckPayload,
  ShoppingIntentCheckResultItem,
  ShoppingIntentCriteria,
  ShoppingIntentDealVerdict,
  ShoppingIntentMatchItem,
  ShoppingIntentMatchPayload,
  ShoppingIntentParsePayload,
} from '@/lib/shopping-intent-types';
import {
  DATA_FRESHNESS_UNKNOWN,
  resolveNewestFreshnessIso,
} from './agent-telemetry';
import {
  BoundedSlidingWindowRateLimiter,
  PublicApiError,
  type RateLimitCheckResult,
} from './api-handler';
import {
  FAKE_MARKUP_THRESHOLD_PCT,
  hasDeepDiscountSellerEvidence,
} from './deals';
import { getCachedMasterProductOffers, getCachedMasterProducts } from './index';
import { getCachedItemLinksForMasters } from './item-directory';
import { getCachedCategorySlugById } from './item-route';
import { isSameOriginRequest } from './request-auth';
import {
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from '@/lib/client-guards';

export const MAX_SHOPPING_INTENT_QUERY_CHARS = 300;
export const MAX_SHOPPING_INTENT_BRANDS = 5;
export const MAX_SHOPPING_INTENT_KEYWORDS = 8;
export const DEFAULT_SHOPPING_INTENT_MATCH_LIMIT = 8;
export const MAX_SHOPPING_INTENT_MATCH_LIMIT = 20;
export const MAX_SHOPPING_INTENT_CHECK_BATCH = 5;
export const DEFAULT_SHOPPING_INTENT_CHECK_LIMIT = 6;
export const MAX_SHOPPING_INTENT_CHECK_LIMIT = 8;
export const INTENT_CHECK_BATCH_CONCURRENCY = 2;
export const INTENT_MATCH_CLIENT_LIMIT_PER_MIN = 20;
export const INTENT_MATCH_DEPLOYMENT_LIMIT_PER_MIN = 240;
export const INTENT_MATCH_DEGRADED_INSTANCE_LIMIT_PER_MIN = 60;

const SAFE_INTENT_CHECK_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/;

const MAX_RAM_GB = 2048;
const MAX_STORAGE_GB = 65536;
const SNAPSHOT_CATALOG_FETCH_LIMIT = 500;
const KEYWORD_SEARCH_BATCH_LIMIT = 100;
const MAX_CATALOG_READS_PER_REQUEST = 2;
const MAX_OFFER_BATCH_CANDIDATES = 12;
const MAX_RAW_OFFERS_SCAN_PER_MASTER = 2_000;
const MAX_OFFERS_PER_MASTER = 64;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'tolocalestring',
  'isprototypeof',
  'propertyisenumerable',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const COMBINING_MARKS_RE = /\p{M}+/gu;
const COMBINING_MARK_SINGLE_RE = /^\p{M}$/u;
const LOCALE_CODE_RE = /^(vi|en)(?:[-_][a-zA-Z]{2,4})?$/i;

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_KEYS.has(cleaned.toLowerCase());
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (isUnsafeKey(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function stripLoneSurrogates(value: string): string {
  return HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
}

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen) || maxLen <= 0) {
    return '';
  }
  const limit = Math.floor(maxLen);
  if (value.length <= limit) return value;
  let end = limit;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return end > 0 ? value.slice(0, end) : '';
}

function cleanText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return stripLoneSurrogates(raw)
    .normalize('NFC')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function foldDiacritics(value: string): string {
  return value
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function foldTextWithSpanMap(text: string): {
  readonly folded: string;
  mapSpansToOriginal: (
    foldedSpans: ReadonlyArray<[number, number]>
  ) => Array<[number, number]>;
} {
  const startMap: number[] = [];
  const endMap: number[] = [];
  let folded = '';

  for (let origIdx = 0; origIdx < text.length;) {
    const cp = text.codePointAt(origIdx)!;
    let clusterEnd = origIdx + (cp > 0xffff ? 2 : 1);
    while (clusterEnd < text.length) {
      const nextCp = text.codePointAt(clusterEnd)!;
      if (!COMBINING_MARK_SINGLE_RE.test(String.fromCodePoint(nextCp))) {
        break;
      }
      clusterEnd += nextCp > 0xffff ? 2 : 1;
    }
    const foldedCluster = foldDiacritics(text.slice(origIdx, clusterEnd));
    for (let k = 0; k < foldedCluster.length; k += 1) {
      appendItem(startMap, origIdx);
      appendItem(endMap, clusterEnd);
    }
    folded += foldedCluster;
    origIdx = clusterEnd;
  }

  return {
    folded,
    mapSpansToOriginal(foldedSpans) {
      const mapped: Array<[number, number]> = [];
      for (let i = 0; i < foldedSpans.length; i += 1) {
        const [fStart, fEnd] = foldedSpans[i]!;
        if (fStart >= fEnd || fStart < 0 || fStart >= startMap.length) {
          continue;
        }
        const clampedLast = Math.min(fEnd, endMap.length) - 1;
        if (clampedLast < fStart) continue;
        appendItem(mapped, [startMap[fStart]!, endMap[clampedLast]!]);
      }
      return mapped;
    },
  };
}

function denseOwnElements<T>(input: unknown, maxItems: number): T[] {
  const out: T[] = [];
  if (!safeIsArray(input)) return out;
  let len = 0;
  try {
    const rawLen = input.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return out;
    }
    len = rawLen;
  } catch {
    return out;
  }
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(input);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i];
    if (typeof key !== 'string' || !ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number.parseInt(key, 10);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
      appendItem(indices, idx);
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    try {
      if (!Object.hasOwn(input, idx)) continue;
      const val = (input as readonly T[])[idx];
      if (val !== undefined) {
        appendItem(out, val as T);
      }
    } catch {
      continue;
    }
  }
  return out;
}

function parseStrictSupportedLocale(
  rawLocale: unknown,
  allowDefault = true
): SupportedRateLocale {
  if (rawLocale === undefined || rawLocale === null || rawLocale === '') {
    if (allowDefault) return 'vi';
    throw new PublicApiError('Invalid locale. Allowed values: vi, en');
  }
  if (typeof rawLocale !== 'string' || rawLocale.length > 32) {
    throw new PublicApiError('Invalid locale. Allowed values: vi, en');
  }
  const cleaned = cleanText(rawLocale);
  const match = LOCALE_CODE_RE.exec(cleaned);
  if (!match?.[1]) {
    throw new PublicApiError('Invalid locale. Allowed values: vi, en');
  }
  return match[1].toLowerCase() as SupportedRateLocale;
}

interface CategoryRule {
  readonly slug: CanonicalCategorySlug;
  /** Generic category nouns/phrases whose spans are consumed once `categorySlug` matches. */
  readonly genericPhrasesFolded: readonly string[];
  /** Product sub-lines or sub-types that infer `categorySlug` while remaining available for brand/keyword narrowing. */
  readonly submodelPhrasesFolded: readonly string[];
}

/**
 * Ordered from most specific accessory/device categories to broader ones so
 * queries like "tai nghe cho dien thoai" or "laptop man hinh 16 inch" match
 * earbuds and laptops rather than smartphones or monitors.
 */
const CATEGORY_RULES: readonly CategoryRule[] = [
  {
    slug: 'earbuds',
    genericPhrasesFolded: [
      'tai nghe khong day',
      'tai nghe bluetooth',
      'tai nghe',
      'wireless earbuds',
      'bezdratova sluchatka',
      'bezdratove sluchatka',
      'earbuds',
      'earbud',
      'earphones',
      'earphone',
      'headphones',
      'headphone',
      'headset',
      'sluchatka',
      'sluchatko',
    ],
    submodelPhrasesFolded: ['airpods', 'galaxy buds', 'freebuds'],
  },
  {
    slug: 'laptops',
    genericPhrasesFolded: [
      'may tinh xach tay',
      'laptops',
      'laptop',
      'notebooky',
      'notebook',
    ],
    submodelPhrasesFolded: [
      'macbook',
      'ultrabook',
      'chromebook',
      'thinkpad',
      'ideapad',
      'zenbook',
      'vivobook',
      'loq',
      'tuf gaming',
      'swift',
      'pavilion',
      'inspiron',
    ],
  },
  {
    slug: 'tablets',
    genericPhrasesFolded: ['may tinh bang', 'tablets', 'tablety', 'tablet'],
    submodelPhrasesFolded: ['ipad', 'galaxy tab', 'xiaomi pad', 'redmi pad'],
  },
  {
    slug: 'smartwatches',
    genericPhrasesFolded: [
      'dong ho thong minh',
      'chytre hodinky',
      'smartwatches',
      'smartwatch',
      'hodinky',
    ],
    submodelPhrasesFolded: [
      'apple watch',
      'galaxy watch',
      'forerunner',
      'watch gt',
      'amazfit',
    ],
  },
  {
    slug: 'smartphones',
    genericPhrasesFolded: [
      'dien thoai thong minh',
      'dien thoai di dong',
      'dien thoai',
      'smartphones',
      'smartphony',
      'smartphone',
      'mobile phones',
      'mobile phone',
      'mobilni telefony',
      'mobilni telefon',
      'telefony',
      'telefon',
      'mobily',
      'mobil',
      'phones',
      'phone',
    ],
    submodelPhrasesFolded: [
      'iphone',
      'galaxy s',
      'galaxy z',
      'galaxy a',
      'redmi note',
      'xiaomi 14t',
      'reno',
    ],
  },
  {
    slug: 'air-purifiers',
    genericPhrasesFolded: [
      'may loc khong khi',
      'loc khong khi',
      'air purifiers',
      'air purifier',
      'cisticka vzduchu',
      'cisticku vzduchu',
      'cisticky vzduchu',
    ],
    submodelPhrasesFolded: [],
  },
  {
    slug: 'air-conditioners',
    genericPhrasesFolded: [
      'may dieu hoa',
      'dieu hoa',
      'may lanh',
      'air conditioners',
      'air conditioner',
      'klimatizace',
      'klimatizaci',
    ],
    submodelPhrasesFolded: [],
  },
  {
    slug: 'refrigerators',
    genericPhrasesFolded: [
      'tu lanh',
      'refrigerators',
      'refrigerator',
      'fridges',
      'fridge',
      'lednice',
      'lednici',
      'chladnicka',
      'chladnicku',
      'chladnicky',
    ],
    submodelPhrasesFolded: [],
  },
  {
    slug: 'washing-machines',
    genericPhrasesFolded: [
      'may giat',
      'washing machines',
      'washing machine',
      'pracka',
      'pracku',
      'pracky',
    ],
    submodelPhrasesFolded: [],
  },
  {
    slug: 'tvs',
    genericPhrasesFolded: [
      'smart tvs',
      'smart tv',
      'google tv',
      'televize',
      'televizi',
      'televizory',
      'televizor',
      'tivi',
      'tvs',
      'tv',
    ],
    submodelPhrasesFolded: ['oled tv', 'qled tv'],
  },
  {
    slug: 'monitors',
    genericPhrasesFolded: [
      'man hinh may tinh',
      'man hinh roi',
      'man hinh',
      'monitors',
      'monitory',
      'monitor',
    ],
    submodelPhrasesFolded: ['man hinh gaming'],
  },
  {
    slug: 'cameras',
    genericPhrasesFolded: [
      'may anh',
      'fotoaparaty',
      'fotoaparat',
      'cameras',
      'camera',
    ],
    submodelPhrasesFolded: ['mirrorless', 'action cam'],
  },
  {
    slug: 'cosmetics',
    genericPhrasesFolded: ['my pham', 'cosmetics', 'kosmetika', 'kosmetiku'],
    submodelPhrasesFolded: ['kem chong nang', 'sua rua mat', 'skincare'],
  },
  {
    slug: 'supplements',
    genericPhrasesFolded: [
      'thuc pham chuc nang',
      'doplnky stravy',
      'doplnek stravy',
      'supplements',
      'supplement',
    ],
    submodelPhrasesFolded: ['vitamin'],
  },
  {
    slug: 'mother-baby',
    genericPhrasesFolded: ['me va be', 'mother and baby', 'mother baby'],
    submodelPhrasesFolded: ['sua bot', 'ta bim'],
  },
];

interface BrandRule {
  readonly canonical: string;
  readonly aliasesFolded: readonly string[];
}

const BRAND_RULES: readonly BrandRule[] = [
  {
    canonical: 'Apple',
    aliasesFolded: ['apple', 'iphone', 'ipad', 'macbook', 'airpods'],
  },
  { canonical: 'Samsung', aliasesFolded: ['samsung', 'galaxy'] },
  { canonical: 'Xiaomi', aliasesFolded: ['xiaomi', 'redmi', 'poco'] },
  {
    canonical: 'ASUS',
    aliasesFolded: ['asus', 'zenbook', 'vivobook', 'rog', 'tuf gaming'],
  },
  {
    canonical: 'Lenovo',
    aliasesFolded: ['lenovo', 'thinkpad', 'ideapad', 'legion', 'yoga'],
  },
  {
    canonical: 'Dell',
    aliasesFolded: ['dell', 'xps', 'inspiron', 'latitude', 'alienware'],
  },
  {
    canonical: 'HP',
    aliasesFolded: ['hp', 'pavilion', 'envy', 'spectre', 'victus', 'omen'],
  },
  {
    canonical: 'Acer',
    aliasesFolded: ['acer', 'aspire', 'nitro', 'swift', 'predator'],
  },
  { canonical: 'MSI', aliasesFolded: ['msi', 'katana', 'prestige'] },
  { canonical: 'LG', aliasesFolded: ['lg', 'lg gram'] },
  { canonical: 'Sony', aliasesFolded: ['sony', 'bravia', 'xperia'] },
  { canonical: 'OPPO', aliasesFolded: ['oppo', 'reno', 'find x'] },
  { canonical: 'vivo', aliasesFolded: ['vivo'] },
  { canonical: 'Realme', aliasesFolded: ['realme'] },
  { canonical: 'Honor', aliasesFolded: ['honor'] },
  { canonical: 'Huawei', aliasesFolded: ['huawei', 'matebook'] },
  { canonical: 'Google', aliasesFolded: ['google', 'pixel'] },
  { canonical: 'Garmin', aliasesFolded: ['garmin', 'forerunner', 'fenix'] },
  { canonical: 'Bose', aliasesFolded: ['bose', 'quietcomfort'] },
  { canonical: 'JBL', aliasesFolded: ['jbl'] },
  { canonical: 'Sennheiser', aliasesFolded: ['sennheiser'] },
  { canonical: 'Marshall', aliasesFolded: ['marshall'] },
  { canonical: 'Anker', aliasesFolded: ['anker', 'soundcore'] },
  { canonical: 'Nothing', aliasesFolded: ['nothing phone', 'nothing ear'] },
  { canonical: 'Dyson', aliasesFolded: ['dyson'] },
  { canonical: 'Panasonic', aliasesFolded: ['panasonic'] },
  { canonical: 'Daikin', aliasesFolded: ['daikin'] },
  { canonical: 'Toshiba', aliasesFolded: ['toshiba'] },
  { canonical: 'Sharp', aliasesFolded: ['sharp'] },
  { canonical: 'Philips', aliasesFolded: ['philips'] },
  { canonical: 'Electrolux', aliasesFolded: ['electrolux'] },
  { canonical: 'Canon', aliasesFolded: ['canon'] },
  { canonical: 'Fujifilm', aliasesFolded: ['fujifilm'] },
  { canonical: 'Nikon', aliasesFolded: ['nikon'] },
  { canonical: 'Amazfit', aliasesFolded: ['amazfit'] },
  { canonical: 'Mitsubishi', aliasesFolded: ['mitsubishi'] },
  { canonical: 'TCL', aliasesFolded: ['tcl'] },
  { canonical: 'Casper', aliasesFolded: ['casper'] },
  { canonical: 'Aqua', aliasesFolded: ['aqua'] },
];

const TRUSTED_PHRASES_FOLDED: readonly string[] = [
  'gian hang uy tin',
  'gian hang chinh hang',
  'shop uy tin',
  'noi ban uy tin',
  'dai ly uy tin',
  'shop mall',
  'official mall',
  'official stores',
  'official store',
  'official merchant',
  'trusted merchants',
  'trusted merchant',
  'trusted sellers',
  'trusted seller',
  'trusted stores',
  'trusted store',
  'trusted shop',
  'verified safe',
  'verified merchant',
  'overeny obchod',
  'overene obchody',
  'overeneho obchodu',
  'overenych obchodu',
  'v overenem obchode',
  'overeny prodejce',
  'overeni prodejci',
  'duveryhodny obchod',
  'duveryhodneho obchodu',
  'duveryhodny prodejce',
  'oficialni obchod',
  'oficialniho obchodu',
  'v oficialnim obchode',
  'oficialni distribuce',
  'uy tin',
  'chinh hang',
  'trusted',
  'official',
  'overeno',
  'overeny',
  'duveryhodny',
  'oficialni',
];

const GENUINE_DEAL_PHRASES_FOLDED: readonly string[] = [
  'gia giam that',
  'giam gia that',
  'khuyen mai that',
  'khong giam ao',
  'khong sale ao',
  'chong giam ao',
  'chong sale ao',
  'loc sale ao',
  'gia hoi that',
  'giam that',
  'deal that',
  'sale that',
  'deal tot',
  'deal hoi',
  'genuine deals',
  'genuine deal',
  'real discounts',
  'real discount',
  'true discounts',
  'true discount',
  'real deals',
  'real deal',
  'verified deals',
  'verified deal',
  'no fake sales',
  'no fake sale',
  'no fake discount',
  'skutecne slevy',
  'skutecna sleva',
  'opravdova sleva',
  'prava sleva',
  'realne slevy',
  'realna sleva',
  'vyhodne nabidky',
  'vyhodna nabidka',
  'bez falesnych slev',
  'bez falesne slevy',
];

const STOPWORDS_FOLDED: ReadonlySet<string> = new Set([
  // Vietnamese filler words
  'tim',
  'mua',
  'can',
  'cho',
  'voi',
  'co',
  'loai',
  'mau',
  'chiec',
  'may',
  'tinh',
  'xach',
  'tay',
  'bang',
  'dien',
  'thoai',
  'dong',
  'ho',
  'thong',
  'minh',
  'man',
  'hinh',
  'san',
  'pham',
  'gia',
  'tam',
  'khoang',
  'duoi',
  'tren',
  'tu',
  'den',
  'it',
  'nhat',
  'toi',
  'thieu',
  'da',
  'khong',
  'qua',
  'hon',
  'tro',
  'len',
  'va',
  'hoac',
  'tot',
  'dep',
  're',
  'ngon',
  'hang',
  'gian',
  'shop',
  'ban',
  // Vietnamese conversational question, condition, promo, price-history, and usage fillers
  'cua',
  'la',
  'bao',
  'nhieu',
  'hien',
  'nay',
  'hom',
  'dang',
  'o',
  'nen',
  'chon',
  'giua',
  'sau',
  'hay',
  'tai',
  'viet',
  'nam',
  'nhe',
  'nha',
  'nhi',
  'kiem',
  'tra',
  'giup',
  'van',
  'goi',
  'xuat',
  'danh',
  'sao',
  'nao',
  'phai',
  'thi',
  'con',
  'them',
  'ngay',
  'qua',
  'truoc',
  'chu',
  'than',
  'dung',
  'tranh',
  'nham',
  'luu',
  'cac',
  'dai',
  'ly',
  'sieu',
  'lon',
  'chi',
  'phi',
  'thuc',
  'te',
  'the',
  'duoc',
  'lay',
  'thuong',
  'roi',
  'deu',
  'chenh',
  'day',
  'lich',
  'su',
  'trung',
  'bien',
  'thang',
  'khuyen',
  'mai',
  'uu',
  'ma',
  'giam',
  'voucher',
  'coupon',
  'hoan',
  'tien',
  'tin',
  'ngan',
  'thanh',
  'toan',
  'online',
  'tro',
  'thu',
  'cu',
  'tang',
  'vao',
  'moi',
  'nguyen',
  'seal',
  'fullbox',
  'hop',
  'kien',
  'thung',
  'likenew',
  'secondhand',
  'refurbished',
  'active',
  'tran',
  'bay',
  'xa',
  'kho',
  'doi',
  'hanh',
  'gach',
  'ngang',
  'ao',
  'manh',
  'dot',
  'chuong',
  'trinh',
  'lap',
  'dat',
  'mien',
  'vna',
  'vn',
  'deal',
  'sale',
  'pin',
  'trau',
  'lau',
  'chup',
  'anh',
  'ben',
  'bi',
  'sinh',
  'vien',
  'hoc',
  'tap',
  'xem',
  'phong',
  'choi',
  'mat',
  'chay',
  'nhip',
  'xac',
  'ngu',
  'bui',
  'chong',
  'long',
  'cong',
  'sach',
  'android',
  'true',
  'wireless',
  'gan',
  'so',
  'sanh',
  'vi',
  'de',
  'ha',
  'thap',
  'cau',
  'tru',
  'ra',
  'ap',
  'that',
  'bo',
  'chinh',
  'cham',
  'loc',
  // English filler words
  'find',
  'search',
  'looking',
  'look',
  'for',
  'buy',
  'want',
  'need',
  'with',
  'under',
  'below',
  'less',
  'than',
  'over',
  'above',
  'more',
  'between',
  'from',
  'to',
  'and',
  'or',
  'the',
  'a',
  'an',
  'in',
  'on',
  'at',
  'least',
  'min',
  'minimum',
  'maximum',
  'up',
  'around',
  'about',
  'budget',
  'price',
  'only',
  'good',
  'best',
  // Czech filler words
  'hledam',
  'najit',
  'koupit',
  'chci',
  'potrebuji',
  'pod',
  'nad',
  'mezi',
  'od',
  'do',
  'alespon',
  'minimalne',
  'maximalne',
  'okolo',
  'kolem',
  'cena',
  'rozpocet',
  'jen',
  'pouze',
  'na',
  's',
  'a',
  'i',
  'nebo',
  'chytre',
]);

function isWordBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  const code = ch.charCodeAt(0);
  const isAsciiLower = code >= 97 && code <= 122;
  const isAsciiUpper = code >= 65 && code <= 90;
  const isDigit = code >= 48 && code <= 57;
  return !(isAsciiLower || isAsciiUpper || isDigit);
}

/**
 * Linear O(N) whole-phrase lookup on folded ASCII text (zero regex backtracking).
 */
function findWholePhraseSpans(
  foldedText: string,
  phrase: string
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  if (!phrase || phrase.length > foldedText.length) return spans;
  let fromIndex = 0;
  while (fromIndex <= foldedText.length - phrase.length) {
    const idx = foldedText.indexOf(phrase, fromIndex);
    if (idx === -1) break;
    const before = idx > 0 ? foldedText[idx - 1] : undefined;
    const after =
      idx + phrase.length < foldedText.length
        ? foldedText[idx + phrase.length]
        : undefined;
    if (isWordBoundaryChar(before) && isWordBoundaryChar(after)) {
      appendItem(spans, [idx, idx + phrase.length]);
      fromIndex = idx + phrase.length;
    } else {
      fromIndex = idx + 1;
    }
  }
  return spans;
}

function hasSubmodelPhraseMatch(foldedText: string, phrase: string): boolean {
  if (!phrase || phrase.length > foldedText.length) return false;
  let fromIndex = 0;
  while (fromIndex <= foldedText.length - phrase.length) {
    const idx = foldedText.indexOf(phrase, fromIndex);
    if (idx === -1) break;
    const before = idx > 0 ? foldedText[idx - 1] : undefined;
    const after =
      idx + phrase.length < foldedText.length
        ? foldedText[idx + phrase.length]
        : undefined;
    const afterIsDigit = after !== undefined && after >= '0' && after <= '9';
    if (
      isWordBoundaryChar(before) &&
      (isWordBoundaryChar(after) || afterIsDigit)
    ) {
      return true;
    }
    fromIndex = idx + 1;
  }
  return false;
}

function maskSpans(
  text: string,
  spans: ReadonlyArray<[number, number]>
): string {
  if (spans.length === 0) return text;
  const chars = text.split('');
  for (let i = 0; i < spans.length; i += 1) {
    const [start, end] = spans[i]!;
    const safeStart = Math.max(0, start);
    const safeEnd = Math.min(chars.length, end);
    for (let p = safeStart; p < safeEnd; p += 1) {
      chars[p] = ' ';
    }
  }
  return chars.join('');
}

function collectRegexSpans(
  text: string,
  re: RegExp,
  onMatch: (match: RegExpExecArray) => boolean | void
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  re.lastIndex = 0;
  let guard = 0;
  for (;;) {
    guard += 1;
    if (guard > 64) break;
    const match = re.exec(text);
    if (!match) break;
    if (match[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const accepted = onMatch(match);
    if (accepted !== false) {
      appendItem(spans, [match.index, match.index + match[0].length]);
    }
  }
  return spans;
}

function parsePriceMultiplier(unitFolded: string): number {
  const u = unitFolded
    .replace(/\s*(?:₫|vndong|vnd|dong|d)$/i, '')
    .replace(/\.+$/, '')
    .trim()
    .toLowerCase();
  if (!u) return 1;
  if (
    u === 'tr' ||
    u === 'trieu' ||
    u === 'cu' ||
    u === 'm' ||
    u === 'mil' ||
    u === 'million' ||
    u === 'millions' ||
    u === 'milion' ||
    u === 'milionu' ||
    u === 'miliony'
  ) {
    return 1_000_000;
  }
  if (
    u === 'k' ||
    u === 'nghin' ||
    u === 'ngan' ||
    u === 'thousand' ||
    u === 'tis' ||
    u === 'tisic'
  ) {
    return 1_000;
  }
  return 1;
}

function isExplicitPriceUnit(unitFolded: string): boolean {
  const u = unitFolded.trim().toLowerCase();
  return Boolean(
    u &&
    (parsePriceMultiplier(u) > 1 ||
      u === 'd' ||
      u === '₫' ||
      u === 'vnd' ||
      u === 'vndong' ||
      u === 'dong')
  );
}

const MIN_PARSED_VND_BUDGET = 10_000;

/**
 * Converts a matched numeric string + optional unit + optional Vietnamese
 * trailing hundred-thousand digit (`25tr5` -> `25,500,000`) into bounded VND.
 * Enforces `>= 10,000 VND` so display resolutions (`2K`, `4K`, `8K`) and camera
 * model numbers (`2000D`, `800D`) are never mistaken for VND budgets.
 */
function parseBoundedPriceValue(
  rawNum: string,
  rawUnit: string,
  rawTrailingSubDigit = ''
): number | null {
  const numPart = rawNum.trim();
  const unitPart = rawUnit.trim().toLowerCase();
  const subPart = rawTrailingSubDigit.trim();
  if (!numPart) return null;

  const multiplier = parsePriceMultiplier(unitPart);

  // Shorthand like `25tr5` or `25 trieu 5` -> 25 * 1_000_000 + 5 * 100_000.
  if (
    multiplier === 1_000_000 &&
    /^[1-9]$/.test(subPart) &&
    /^\d{1,3}$/.test(numPart)
  ) {
    const base = Number.parseInt(numPart, 10);
    const sub = Number.parseInt(subPart, 10);
    const total = base * 1_000_000 + sub * 100_000;
    return total >= MIN_PARSED_VND_BUDGET && total <= MAX_VALID_VND_PRICE
      ? normalizeZero(total)
      : null;
  }

  if (multiplier > 1) {
    // Disallow space-separated digits before unit multipliers so `<ModelNum> <Price><Unit>`
    // (e.g. `Mi Band 8 790k`) never concatenates the model number into the price.
    if (/\s/.test(numPart)) return null;

    // Decimal notation with `.` or `,` (e.g. `25.5 trieu`, `25,5M`, `500k`),
    // or grouped thousands before `k` (e.g. `25,000k`).
    if (/^\d{1,3}[.,]\d{3}$/.test(numPart) && multiplier === 1_000) {
      const grouped = Number.parseInt(numPart.replace(/[.,]/g, ''), 10);
      const total = grouped * multiplier;
      return total >= MIN_PARSED_VND_BUDGET && total <= MAX_VALID_VND_PRICE
        ? normalizeZero(total)
        : null;
    }
    const normalizedDecimal = numPart.replace(',', '.');
    if (!/^\d{1,7}(?:\.\d{1,3})?$/.test(normalizedDecimal)) return null;
    const val = Number(normalizedDecimal);
    if (!Number.isFinite(val) || val <= 0) return null;
    const total = Math.round(val * multiplier);
    return total >= MIN_PARSED_VND_BUDGET && total <= MAX_VALID_VND_PRICE
      ? normalizeZero(total)
      : null;
  }

  // Literal currency or bare integer (e.g. `25,000,000`, `25.000.000`, `25 000 000`, `25000`).
  if (
    /^\d{1,3}(?:,\d{3})+$/.test(numPart) ||
    /^\d{1,3}(?:\.\d{3})+$/.test(numPart) ||
    /^\d{1,3}(?: \d{3})+$/.test(numPart)
  ) {
    const digits = numPart.replace(/[,.\s]/g, '');
    const parsed = Number.parseInt(digits, 10);
    return Number.isSafeInteger(parsed) &&
      parsed >= MIN_PARSED_VND_BUDGET &&
      parsed <= MAX_VALID_VND_PRICE
      ? normalizeZero(parsed)
      : null;
  }

  if (/^\d{4,10}$/.test(numPart)) {
    const parsed = Number.parseInt(numPart, 10);
    return Number.isSafeInteger(parsed) &&
      parsed >= MIN_PARSED_VND_BUDGET &&
      parsed <= MAX_VALID_VND_PRICE
      ? normalizeZero(parsed)
      : null;
  }

  return null;
}

const PRICE_UNIT_PATTERN =
  '(?:(?:trieu|tr|cu|millions?|milionu|miliony|milion|mil|m|nghin|ngan|thousand|tisic|tis|k)\\.?(?:\\s*(?:₫|vnd\\b))?|vnd|dong|d|₫)';

const UNSUPPORTED_CURRENCY_SYMBOL_ADJACENT_RE =
  /(?:[$€£¥₩])\s*\d|\d\s*(?:[$€£¥₩])/;
const UNSUPPORTED_CZECH_KC_PREFIX_RE = /\bkč\s*\d/iu;
const UNSUPPORTED_ISO_CURRENCY_PREFIX_RE = /\b(czk|usd|eur|gbp)\s*\d/i;
const UNSUPPORTED_CURRENCY_SUFFIX_RE =
  /\d(?:\s*(?:k|m|mil|millions?|milionu|miliony|milion|tis|tisic|thousands?)\.?)?\s*(kc|czk|korun|koruny|koruna|usd|dollars?|dolars?|dolaru|dolary|eur|euros?|gbp)\b/i;

/**
 * Detects explicit non-VND currency budgets (`Kč`/`CZK`, `USD`/`$`, `EUR`/`€`, `GBP`/`£`)
 * in linear O(N) time so foreign-currency amounts are explicitly rejected instead of
 * being relabeled 1:1 as VND.
 */
export function detectUnsupportedCurrencyInQuery(
  cleanedQuery: string,
  foldedQuery?: string
): string | null {
  if (!cleanedQuery) return null;
  if (UNSUPPORTED_CURRENCY_SYMBOL_ADJACENT_RE.test(cleanedQuery)) {
    return 'FOREIGN_SYMBOL';
  }
  if (UNSUPPORTED_CZECH_KC_PREFIX_RE.test(cleanedQuery)) {
    return 'CZK';
  }
  const folded = foldedQuery ?? foldDiacritics(cleanedQuery);
  const isoPrefix = UNSUPPORTED_ISO_CURRENCY_PREFIX_RE.exec(folded);
  if (isoPrefix?.[1]) {
    return isoPrefix[1].toUpperCase();
  }
  const suffixMatch = UNSUPPORTED_CURRENCY_SUFFIX_RE.exec(folded);
  if (suffixMatch?.[1]) {
    const unit = suffixMatch[1].toLowerCase();
    if (unit === 'kc' || unit === 'czk' || unit.startsWith('korun')) {
      return 'CZK';
    }
    if (
      unit === 'usd' ||
      unit.startsWith('dollar') ||
      unit.startsWith('dolar')
    ) {
      return 'USD';
    }
    if (unit === 'eur' || unit.startsWith('euro')) return 'EUR';
    if (unit === 'gbp') return 'GBP';
    return unit.toUpperCase();
  }
  return null;
}

const MODEL_Z_PREDECESSORS: ReadonlySet<string> = new Set([
  'galaxy',
  'rog',
  'flow',
  'moto',
  'nikon',
  'sony',
  'walkman',
]);
const MODEL_Z_FOLLOWERS: ReadonlySet<string> = new Set([
  'fold',
  'flip',
  'book',
  'pro',
  'ultra',
  'plus',
  'max',
  'mini',
]);
const MODEL_S_PREDECESSORS: ReadonlySet<string> = new Set([
  'series',
  'model',
  'xbox',
  'one',
  'iphone',
  'ipad',
  'galaxy',
  'watch',
]);
const CZECH_SINGLE_LETTER_PREPOSITIONS: ReadonlySet<string> = new Set([
  'k',
  'o',
  'u',
  'v',
]);

function shouldKeepSingleCharKeywordToken(
  rawTok: string,
  lowerTok: string,
  allRawTokens: readonly string[],
  tokenIdx: number
): boolean {
  if (/^[0-9]$/.test(rawTok)) {
    return true;
  }
  if (!/^[A-Za-z]$/.test(rawTok)) {
    return false;
  }
  if (lowerTok === 'a' || lowerTok === 'i') {
    return false;
  }
  const prevLower =
    tokenIdx > 0 ? allRawTokens[tokenIdx - 1]!.toLowerCase() : '';
  const nextLower =
    tokenIdx + 1 < allRawTokens.length
      ? allRawTokens[tokenIdx + 1]!.toLowerCase()
      : '';
  const isUppercaseOriginal = rawTok >= 'A' && rawTok <= 'Z';

  if (lowerTok === 'z') {
    if (
      MODEL_Z_PREDECESSORS.has(prevLower) ||
      MODEL_Z_FOLLOWERS.has(nextLower)
    ) {
      return true;
    }
    return isUppercaseOriginal && (tokenIdx > 0 || /^\d/.test(nextLower));
  }

  if (lowerTok === 's') {
    return MODEL_S_PREDECESSORS.has(prevLower);
  }

  if (CZECH_SINGLE_LETTER_PREPOSITIONS.has(lowerTok)) {
    return isUppercaseOriginal && tokenIdx > 0;
  }

  return true;
}

const PRICE_MULTIPLIER_LOOKAHEAD =
  '(?:trieu|tr|cu|millions?|milionu|miliony|milion|mil|m|nghin|ngan|thousand|tisic|tis|k)';

const PRICE_NUM_PATTERN = `(?:\\d{1,3}(?:[.,]\\d{3})+|\\d{1,3}(?: \\d{3}){2,}|\\d{1,3} \\d{3}(?!\\s*${PRICE_MULTIPLIER_LOOKAHEAD}\\b)|\\d{1,10}(?:[.,]\\d{1,2})?)`;

// Non-price hardware units and Intel K-SKU desktop CPUs masked before price extraction
// so "5000mAh", "144Hz", or "i7 13700K" never collide with VND budgets.
const NON_PRICE_SPEC_MASK_RE =
  /\b(?:\d{1,6}(?:[.,]\d{1,2})?\s*(?:mah|wh|hz|khz|w|inch|in\b|mp|nit|nits)|(?:1[0-5][4679]00|[89][679]00)k[fs]?)\b/gi;

// Bounded non-keyword noise patterns masked only from unconsumed keyword text.
const NON_KEYWORD_NOISE_MASK_RE =
  /\b(?:\d+(?:[.,]\d+)?\s*(?:m2|kg|lit|mm|hp)|pm2\.5|vn\/a|\d+\s*(?:ngay|thang|nam)\s+(?:qua|gan\s+day)|(?:bao\s+hanh|trong)\s+\d+\s*(?:ngay|thang|nam)|xem\s+phim)\b|\d+%/gi;
const SINGLE_DIGIT_RAM_NOISE_RE = /(?<![0-9.,])\b[1-9]\s*gb\b/gi;

function parseCapacityToGb(rawNumber: string, rawUnit: string): number | null {
  const normalized = rawNumber.trim().replace(',', '.');
  const unit = rawUnit.trim().toLowerCase();
  if (unit === 'tb') {
    if (!/^\d{1,2}(?:\.\d{1,2})?$/.test(normalized)) return null;
    const tb = Number(normalized);
    if (!Number.isFinite(tb) || tb <= 0) return null;
    const gb = Math.round(tb * 1024);
    return gb >= 1 && gb <= MAX_STORAGE_GB ? normalizeZero(gb) : null;
  }
  if (!/^\d{1,5}$/.test(normalized)) return null;
  const gb = Number.parseInt(normalized, 10);
  return Number.isSafeInteger(gb) && gb >= 1 && gb <= MAX_STORAGE_GB
    ? normalizeZero(gb)
    : null;
}

const SLASH_MEMORY_RE =
  /(?:\bram\s+)?(?<![0-9.,])\b(\d{1,3})\s*(?:gb|g)?\s*\/\s*(\d{1,4}(?:[.,]\d{1,2})?)\s*(tb|gb)(?:\s*(?:ssd|rom|nvme|storage|o\s+cung))?\b/gi;

const RAM_PREFIX_RE =
  /\bram(?:\s+(?:it\s+nhat|toi\s+thieu|tu|tren|at\s+least|minimum|min|from|over|alespon|minimalne|od|nad))?\s*(?:>=|≥)?\s*(?<![0-9.,])(\d{1,4})\s*(?:gb|g)?\b/gi;

const RAM_SUFFIX_RE =
  /(?:(?:it\s+nhat|toi\s+thieu|tu|tren|at\s+least|minimum|min|from|over|alespon|minimalne|od|nad)\s+)?(?:>=|≥)?\s*(?<![0-9.,])\b(\d{1,4})\s*(?:gb|g)\s*(?:bo\s+nho\s+)?ram\b/gi;

const RAM_CZECH_RE =
  /\boperacni\s+pamet(?:\s+(?:alespon|minimalne|od|nad))?\s*(?:>=|≥)?\s*(?<![0-9.,])(\d{1,4})\s*(?:gb|g)?\b/gi;

const STORAGE_LABELED_PREFIX_RE =
  /\b(?:ssd|rom|nvme|storage|o\s+cung(?:\s+ssd)?|bo\s+nho(?:\s+trong)?|dung\s+luong|uloziste|disk)(?:\s+(?:it\s+nhat|toi\s+thieu|tu|tren|at\s+least|minimum|min|from|over|alespon|minimalne|od|nad))?\s*(?:>=|≥)?\s*(?<![0-9.,])(\d{1,5}(?:[.,]\d{1,2})?)\s*(tb|gb)\b/gi;

const STORAGE_LABELED_SUFFIX_RE =
  /(?<![0-9.,])\b(\d{1,5}(?:[.,]\d{1,2})?)\s*(tb|gb)\s*(?:ssd|rom|nvme|storage|o\s+cung|bo\s+nho(?:\s+trong)?|uloziste)\b/gi;

const STORAGE_STANDALONE_TB_RE =
  /(?<![0-9.,])\b(\d{1,2}(?:[.,]\d{1,2})?)\s*tb\b/gi;

const STORAGE_STANDALONE_GB_RE = /(?<![0-9.,])\b(\d{2,5})\s*gb\b/gi;

const STARS_SUFFIX_RE =
  /(?:(?:tu|it\s+nhat|toi\s+thieu|tren|danh\s+gia|rating|rated|at\s+least|minimum|min|over|above|alespon|minimalne|nad|hodnoceni)\s+)?(?:>=|≥)?\s*(?<![0-9.,])(\d{1,2}(?:[.,]\d)?)\s*\+?\s*(?:★|⭐|sao|stars?|hvezdicek|hvezdicky|hvezdy|hvezda|hvezd)(?=$|[^a-z0-9])/gi;

const STARS_PREFIX_SYMBOL_RE =
  /(?:(?:tu|it\s+nhat|at\s+least|minimum|min|alespon)\s+)?(?:>=|≥)?\s*[★⭐]\s*(\d{1,2}(?:[.,]\d)?)\s*\+?(?=$|[^a-z0-9])/gi;

const PRICE_RANGE_RE = new RegExp(
  `(?:\\b(?:tu|trong\\s+khoang|khoang|tam|from|between|od|mezi)\\s+)?(${PRICE_NUM_PATTERN})(?:\\s*(${PRICE_UNIT_PATTERN})(?:\\s*([1-9]))?)?\\s*(?:-|den|toi|to|and|az|do)\\s*(${PRICE_NUM_PATTERN})\\s*(${PRICE_UNIT_PATTERN})(?:\\s*([1-9]))?(?=$|[^a-z0-9])`,
  'gi'
);

const PRICE_UPPER_BOUND_RE = new RegExp(
  `(?:\\b(?:duoi|toi\\s+da|khong\\s+qua|nho\\s+hon|it\\s+hon|under|below|less\\s+than|up\\s+to|max(?:imum)?|pod|do|maximalne|nejvyse)|<=|≤)\\s*(${PRICE_NUM_PATTERN})(?:\\s*(${PRICE_UNIT_PATTERN}))?(?:\\s*([1-9]))?(?=$|[^a-z0-9])`,
  'gi'
);

const PRICE_LOWER_BOUND_RE = new RegExp(
  `(?:\\b(?:tren|tu|it\\s+nhat|toi\\s+thieu|lon\\s+hon|over|above|more\\s+than|at\\s+least|min(?:imum)?|from|nad|od|alespon|minimalne)|>=|≥)\\s*(${PRICE_NUM_PATTERN})(?:\\s*(${PRICE_UNIT_PATTERN}))?(?:\\s*([1-9]))?(?=$|[^a-z0-9])`,
  'gi'
);

const PRICE_STANDALONE_WITH_UNIT_RE = new RegExp(
  `(?:\\b(?:gia|tam|khoang|budget|around|about)\\s+)?(${PRICE_NUM_PATTERN})\\s*(${PRICE_UNIT_PATTERN})(?:\\s*([1-9]))?(?=$|[^a-z0-9])`,
  'gi'
);

const PRICE_STANDALONE_GROUPED_MILLIONS_RE = /\b(\d{1,3}(?:[.,]\d{3}){2})\b/g;

export { buildShoppingIntentSummary };

/**
 * Pure, zero-token, deterministic natural-language shopping intent parser for
 * Vietnamese (`vi`) and English (`en`) queries.
 * Guaranteed bounded linear O(N) execution with zero LLM/network calls.
 */
export function parseShoppingIntent(
  rawQuery: unknown,
  rawLocale?: unknown
): ShoppingIntentParsePayload {
  const locale = parseStrictSupportedLocale(rawLocale, true);
  const cleanedFull = cleanText(rawQuery);
  const query = sliceUtf16Safe(
    cleanedFull,
    MAX_SHOPPING_INTENT_QUERY_CHARS
  ).trim();

  if (!query) {
    const emptyCriteria: ShoppingIntentCriteria = {
      categorySlug: null,
      minPriceVnd: null,
      maxPriceVnd: null,
      minRamGb: null,
      minStorageGb: null,
      brands: [],
      trustedMerchantsOnly: false,
      genuineDealsOnly: false,
      minStars5: null,
      keywords: [],
    };
    return {
      query: '',
      locale,
      criteria: emptyCriteria,
      summaryChips: [],
    };
  }

  const { folded, mapSpansToOriginal } = foldTextWithSpanMap(query);
  const unsupportedCurrency = detectUnsupportedCurrencyInQuery(query, folded);
  if (unsupportedCurrency !== null) {
    throw new PublicApiError(
      `Unsupported currency (${unsupportedCurrency}) in shopping goal; specify budgets in VND (for example 25tr or 25,000,000 VND)`
    );
  }
  const consumedSpans: Array<[number, number]> = [];

  // 1. Category detection (ordered specificity).
  let categorySlug: CanonicalCategorySlug | null = null;
  let matchedCategoryRule: CategoryRule | null = null;
  for (let i = 0; i < CATEGORY_RULES.length; i += 1) {
    const rule = CATEGORY_RULES[i]!;
    for (let p = 0; p < rule.genericPhrasesFolded.length; p += 1) {
      const phrase = rule.genericPhrasesFolded[p]!;
      if (findWholePhraseSpans(folded, phrase).length > 0) {
        categorySlug = rule.slug;
        matchedCategoryRule = rule;
        break;
      }
    }
    if (categorySlug === null) {
      const hasMonitorPhrase =
        findWholePhraseSpans(folded, 'man hinh').length > 0 ||
        findWholePhraseSpans(folded, 'monitor').length > 0 ||
        findWholePhraseSpans(folded, 'monitors').length > 0;
      for (let p = 0; p < rule.submodelPhrasesFolded.length; p += 1) {
        const phrase = rule.submodelPhrasesFolded[p]!;
        if (
          rule.slug === 'laptops' &&
          phrase === 'tuf gaming' &&
          hasMonitorPhrase
        ) {
          continue;
        }
        if (hasSubmodelPhraseMatch(folded, phrase)) {
          categorySlug = rule.slug;
          matchedCategoryRule = rule;
          break;
        }
      }
    }
    if (categorySlug !== null) break;
  }

  if (matchedCategoryRule) {
    for (
      let p = 0;
      p < matchedCategoryRule.genericPhrasesFolded.length;
      p += 1
    ) {
      const spans = findWholePhraseSpans(
        folded,
        matchedCategoryRule.genericPhrasesFolded[p]!
      );
      for (const sp of spans) appendItem(consumedSpans, sp);
    }
  }

  // 2. Canonical brand detection (bounded to MAX_SHOPPING_INTENT_BRANDS).
  const brands: string[] = [];
  const exactBrandNounsFolded = new Set<string>();
  for (let i = 0; i < BRAND_RULES.length; i += 1) {
    if (brands.length >= MAX_SHOPPING_INTENT_BRANDS) break;
    const rule = BRAND_RULES[i]!;
    let matched = false;
    for (let a = 0; a < rule.aliasesFolded.length; a += 1) {
      const alias = rule.aliasesFolded[a]!;
      const spans = findWholePhraseSpans(folded, alias);
      if (spans.length === 0) continue;

      // Guard against false-positive brand matches:
      // - "1.5 HP" / "2 HP" air-conditioner cooling capacity is horsepower, not HP Inc.
      if (alias === 'hp') {
        if (categorySlug === 'air-conditioners') continue;
        const hasNonHorsepowerSpan = spans.some(
          ([s]) =>
            !/(?:^|[^a-z0-9])\d+(?:[.,]\d+)?\s*$/i.test(folded.slice(0, s))
        );
        if (!hasNonHorsepowerSpan) continue;
      }
      // - "Google TV" denotes the Smart TV OS across Sony/TCL/Xiaomi, not Google Pixel hardware.
      if (alias === 'google') {
        const hasNonGoogleTvSpan = spans.some(
          ([, e]) => !/^\s+tv(?=$|[^a-z0-9])/i.test(folded.slice(e))
        );
        if (!hasNonGoogleTvSpan) continue;
      }

      matched = true;
      if (alias === rule.canonical.toLowerCase()) {
        exactBrandNounsFolded.add(alias);
      }
    }
    if (matched) {
      appendItem(brands, rule.canonical);
    }
  }

  // 3. Trusted merchant & genuine deal flags.
  let trustedMerchantsOnly = false;
  for (let i = 0; i < TRUSTED_PHRASES_FOLDED.length; i += 1) {
    const spans = findWholePhraseSpans(folded, TRUSTED_PHRASES_FOLDED[i]!);
    if (spans.length > 0) {
      trustedMerchantsOnly = true;
      for (const sp of spans) appendItem(consumedSpans, sp);
    }
  }

  let genuineDealsOnly = false;
  for (let i = 0; i < GENUINE_DEAL_PHRASES_FOLDED.length; i += 1) {
    const spans = findWholePhraseSpans(folded, GENUINE_DEAL_PHRASES_FOLDED[i]!);
    if (spans.length > 0) {
      genuineDealsOnly = true;
      for (const sp of spans) appendItem(consumedSpans, sp);
    }
  }

  // 4. RAM & Storage extraction (before price so "32GB" or "1TB" never collides).
  let minRamGb: number | null = null;
  let minStorageGb: number | null = null;
  let workingFolded = folded;

  const slashSpans = collectRegexSpans(workingFolded, SLASH_MEMORY_RE, (m) => {
    const ramVal = Number.parseInt(m[1]!, 10);
    const storageVal = parseCapacityToGb(m[2]!, m[3]!);
    if (
      storageVal !== null &&
      ramVal >= 1 &&
      ramVal <= 128 &&
      storageVal >= 64 &&
      storageVal <= MAX_STORAGE_GB &&
      ramVal < storageVal
    ) {
      if (minRamGb === null || ramVal > minRamGb) minRamGb = ramVal;
      if (minStorageGb === null || storageVal > minStorageGb) {
        minStorageGb = storageVal;
      }
      return true;
    }
    return false;
  });
  for (const sp of slashSpans) appendItem(consumedSpans, sp);
  workingFolded = maskSpans(workingFolded, slashSpans);

  for (const ramRe of [RAM_PREFIX_RE, RAM_SUFFIX_RE, RAM_CZECH_RE]) {
    const spans = collectRegexSpans(workingFolded, ramRe, (m) => {
      const val = Number.parseInt(m[1]!, 10);
      if (val >= 1 && val <= MAX_RAM_GB) {
        if (minRamGb === null || val > minRamGb) {
          minRamGb = val;
        }
        return true;
      }
      return false;
    });
    for (const sp of spans) appendItem(consumedSpans, sp);
    workingFolded = maskSpans(workingFolded, spans);
  }

  for (const storageRe of [
    STORAGE_LABELED_PREFIX_RE,
    STORAGE_LABELED_SUFFIX_RE,
  ]) {
    const spans = collectRegexSpans(workingFolded, storageRe, (m) => {
      const gb = parseCapacityToGb(m[1]!, m[2]!);
      if (gb !== null && gb >= 1 && gb <= MAX_STORAGE_GB) {
        if (minStorageGb === null || gb > minStorageGb) {
          minStorageGb = gb;
        }
        return true;
      }
      return false;
    });
    for (const sp of spans) appendItem(consumedSpans, sp);
    workingFolded = maskSpans(workingFolded, spans);
  }

  const tbSpans = collectRegexSpans(
    workingFolded,
    STORAGE_STANDALONE_TB_RE,
    (m) => {
      const gb = parseCapacityToGb(m[1]!, 'tb');
      if (gb !== null && gb >= 512 && gb <= MAX_STORAGE_GB) {
        if (minStorageGb === null || gb > minStorageGb) {
          minStorageGb = gb;
        }
        return true;
      }
      return false;
    }
  );
  for (const sp of tbSpans) appendItem(consumedSpans, sp);
  workingFolded = maskSpans(workingFolded, tbSpans);

  const gbSpans = collectRegexSpans(
    workingFolded,
    STORAGE_STANDALONE_GB_RE,
    (m) => {
      const gb = Number.parseInt(m[1]!, 10);
      if (gb >= 64 && gb <= MAX_STORAGE_GB) {
        if (minStorageGb === null || gb > minStorageGb) {
          minStorageGb = gb;
        }
        return true;
      }
      return false;
    }
  );
  for (const sp of gbSpans) appendItem(consumedSpans, sp);
  workingFolded = maskSpans(workingFolded, gbSpans);

  // 5. Minimum 5-star rating (`minStars5`, strictly 0..5).
  let minStars5: number | null = null;
  for (const starRe of [STARS_SUFFIX_RE, STARS_PREFIX_SYMBOL_RE]) {
    const spans = collectRegexSpans(workingFolded, starRe, (m) => {
      const rawNum = Number(m[1]!.replace(',', '.'));
      if (Number.isFinite(rawNum) && rawNum > 0 && rawNum <= 5) {
        const rounded = roundScore(rawNum, 1);
        if (rounded > 0 && rounded <= 5) {
          if (minStars5 === null || rounded > minStars5) {
            minStars5 = normalizeZero(rounded);
          }
          return true;
        }
      }
      return false;
    });
    for (const sp of spans) appendItem(consumedSpans, sp);
    workingFolded = maskSpans(workingFolded, spans);
  }

  // Mask non-price hardware specs (e.g. 5000mAh, 144Hz, 65W) only for price parsing
  // without removing them from potential search keywords if meaningful.
  const nonPriceSpecSpans = collectRegexSpans(
    workingFolded,
    NON_PRICE_SPEC_MASK_RE,
    () => true
  );
  let priceScanText = maskSpans(workingFolded, nonPriceSpecSpans);

  // 6. Budget / Price bounds (`minPriceVnd`, `maxPriceVnd`).
  let minPriceVnd: number | null = null;
  let maxPriceVnd: number | null = null;

  const rangeSpans = collectRegexSpans(priceScanText, PRICE_RANGE_RE, (m) => {
    const leftNum = m[1]!;
    const leftUnit = m[2] ?? '';
    const leftSub = m[3] ?? '';
    const rightNum = m[4]!;
    const rightUnit = m[5]!;
    const rightSub = m[6] ?? '';
    if (!isExplicitPriceUnit(rightUnit)) return false;
    const trimmedLeftNum = leftNum.trim();
    const isLeftAlreadyLiteralVnd =
      !leftUnit &&
      (/^\d{1,3}(?:[,.\s]\d{3}){2,}$/.test(trimmedLeftNum) ||
        /^\d{6,10}$/.test(trimmedLeftNum) ||
        (parsePriceMultiplier(rightUnit) === 1_000 &&
          (/^\d{1,3}[,.\s]\d{3}$/.test(trimmedLeftNum) ||
            /^\d{5,10}$/.test(trimmedLeftNum))));
    const effectiveLeftUnit = isLeftAlreadyLiteralVnd
      ? ''
      : leftUnit || rightUnit;
    const minVal = parseBoundedPriceValue(leftNum, effectiveLeftUnit, leftSub);
    const maxVal = parseBoundedPriceValue(rightNum, rightUnit, rightSub);
    if (minVal !== null && maxVal !== null) {
      minPriceVnd = Math.min(minVal, maxVal);
      maxPriceVnd = Math.max(minVal, maxVal);
      return true;
    }
    return false;
  });
  for (const sp of rangeSpans) appendItem(consumedSpans, sp);
  priceScanText = maskSpans(priceScanText, rangeSpans);

  const upperSpans = collectRegexSpans(
    priceScanText,
    PRICE_UPPER_BOUND_RE,
    (m) => {
      const numStr = m[1]!;
      const unitStr = m[2] ?? '';
      const subDigit = m[3] ?? '';
      const parsed = parseBoundedPriceValue(numStr, unitStr, subDigit);
      if (parsed !== null) {
        if (maxPriceVnd === null || parsed < maxPriceVnd) {
          maxPriceVnd = parsed;
        }
        return true;
      }
      return false;
    }
  );
  for (const sp of upperSpans) appendItem(consumedSpans, sp);
  priceScanText = maskSpans(priceScanText, upperSpans);

  const lowerSpans = collectRegexSpans(
    priceScanText,
    PRICE_LOWER_BOUND_RE,
    (m) => {
      const numStr = m[1]!;
      const unitStr = m[2] ?? '';
      const subDigit = m[3] ?? '';
      const parsed = parseBoundedPriceValue(numStr, unitStr, subDigit);
      if (parsed !== null) {
        if (minPriceVnd === null || parsed > minPriceVnd) {
          minPriceVnd = parsed;
        }
        return true;
      }
      return false;
    }
  );
  for (const sp of lowerSpans) appendItem(consumedSpans, sp);
  priceScanText = maskSpans(priceScanText, lowerSpans);

  if (maxPriceVnd === null && minPriceVnd === null) {
    const unitSpans = collectRegexSpans(
      priceScanText,
      PRICE_STANDALONE_WITH_UNIT_RE,
      (m) => {
        const numStr = m[1]!;
        const unitStr = m[2]!;
        const subDigit = m[3] ?? '';
        if (!isExplicitPriceUnit(unitStr)) return false;
        const parsed = parseBoundedPriceValue(numStr, unitStr, subDigit);
        if (parsed !== null) {
          maxPriceVnd = parsed;
          return true;
        }
        return false;
      }
    );
    for (const sp of unitSpans) appendItem(consumedSpans, sp);
    priceScanText = maskSpans(priceScanText, unitSpans);
  }

  if (maxPriceVnd === null && minPriceVnd === null) {
    const groupedSpans = collectRegexSpans(
      priceScanText,
      PRICE_STANDALONE_GROUPED_MILLIONS_RE,
      (m) => {
        const parsed = parseBoundedPriceValue(m[1]!, '');
        if (parsed !== null) {
          maxPriceVnd = parsed;
          return true;
        }
        return false;
      }
    );
    for (const sp of groupedSpans) appendItem(consumedSpans, sp);
  }

  if (
    minPriceVnd !== null &&
    maxPriceVnd !== null &&
    minPriceVnd > maxPriceVnd
  ) {
    const swap = minPriceVnd;
    minPriceVnd = maxPriceVnd;
    maxPriceVnd = swap;
  }

  // 7. Clean remaining keywords (stripping consumed clauses, stopwords, and generic brand nouns,
  //    while preserving single-digit model generations and single-letter model family tokens).
  let unconsumedOriginal = maskSpans(query, mapSpansToOriginal(consumedSpans));
  if (unconsumedOriginal) {
    const foldedUnconsumed = foldTextWithSpanMap(unconsumedOriginal);
    const noiseSpans = collectRegexSpans(
      foldedUnconsumed.folded,
      NON_KEYWORD_NOISE_MASK_RE,
      () => true
    );
    if (minStorageGb !== null) {
      const singleDigitRamSpans = collectRegexSpans(
        foldedUnconsumed.folded,
        SINGLE_DIGIT_RAM_NOISE_RE,
        () => true
      );
      for (const sp of singleDigitRamSpans) appendItem(noiseSpans, sp);
    }
    if (noiseSpans.length > 0) {
      unconsumedOriginal = maskSpans(
        unconsumedOriginal,
        foldedUnconsumed.mapSpansToOriginal(noiseSpans)
      );
    }
  }
  const rawWordTokens = unconsumedOriginal
    .split(/[^\p{L}\p{N}.+-]+/u)
    .map((tok) => tok.replace(/^[.+-]+|[.+-]+$/g, '').trim())
    .filter((tok) => tok.length > 0);
  const keywords: string[] = [];
  const seenKeywords = new Set<string>();

  for (let i = 0; i < rawWordTokens.length; i += 1) {
    if (keywords.length >= MAX_SHOPPING_INTENT_KEYWORDS) break;
    const rawTok = rawWordTokens[i]!;
    if (rawTok.length > 40) continue;
    const lowerTok = rawTok.toLowerCase();
    if (
      rawTok.length === 1 &&
      !shouldKeepSingleCharKeywordToken(rawTok, lowerTok, rawWordTokens, i)
    ) {
      continue;
    }
    if (isUnsafeKey(lowerTok)) continue;
    const foldedTok = foldDiacritics(lowerTok);
    if (!foldedTok) continue;
    if (
      (rawTok.length > 1 && STOPWORDS_FOLDED.has(foldedTok)) ||
      exactBrandNounsFolded.has(foldedTok)
    ) {
      continue;
    }
    if (seenKeywords.has(foldedTok)) continue;
    seenKeywords.add(foldedTok);
    appendItem(keywords, lowerTok);
  }

  const criteria: ShoppingIntentCriteria = {
    categorySlug,
    minPriceVnd,
    maxPriceVnd,
    minRamGb,
    minStorageGb,
    brands,
    trustedMerchantsOnly,
    genuineDealsOnly,
    minStars5,
    keywords,
  };

  return {
    query,
    locale,
    criteria,
    summaryChips: buildShoppingIntentSummary(criteria, locale),
  };
}

export function validateIntentParseRequest(rawBody: unknown): {
  readonly query: string;
  readonly locale: SupportedRateLocale;
} {
  if (!isPlainRecord(rawBody)) {
    throw new PublicApiError('Request body must be a JSON object');
  }
  const rawQuery = ownProp(rawBody, 'query');
  if (typeof rawQuery !== 'string') {
    throw new PublicApiError('Field "query" must be a non-empty string');
  }
  if (rawQuery.length > MAX_SHOPPING_INTENT_QUERY_CHARS * 4) {
    throw new PublicApiError(
      `Field "query" must be at most ${MAX_SHOPPING_INTENT_QUERY_CHARS} characters`
    );
  }
  const cleaned = cleanText(rawQuery);
  if (!cleaned) {
    throw new PublicApiError('Field "query" must be a non-empty string');
  }
  if (cleaned.length > MAX_SHOPPING_INTENT_QUERY_CHARS) {
    throw new PublicApiError(
      `Field "query" must be at most ${MAX_SHOPPING_INTENT_QUERY_CHARS} characters`
    );
  }
  const unsupportedCurrency = detectUnsupportedCurrencyInQuery(cleaned);
  if (unsupportedCurrency !== null) {
    throw new PublicApiError(
      `Unsupported currency (${unsupportedCurrency}) in shopping goal; specify budgets in VND (for example 25tr or 25,000,000 VND)`
    );
  }
  const locale = parseStrictSupportedLocale(ownProp(rawBody, 'locale'), true);
  return { query: cleaned, locale };
}

function parseStrictOptionalBoundedInt(
  raw: unknown,
  fieldName: string,
  min: number,
  max: number
): number | null {
  if (raw === null || raw === undefined) return null;
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isSafeInteger(Math.round(raw))
  ) {
    throw new PublicApiError(`Field "${fieldName}" must be an integer or null`);
  }
  if (!Number.isInteger(raw) || raw < min || raw > max) {
    throw new PublicApiError(
      `Field "${fieldName}" must be an integer between ${min} and ${max}`
    );
  }
  return normalizeZero(raw);
}

function parseStrictOptionalStars5(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new PublicApiError(
      'Field "minStars5" must be a 5-star number between 0.1 and 5 or null'
    );
  }
  if (raw < 0.1 || raw > 5) {
    throw new PublicApiError(
      'Field "minStars5" must be on the 5-star scale (>= 0.1 and <= 5)'
    );
  }
  const rounded = roundScore(raw, 1);
  if (rounded < 0.1 || rounded > 5) {
    throw new PublicApiError(
      'Field "minStars5" must be on the 5-star scale (>= 0.1 and <= 5)'
    );
  }
  return normalizeZero(rounded);
}

function parseStrictStringArray(
  raw: unknown,
  fieldName: string,
  maxItems: number,
  maxItemLength: number,
  lowercase: boolean
): string[] {
  if (raw === undefined || raw === null) return [];
  if (!safeIsArray(raw)) {
    throw new PublicApiError(
      `Field "${fieldName}" must be an array of strings`
    );
  }
  let rawLen = 0;
  try {
    rawLen = raw.length;
  } catch {
    throw new PublicApiError(
      `Field "${fieldName}" must be an array of strings`
    );
  }
  if (!Number.isSafeInteger(rawLen) || rawLen < 0 || rawLen > maxItems * 4) {
    throw new PublicApiError(
      `Field "${fieldName}" exceeds maximum allowed length`
    );
  }
  const items = denseOwnElements<unknown>(raw, maxItems * 4);
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i];
    if (typeof entry !== 'string') {
      throw new PublicApiError(
        `Field "${fieldName}" must contain only strings`
      );
    }
    const cleaned = cleanText(entry);
    if (!cleaned) continue;
    if (cleaned.length > maxItemLength || isUnsafeKey(cleaned)) {
      throw new PublicApiError(
        `Field "${fieldName}" contains an invalid or overlong token`
      );
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    appendItem(out, lowercase ? key : cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function validateShoppingIntentCriteria(
  rawCriteria: unknown
): ShoppingIntentCriteria {
  if (!isPlainRecord(rawCriteria)) {
    throw new PublicApiError('Field "criteria" must be a JSON object');
  }

  const rawCategory = ownProp(rawCriteria, 'categorySlug');
  let categorySlug: CanonicalCategorySlug | null = null;
  if (rawCategory !== null && rawCategory !== undefined && rawCategory !== '') {
    if (typeof rawCategory !== 'string' || rawCategory.length > 64) {
      throw new PublicApiError('Field "categorySlug" is invalid');
    }
    const normalizedCat = cleanText(rawCategory).toLowerCase();
    if (!isCanonicalCategorySlug(normalizedCat)) {
      throw new PublicApiError(
        'Field "categorySlug" is not a recognized category'
      );
    }
    if (isNonRetailCategoryOrEntity(normalizedCat)) {
      throw new PublicApiError(
        'Field "categorySlug" must be a retail shopping category'
      );
    }
    categorySlug = normalizedCat;
  }

  const minPriceVnd = parseStrictOptionalBoundedInt(
    ownProp(rawCriteria, 'minPriceVnd'),
    'minPriceVnd',
    1_000,
    MAX_VALID_VND_PRICE
  );
  const maxPriceVnd = parseStrictOptionalBoundedInt(
    ownProp(rawCriteria, 'maxPriceVnd'),
    'maxPriceVnd',
    1_000,
    MAX_VALID_VND_PRICE
  );
  if (
    minPriceVnd !== null &&
    maxPriceVnd !== null &&
    minPriceVnd > maxPriceVnd
  ) {
    throw new PublicApiError('Field "minPriceVnd" cannot exceed "maxPriceVnd"');
  }

  const minRamGb = parseStrictOptionalBoundedInt(
    ownProp(rawCriteria, 'minRamGb'),
    'minRamGb',
    1,
    MAX_RAM_GB
  );
  const minStorageGb = parseStrictOptionalBoundedInt(
    ownProp(rawCriteria, 'minStorageGb'),
    'minStorageGb',
    1,
    MAX_STORAGE_GB
  );

  const brands = parseStrictStringArray(
    ownProp(rawCriteria, 'brands'),
    'brands',
    MAX_SHOPPING_INTENT_BRANDS,
    40,
    false
  );

  const rawTrusted = ownProp(rawCriteria, 'trustedMerchantsOnly');
  if (rawTrusted !== undefined && typeof rawTrusted !== 'boolean') {
    throw new PublicApiError('Field "trustedMerchantsOnly" must be a boolean');
  }
  const trustedMerchantsOnly = rawTrusted === true;

  const rawGenuine = ownProp(rawCriteria, 'genuineDealsOnly');
  if (rawGenuine !== undefined && typeof rawGenuine !== 'boolean') {
    throw new PublicApiError('Field "genuineDealsOnly" must be a boolean');
  }
  const genuineDealsOnly = rawGenuine === true;

  const minStars5 = parseStrictOptionalStars5(
    ownProp(rawCriteria, 'minStars5')
  );

  const keywords = parseStrictStringArray(
    ownProp(rawCriteria, 'keywords'),
    'keywords',
    MAX_SHOPPING_INTENT_KEYWORDS,
    40,
    true
  );

  const hasAnyCriterion =
    categorySlug !== null ||
    minPriceVnd !== null ||
    maxPriceVnd !== null ||
    minRamGb !== null ||
    minStorageGb !== null ||
    brands.length > 0 ||
    trustedMerchantsOnly ||
    genuineDealsOnly ||
    minStars5 !== null ||
    keywords.length > 0;

  if (!hasAnyCriterion) {
    throw new PublicApiError(
      'At least one shopping intent criterion must be specified'
    );
  }

  return {
    categorySlug,
    minPriceVnd,
    maxPriceVnd,
    minRamGb,
    minStorageGb,
    brands,
    trustedMerchantsOnly,
    genuineDealsOnly,
    minStars5,
    keywords,
  };
}

export function validateIntentMatchRequest(rawBody: unknown): {
  readonly criteria: ShoppingIntentCriteria;
  readonly locale: SupportedRateLocale;
  readonly limit: number;
} {
  if (!isPlainRecord(rawBody)) {
    throw new PublicApiError('Request body must be a JSON object');
  }
  const locale = parseStrictSupportedLocale(ownProp(rawBody, 'locale'), true);
  const rawLimit = ownProp(rawBody, 'limit');
  let limit = DEFAULT_SHOPPING_INTENT_MATCH_LIMIT;
  if (rawLimit !== undefined && rawLimit !== null) {
    const parsedLimit = parseStrictOptionalBoundedInt(
      rawLimit,
      'limit',
      1,
      MAX_SHOPPING_INTENT_MATCH_LIMIT
    );
    if (parsedLimit !== null) {
      limit = parsedLimit;
    }
  }

  const nestedCriteria = ownProp(rawBody, 'criteria');
  const criteriaSource =
    nestedCriteria !== undefined ? nestedCriteria : rawBody;
  const criteria = validateShoppingIntentCriteria(criteriaSource);

  return { criteria, locale, limit };
}

export interface ValidatedIntentCheckItem {
  readonly id: string;
  readonly criteria: ShoppingIntentCriteria;
}

export function validateIntentCheckRequest(rawBody: unknown): {
  readonly intents: ValidatedIntentCheckItem[];
  readonly locale: SupportedRateLocale;
  readonly limit: number;
} {
  if (!isPlainRecord(rawBody)) {
    throw new PublicApiError('Request body must be a JSON object');
  }
  const locale = parseStrictSupportedLocale(ownProp(rawBody, 'locale'), true);
  const rawLimit = ownProp(rawBody, 'limit');
  let limit = DEFAULT_SHOPPING_INTENT_CHECK_LIMIT;
  if (rawLimit !== undefined && rawLimit !== null) {
    const parsedLimit = parseStrictOptionalBoundedInt(
      rawLimit,
      'limit',
      1,
      MAX_SHOPPING_INTENT_CHECK_LIMIT
    );
    if (parsedLimit !== null) {
      limit = parsedLimit;
    }
  }

  const rawIntents = ownProp(rawBody, 'intents');
  if (!safeIsArray(rawIntents)) {
    throw new PublicApiError('Field "intents" must be an array');
  }
  let rawLen = 0;
  try {
    rawLen = rawIntents.length;
  } catch {
    throw new PublicApiError('Field "intents" must be an array');
  }
  if (!Number.isSafeInteger(rawLen) || rawLen < 1) {
    throw new PublicApiError(
      `Field "intents" must contain between 1 and ${MAX_SHOPPING_INTENT_CHECK_BATCH} items`
    );
  }
  if (rawLen > MAX_SHOPPING_INTENT_CHECK_BATCH) {
    throw new PublicApiError(
      `Field "intents" exceeds maximum batch size of ${MAX_SHOPPING_INTENT_CHECK_BATCH}`
    );
  }

  const intents: ValidatedIntentCheckItem[] = [];
  const seenIds = new Set<string>();

  for (let idx = 0; idx < rawLen; idx += 1) {
    let entry: unknown;
    try {
      if (!Object.hasOwn(rawIntents, idx)) {
        throw new PublicApiError(
          'Each item in "intents" must be a JSON object'
        );
      }
      entry = rawIntents[idx];
    } catch (err) {
      if (err instanceof PublicApiError) throw err;
      throw new PublicApiError('Each item in "intents" must be a JSON object');
    }
    if (!isPlainRecord(entry)) {
      throw new PublicApiError('Each item in "intents" must be a JSON object');
    }

    const rawId = ownProp(entry, 'id');
    let id: string;
    if (rawId === undefined || rawId === null || rawId === '') {
      id = `intent-${idx + 1}`;
    } else {
      if (typeof rawId !== 'string') {
        throw new PublicApiError('Field "intents[].id" must be a string');
      }
      const cleanedId = cleanText(rawId);
      if (!SAFE_INTENT_CHECK_ID_RE.test(cleanedId) || isUnsafeKey(cleanedId)) {
        throw new PublicApiError(
          'Field "intents[].id" must be 1 to 64 safe ASCII identifier characters'
        );
      }
      id = cleanedId;
    }

    if (seenIds.has(id)) {
      throw new PublicApiError('Field "intents" contains duplicate intent id');
    }
    seenIds.add(id);

    const nestedCriteria = ownProp(entry, 'criteria');
    const criteriaSource =
      nestedCriteria !== undefined ? nestedCriteria : entry;
    const criteria = validateShoppingIntentCriteria(criteriaSource);

    appendItem(intents, { id, criteria });
  }

  return { intents, locale, limit };
}

export interface ShoppingIntentMatchDeps {
  readonly nowMs?: number;
  readonly getMasterProducts?: (
    params?: MasterProductFilterParams
  ) => Promise<MasterProduct[]>;
  readonly getMasterProductOffersBatch?: (
    masterIds: readonly string[]
  ) => Promise<ReadonlyMap<string, MerchantOffer[]>>;
  readonly getItemLinksForMasters?: (
    masterIds: readonly string[]
  ) => Promise<ReadonlyMap<string, MasterItemLink>>;
  readonly getCategorySlugById?: () => Promise<ReadonlyMap<string, string>>;
}

function isSafeHttpOfferUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = cleanText(rawUrl);
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      !host.includes('.') ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..') ||
      host.startsWith('[') ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^\d+(?:\.\d+){3}$/.test(host)
    ) {
      return '';
    }
    return trimmed;
  } catch {
    return '';
  }
}

function resolvePositiveSpecInt(
  raw: unknown,
  maxInclusive: number
): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const rounded = Math.round(raw);
    return rounded > 0 && rounded <= maxInclusive
      ? normalizeZero(rounded)
      : null;
  }
  if (typeof raw === 'string') {
    const cleaned = cleanText(raw);
    const m = /^(\d{1,5}(?:[.,]\d{1,2})?)(?:\s*(tb|gb))?$/i.exec(cleaned);
    if (m?.[1]) {
      const unit = m[2]?.toLowerCase() ?? 'gb';
      const val = parseCapacityToGb(m[1], unit);
      return val !== null && val > 0 && val <= maxInclusive
        ? normalizeZero(val)
        : null;
    }
  }
  return null;
}

function resolveCandidateRamGb(master: MasterProduct): number | null {
  const fromCompare = resolveCompareRamGb(master);
  if (fromCompare !== null) return fromCompare;
  if (!isPlainRecord(master)) return null;

  const specs = ownProp(master, 'specifications');
  if (isPlainRecord(specs)) {
    const direct = resolvePositiveSpecInt(ownProp(specs, 'ram_gb'), MAX_RAM_GB);
    if (direct !== null) return direct;
    const mem = ownProp(specs, 'memory');
    if (isPlainRecord(mem)) {
      const fromMem = resolvePositiveSpecInt(
        ownProp(mem, 'ram_gb') ?? ownProp(mem, 'ram'),
        MAX_RAM_GB
      );
      if (fromMem !== null) return fromMem;
    }
  }

  const title = cleanText(ownProp(master, 'name'));
  if (title) {
    const slash =
      /\b(\d{1,3})\s*(?:GB|G)?\s*\/\s*(\d{1,4}(?:[.,]\d{1,2})?)\s*(TB|GB)\b/i.exec(
        title
      );
    if (slash?.[1] && slash?.[2] && slash?.[3]) {
      const rawRam = resolvePositiveSpecInt(slash[1], MAX_RAM_GB);
      const stGb = parseCapacityToGb(slash[2], slash[3]);
      if (rawRam !== null && stGb !== null && stGb >= 32 && rawRam < stGb) {
        return rawRam;
      }
    }
    const pair =
      /\b(4|6|8|12|16|18|24|32|36|48|64|96|128)\s*GB\s+(?:128|256|512|1024|2048)\s*GB\b|\b(8|12|16|18|24|32|36|48|64|96|128)\s*GB\s+[1-8](?:[.,]\d{1,2})?\s*TB\b/i.exec(
        title
      );
    const pairRam = pair?.[1] ?? pair?.[2];
    if (pairRam) {
      const parsed = resolvePositiveSpecInt(pairRam, MAX_RAM_GB);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function resolveCandidateStorageGb(master: MasterProduct): number | null {
  const fromCompare = resolveCompareStorageGb(master);
  if (fromCompare !== null) return fromCompare;
  if (!isPlainRecord(master)) return null;

  const specs = ownProp(master, 'specifications');
  if (isPlainRecord(specs)) {
    const direct = resolvePositiveSpecInt(
      ownProp(specs, 'storage_gb') ?? ownProp(specs, 'rom_gb'),
      MAX_STORAGE_GB
    );
    if (direct !== null) return direct;
    const mem = ownProp(specs, 'memory');
    if (isPlainRecord(mem)) {
      const fromMem = resolvePositiveSpecInt(
        ownProp(mem, 'storage_gb') ?? ownProp(mem, 'storage'),
        MAX_STORAGE_GB
      );
      if (fromMem !== null) return fromMem;
    }
  }

  const title = cleanText(ownProp(master, 'name'));
  if (title) {
    const slash =
      /\b\d{1,3}\s*(?:GB|G)?\s*\/\s*(\d{1,4}(?:[.,]\d{1,2})?)\s*(TB|GB)\b/i.exec(
        title
      );
    if (slash?.[1] && slash?.[2]) {
      const gb = parseCapacityToGb(slash[1], slash[2]);
      if (gb !== null && gb >= 32 && gb <= MAX_STORAGE_GB) return gb;
    }
    const tb = /(?<![0-9.,])\b(\d{1,2}(?:[.,]\d{1,2})?)\s*TB\b/i.exec(title);
    if (tb?.[1]) {
      const gb = parseCapacityToGb(tb[1], 'tb');
      if (gb !== null && gb >= 512 && gb <= MAX_STORAGE_GB) return gb;
    }
    const rom = /(?<![0-9.,])\b(128|256|512|1024|2048)\s*GB\b/i.exec(title);
    if (rom?.[1]) {
      return Number.parseInt(rom[1], 10);
    }
  }
  return null;
}

function resolveProductReviewCount(
  product: Record<string, unknown>
): number | null {
  const toPositiveInt = (val: unknown): number | null => {
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
      return null;
    }
    const rounded = Math.round(val);
    return rounded > 0 && rounded <= 10_000_000 ? normalizeZero(rounded) : null;
  };
  const authentic = ownProp(product, 'authentic_review_count');
  if (typeof authentic === 'number' && Number.isFinite(authentic)) {
    return authentic > 0 ? toPositiveInt(authentic) : null;
  }
  return (
    toPositiveInt(ownProp(product, 'total_reviews')) ??
    toPositiveInt(ownProp(product, 'review_count'))
  );
}

function buildProductSearchHaystackFolded(
  product: Record<string, unknown>
): string {
  const parts: string[] = [];
  for (const key of [
    'name',
    'brand',
    'model',
    'slug',
    'variant_name',
    'chipset',
  ]) {
    const val = ownProp(product, key);
    if (typeof val === 'string' && val.length > 0) {
      appendItem(parts, sliceUtf16Safe(val, 256));
    }
  }
  const specs = ownProp(product, 'specifications');
  if (isPlainRecord(specs)) {
    for (const sk of ['processor', 'cpu', 'chipset', 'display', 'resolution']) {
      const sv = ownProp(specs, sk);
      if (typeof sv === 'string' && sv.length > 0) {
        appendItem(parts, sliceUtf16Safe(sv, 120));
      }
    }
    const hw = ownProp(specs, 'hardware');
    if (isPlainRecord(hw)) {
      for (const hk of ['processor', 'cpu', 'chipset']) {
        const hv = ownProp(hw, hk);
        if (typeof hv === 'string' && hv.length > 0) {
          appendItem(parts, sliceUtf16Safe(hv, 120));
        }
      }
    }
  }
  const keySpecs = ownProp(product, 'key_specs');
  if (isPlainRecord(keySpecs)) {
    let specKeys: string[] = [];
    try {
      specKeys = Object.keys(keySpecs).slice(0, 16);
    } catch {
      specKeys = [];
    }
    for (let i = 0; i < specKeys.length; i += 1) {
      const sk = specKeys[i]!;
      const sv = ownProp(keySpecs, sk);
      if (typeof sv === 'string' || typeof sv === 'number') {
        appendItem(parts, sliceUtf16Safe(String(sv), 120));
      }
    }
  }
  return foldDiacritics(parts.join(' '));
}

interface EvaluatedOffer {
  readonly id: string;
  readonly platform: string;
  readonly merchantName: string;
  readonly priceVnd: number;
  readonly originalPriceVnd: number | null;
  readonly isOfficialMall: boolean;
  readonly isTrustedMerchant: boolean;
  readonly verifiedSafe: boolean;
  readonly baitPriceWarning: boolean;
  readonly trustScore: number | null;
  readonly effectiveRiskScore: number | null;
  readonly pricingRiskScore: number | null;
  readonly hasSellerEvidence: boolean;
  readonly url: string;
  readonly observedAt: string;
}

const MIN_OFFERS_FOR_ALL_TIME_LOW = 3;

function resolveOfferEffectiveMerchantRisk(
  merchantObj: Record<string, unknown> | null
): number | null {
  if (!merchantObj) return null;
  const risk = ownProp(merchantObj, 'risk_score');
  if (typeof risk !== 'number' || !Number.isFinite(risk)) {
    return null;
  }
  const rawDosafeKnown = ownProp(merchantObj, 'dosafe_risk_known');
  const rawDosafe = ownProp(merchantObj, 'dosafe_risk_score');
  const dosafe =
    rawDosafeKnown === false
      ? 0
      : typeof rawDosafe === 'number' && Number.isFinite(rawDosafe)
        ? rawDosafe
        : 0;
  const rawReview = ownProp(merchantObj, 'review_risk_score');
  const review =
    typeof rawReview === 'number' && Number.isFinite(rawReview) ? rawReview : 0;
  return normalizeZero(
    Math.min(100, Math.max(0, Math.max(risk, dosafe, review)))
  );
}

function computeEvaluatedOffersMedianVnd(
  sortedOffers: readonly EvaluatedOffer[],
  currency: 'VND' | 'PCT'
): number {
  if (sortedOffers.length === 0) return 0;
  const mid = Math.floor(sortedOffers.length / 2);
  if (sortedOffers.length % 2 === 1) {
    return sortedOffers[mid]!.priceVnd;
  }
  return sanitizeCurrencyPriceValue(
    (sortedOffers[mid - 1]!.priceVnd + sortedOffers[mid]!.priceVnd) / 2,
    currency
  );
}

function evaluateSelectedOfferDealSignal(
  offer: EvaluatedOffer,
  marketMinPriceVnd: number,
  marketMedianPriceVnd: number,
  marketOfferCount: number
): {
  readonly dealVerdict: ShoppingIntentDealVerdict;
  readonly savingsVsMedianPct: number | null;
  readonly savingsVsMedianVnd: number | null;
} {
  if (marketOfferCount < 2 || marketMedianPriceVnd <= 0) {
    return {
      dealVerdict: 'none',
      savingsVsMedianPct: null,
      savingsVsMedianVnd: null,
    };
  }

  if (
    offer.originalPriceVnd !== null &&
    offer.originalPriceVnd > offer.priceVnd
  ) {
    const fakeMarkupPct = Number(
      (
        ((offer.originalPriceVnd - marketMedianPriceVnd) /
          marketMedianPriceVnd) *
        100
      ).toFixed(1)
    );
    if (
      Number.isFinite(fakeMarkupPct) &&
      fakeMarkupPct >= FAKE_MARKUP_THRESHOLD_PCT &&
      offer.priceVnd >= marketMedianPriceVnd
    ) {
      return {
        dealVerdict: 'fake_sale_trap',
        savingsVsMedianPct: null,
        savingsVsMedianVnd: null,
      };
    }
  }

  if (
    (offer.effectiveRiskScore ?? 100) <= 30 &&
    (offer.pricingRiskScore === null || offer.pricingRiskScore <= 30) &&
    offer.priceVnd < marketMedianPriceVnd
  ) {
    // Deep-discount outliers (>= 15% below market median) require verified
    // seller/listing evidence before receiving a deal verdict (DOS/Rate#4818).
    if (
      offer.priceVnd * 100 <= marketMedianPriceVnd * 85 &&
      !offer.hasSellerEvidence
    ) {
      return {
        dealVerdict: 'none',
        savingsVsMedianPct: null,
        savingsVsMedianVnd: null,
      };
    }
    const rawSavVnd = Math.round(marketMedianPriceVnd - offer.priceVnd);
    const rawPct = Number(
      ((rawSavVnd / marketMedianPriceVnd) * 100).toFixed(1)
    );
    if (rawSavVnd > 0 && Number.isFinite(rawPct) && rawPct > 0) {
      const isAllTimeLow =
        marketOfferCount >= MIN_OFFERS_FOR_ALL_TIME_LOW &&
        offer.priceVnd <= marketMinPriceVnd &&
        rawPct >= 2.0;
      return {
        dealVerdict: isAllTimeLow ? 'all_time_low' : 'genuine_deal',
        savingsVsMedianPct: normalizeZero(rawPct),
        savingsVsMedianVnd: normalizeZero(rawSavVnd),
      };
    }
  }

  return {
    dealVerdict: 'none',
    savingsVsMedianPct: null,
    savingsVsMedianVnd: null,
  };
}

function evaluatePlausibleOffers(
  rawOffers: readonly MerchantOffer[],
  nowMs?: number
): {
  readonly evaluated: EvaluatedOffer[];
  readonly platformCount: number;
} {
  const evalNowMs =
    typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const currentCandidates: Array<{
    price_current: number;
    availability: OfferAvailability;
    platform: string;
    observed_at: string;
    source: Record<string, unknown>;
    merchantObj: Record<string, unknown> | null;
  }> = [];

  // Scan up to MAX_RAW_OFFERS_SCAN_PER_MASTER first, filter for verified current
  // in-stock unflagged offers, sort by price ASC, and apply MAX_OFFERS_PER_MASTER
  // AFTER eligibility filtering so sold-out/stale/bait rows never crowd out live stock.
  const denseOffers = denseOwnElements<unknown>(
    rawOffers,
    MAX_RAW_OFFERS_SCAN_PER_MASTER
  );
  for (let i = 0; i < denseOffers.length; i += 1) {
    const entry = denseOffers[i];
    if (!isPlainRecord(entry)) continue;
    const rawPrice = ownProp(entry, 'price_current');
    if (
      typeof rawPrice !== 'number' ||
      !Number.isFinite(rawPrice) ||
      rawPrice <= 0 ||
      rawPrice > MAX_VALID_VND_PRICE
    ) {
      continue;
    }
    const availability: OfferAvailability | null = toOfferAvailability(
      ownProp(entry, 'availability')
    );
    if (availability !== 'in_stock') {
      continue;
    }
    const rawObs = ownProp(entry, 'observed_at');
    if (typeof rawObs !== 'string') {
      continue;
    }
    const normalizedObsIso = resolveNewestFreshnessIso([rawObs]);
    if (normalizedObsIso === DATA_FRESHNESS_UNKNOWN) {
      continue;
    }

    const rawMerchant = ownProp(entry, 'merchant');
    const merchantObj = isPlainRecord(rawMerchant) ? rawMerchant : null;
    if (merchantObj && ownProp(merchantObj, 'bait_price_warning') === true) {
      continue;
    }

    const merchantPlatform = merchantObj
      ? cleanText(ownProp(merchantObj, 'platform')).toLowerCase()
      : '';
    const offerPlatform = cleanText(ownProp(entry, 'platform')).toLowerCase();
    const platform = sliceUtf16Safe(
      merchantPlatform || offerPlatform || 'shopee',
      32
    );

    const snap = {
      price_current: rawPrice,
      availability,
      platform,
      observed_at: normalizedObsIso,
      source: entry,
      merchantObj,
    };
    if (isOfferCurrent(snap, evalNowMs) && !isOfferNonNew(entry)) {
      appendItem(currentCandidates, snap);
    }
  }

  currentCandidates.sort((a, b) => a.price_current - b.price_current);
  const boundedCandidates =
    currentCandidates.length > MAX_OFFERS_PER_MASTER
      ? currentCandidates.slice(0, MAX_OFFERS_PER_MASTER)
      : currentCandidates;

  const plausible = plausibleOffers(boundedCandidates);
  const evaluated: EvaluatedOffer[] = [];
  const platforms = new Set<string>();

  for (let i = 0; i < plausible.length; i += 1) {
    const item = plausible[i]!;
    const src = item.source;
    const merchantObj = item.merchantObj;
    const priceVnd = Math.round(item.price_current);
    if (priceVnd <= 0 || priceVnd > MAX_VALID_VND_PRICE) continue;

    const rawOrig = ownProp(src, 'price_original');
    const origNum =
      typeof rawOrig === 'number' && Number.isFinite(rawOrig) ? rawOrig : 0;
    const originalPriceVnd = normalizeOfferOriginalPrice(priceVnd, origNum);

    const baitPriceWarning = merchantObj
      ? ownProp(merchantObj, 'bait_price_warning') === true
      : false;
    const isOfficialMall = merchantObj
      ? ownProp(merchantObj, 'is_official') === true
      : false;

    const pricingRisk = merchantObj
      ? (resolveMerchantPricingRisk(merchantObj)?.score ?? null)
      : null;

    const badge = merchantObj
      ? evaluateMerchantTrustBadge({
          dosafe_risk_score: ownProp(merchantObj, 'dosafe_risk_score') as
            number | string | null | undefined,
          dosafe_risk_known:
            typeof ownProp(merchantObj, 'dosafe_risk_known') === 'boolean'
              ? (ownProp(merchantObj, 'dosafe_risk_known') as boolean)
              : undefined,
          review_risk_score: ownProp(merchantObj, 'review_risk_score') as
            number | string | null | undefined,
          review_risk_breakdown: isPlainRecord(
            ownProp(merchantObj, 'review_risk_breakdown')
          )
            ? (ownProp(merchantObj, 'review_risk_breakdown') as {
                total_reviews?: unknown;
                reason_codes?: unknown;
              })
            : null,
          pricing_risk_score: pricingRisk,
          bait_price_signal: baitPriceWarning
            ? { hasAnyBaitWarning: true }
            : null,
          risk_score: ownProp(merchantObj, 'risk_score') as
            number | string | null | undefined,
          trust_score: ownProp(merchantObj, 'trust_score') as
            number | string | null | undefined,
          is_official: isOfficialMall,
          offerCount: 1,
          activeFakeDiscountCount:
            typeof ownProp(merchantObj, 'activeFakeDiscountCount') === 'number'
              ? (ownProp(merchantObj, 'activeFakeDiscountCount') as number)
              : null,
        })
      : null;

    const dosafeRisk = badge?.signals.dosafeRiskScore ?? null;
    const reviewRisk = badge?.signals.reviewRiskScore ?? null;
    const trustScore = badge?.signals.combinedTrustScore ?? null;
    const verifiedSafe = !baitPriceWarning && badge?.verifiedSafe === true;
    const hasElevatedRisk =
      baitPriceWarning ||
      (dosafeRisk !== null && dosafeRisk > 20) ||
      (reviewRisk !== null && reviewRisk > 25) ||
      (pricingRisk !== null && pricingRisk > 20);
    const isTrustedMerchant =
      !baitPriceWarning &&
      !hasElevatedRisk &&
      (isOfficialMall ||
        verifiedSafe ||
        (trustScore !== null && trustScore >= 80) ||
        (dosafeRisk !== null && dosafeRisk <= 15));

    const platform = item.platform;
    platforms.add(platform);

    const merchantName =
      sliceUtf16Safe(
        cleanText(merchantObj ? ownProp(merchantObj, 'name') : ''),
        120
      ) || (isOfficialMall ? 'Official Store' : platform);

    const rawId = ownProp(src, 'id');
    const id =
      typeof rawId === 'string' ||
      (typeof rawId === 'number' && Number.isFinite(rawId))
        ? sliceUtf16Safe(cleanText(String(rawId)), 128)
        : '';

    const effectiveRiskScore = resolveOfferEffectiveMerchantRisk(merchantObj);
    const hasSellerEvidence = hasDeepDiscountSellerEvidence(
      src as unknown as MerchantOffer
    );

    appendItem(evaluated, {
      id,
      platform,
      merchantName,
      priceVnd: normalizeZero(priceVnd),
      originalPriceVnd:
        originalPriceVnd && originalPriceVnd > priceVnd
          ? normalizeZero(originalPriceVnd)
          : null,
      isOfficialMall,
      isTrustedMerchant,
      verifiedSafe,
      baitPriceWarning,
      trustScore,
      effectiveRiskScore,
      pricingRiskScore: pricingRisk,
      hasSellerEvidence,
      url: isSafeHttpOfferUrl(ownProp(src, 'url')),
      observedAt: item.observed_at,
    });
  }

  evaluated.sort((a, b) => {
    if (a.priceVnd !== b.priceVnd) return a.priceVnd - b.priceVnd;
    if (a.isTrustedMerchant !== b.isTrustedMerchant) {
      return a.isTrustedMerchant ? -1 : 1;
    }
    if (a.isOfficialMall !== b.isOfficialMall) {
      return a.isOfficialMall ? -1 : 1;
    }
    const trustA = a.trustScore ?? -1;
    const trustB = b.trustScore ?? -1;
    if (trustA !== trustB) return trustB - trustA;
    return a.platform.localeCompare(b.platform);
  });

  return {
    evaluated,
    platformCount: platforms.size,
  };
}

function resolveCanonicalMatchHref(
  master: MasterProduct,
  categorySlug: CanonicalCategorySlug,
  itemLink: MasterItemLink | undefined,
  categorySlugById: ReadonlyMap<string, string>
): string {
  const masterRec = isPlainRecord(master) ? master : null;
  const safeMasterSlug = masterRec ? cleanText(ownProp(masterRec, 'slug')) : '';
  const safeMasterId = masterRec ? cleanText(ownProp(masterRec, 'id')) : '';

  const linkRec = isPlainRecord(itemLink) ? itemLink : null;
  const itemRec =
    linkRec && isPlainRecord(ownProp(linkRec, 'item'))
      ? (ownProp(linkRec, 'item') as Record<string, unknown>)
      : null;
  const variants = linkRec
    ? denseOwnElements<Record<string, unknown>>(
        ownProp(linkRec, 'variants'),
        64
      )
    : [];

  let matchedVariantKey: string | null = null;
  for (let i = 0; i < variants.length; i += 1) {
    const v = variants[i];
    if (!isPlainRecord(v)) continue;
    const vId = cleanText(ownProp(v, 'id'));
    const vSlug = cleanText(ownProp(v, 'slug'));
    if (
      (safeMasterId && vId === safeMasterId) ||
      (safeMasterSlug && vSlug === safeMasterSlug)
    ) {
      const vk = cleanText(ownProp(v, 'variant_key'));
      if (vk) matchedVariantKey = vk;
      break;
    }
  }

  const itemSlugFromLink = itemRec ? cleanText(ownProp(itemRec, 'slug')) : '';
  const itemCatIdFromLink = itemRec
    ? cleanText(ownProp(itemRec, 'category_id'))
    : '';
  const rawMasterItemSlug = masterRec
    ? cleanText(ownProp(masterRec, 'item_slug'))
    : '';
  const rawMasterVariantKey = masterRec
    ? cleanText(ownProp(masterRec, 'variant_key'))
    : '';
  const rawMasterVariants = masterRec
    ? ownProp(masterRec, 'item_variants')
    : undefined;

  if (itemSlugFromLink || rawMasterItemSlug) {
    const target = resolveCanonicalItemTarget({
      slug: safeMasterSlug,
      categorySlug,
      itemSlug: itemSlugFromLink || rawMasterItemSlug || null,
      itemCategorySlug: itemCatIdFromLink
        ? (categorySlugById.get(itemCatIdFromLink) ?? null)
        : null,
      variantKey: matchedVariantKey ?? (rawMasterVariantKey || null),
      variantCount: linkRec
        ? variants.length
        : safeIsArray(rawMasterVariants)
          ? rawMasterVariants.length
          : null,
    });
    if (target.href) {
      return stripLoneSurrogates(target.href);
    }
  }

  return stripLoneSurrogates(getMasterProductHref(master, categorySlugById));
}

function buildMatchedCriteriaTags(input: {
  readonly criteria: ShoppingIntentCriteria;
  readonly locale: SupportedRateLocale;
  readonly lowestPriceVnd: number;
  readonly currency: 'VND' | 'PCT';
  readonly categorySlug: CanonicalCategorySlug;
  readonly ramGb: number | null;
  readonly storageGb: number | null;
  readonly bestOffer: EvaluatedOffer | null;
  readonly dealVerdict: ShoppingIntentDealVerdict;
  readonly savingsVsMedianPct: number | null;
  readonly ratingStars5: number | null;
}): string[] {
  const {
    criteria,
    locale,
    lowestPriceVnd,
    currency,
    categorySlug,
    ramGb,
    storageGb,
    bestOffer,
    dealVerdict,
    savingsVsMedianPct,
    ratingStars5,
  } = input;
  const tags: string[] = [];

  if (criteria.maxPriceVnd !== null || criteria.minPriceVnd !== null) {
    const formatted = formatListingPrice(lowestPriceVnd, currency, locale, {
      categorySlug,
    });
    appendItem(tags, formatted);
  }

  if (ramGb !== null && (criteria.minRamGb !== null || ramGb >= 8)) {
    appendItem(tags, `RAM ${ramGb}GB`);
  }

  if (
    storageGb !== null &&
    (criteria.minStorageGb !== null || storageGb >= 128)
  ) {
    appendItem(tags, formatStorageChipValue(storageGb));
  }

  if (bestOffer?.isOfficialMall) {
    appendItem(
      tags,
      locale === 'vi' ? 'Gian hàng chính hãng' : 'Official Mall'
    );
  } else if (bestOffer?.isTrustedMerchant) {
    appendItem(tags, locale === 'en' ? 'Trusted merchant' : 'Gian hàng uy tín');
  }

  if (dealVerdict === 'all_time_low' || dealVerdict === 'genuine_deal') {
    const pctSuffix =
      savingsVsMedianPct !== null && savingsVsMedianPct > 0
        ? ` (-${Math.round(savingsVsMedianPct)}%)`
        : '';
    const base = locale === 'en' ? 'Genuine deal' : 'Giá giảm thật';
    appendItem(tags, `${base}${pctSuffix}`);
  }

  if (criteria.minStars5 !== null && ratingStars5 !== null) {
    appendItem(tags, formatStarsText(ratingStars5, locale));
  }

  return tags;
}

const ALLOWED_PROD_INTENT_ORIGINS: ReadonlySet<string> = new Set([
  'https://rate.vn',
  'https://www.rate.vn',
  'https://api.rate.vn',
]);
const ALLOWED_DEV_INTENT_ORIGINS: ReadonlySet<string> = new Set([
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);

/**
 * Enforces first-party / allowed web `Origin` headers for watchlist shopping intent
 * POST/OPTIONS endpoints instead of wildcard `Access-Control-Allow-Origin: *`, so
 * arbitrary third-party origins cannot trigger cross-origin catalog queries.
 */
export function resolveShoppingIntentOriginHeaders(
  request: Request | undefined,
  methods = 'POST, OPTIONS'
): {
  readonly headers: Record<string, string>;
  readonly origin: string | null;
  readonly originAllowed: boolean;
} {
  let rawOrigin: string | null = null;
  try {
    const hdrs = request?.headers;
    if (hdrs && typeof hdrs.get === 'function') {
      rawOrigin = hdrs.get('origin');
    }
  } catch {
    rawOrigin = null;
  }

  const origin =
    typeof rawOrigin === 'string'
      ? sliceUtf16Safe(cleanText(rawOrigin), 256)
      : '';
  const normalizedOrigin = origin.length > 0 ? origin : null;

  const originAllowed =
    normalizedOrigin === null ||
    ALLOWED_PROD_INTENT_ORIGINS.has(normalizedOrigin) ||
    (process.env.NODE_ENV !== 'production' &&
      ALLOWED_DEV_INTENT_ORIGINS.has(normalizedOrigin)) ||
    (request !== undefined && isSameOriginRequest(request));

  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    Vary: 'Origin',
    'Access-Control-Allow-Methods': methods,
    'Access-Control-Allow-Headers': 'Content-Type, Accept',
    'Access-Control-Expose-Headers':
      'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy, Retry-After, X-Rate-Data-Freshness',
  };

  if (normalizedOrigin !== null && originAllowed) {
    headers['Access-Control-Allow-Origin'] = normalizedOrigin;
  }

  return {
    headers,
    origin: normalizedOrigin,
    originAllowed,
  };
}

export interface IntentQuotaCacheStore {
  get(key: string): Promise<unknown>;
  set(
    key: string,
    value: unknown,
    options?: { readonly ttl?: number; readonly name?: string }
  ): Promise<void>;
  increment?(
    key: string,
    options?: { readonly ttl?: number; readonly name?: string }
  ): Promise<number>;
  incrementBy?(
    key: string,
    delta: number,
    options?: { readonly ttl?: number; readonly name?: string }
  ): Promise<number>;
}

export interface IntentMatchQuotaCheckResult extends RateLimitCheckResult {
  readonly quotaStoreUnavailable?: boolean;
  readonly scope?: 'client' | 'deployment';
}

const VERCEL_REQ_CONTEXT_SYMBOL = Symbol.for('@vercel/request-context');

const localIntentMatchClientLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
  maxBuckets: 5_000,
});

const localIntentMatchDeploymentLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: INTENT_MATCH_DEPLOYMENT_LIMIT_PER_MIN,
  maxBuckets: 4,
});

const localIntentMatchDegradedDeploymentLimiter =
  new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: INTENT_MATCH_DEGRADED_INSTANCE_LIMIT_PER_MIN,
    maxBuckets: 4,
  });

const sharedQuotaKeyLocks = new Map<string, Promise<unknown>>();

async function withPerKeyQuotaLock<T>(
  lockKey: string,
  task: () => Promise<T>
): Promise<T> {
  const previous = sharedQuotaKeyLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(
    () => gate,
    () => gate
  );
  sharedQuotaKeyLocks.set(lockKey, chained);
  try {
    await previous.catch(() => undefined);
    return await task();
  } finally {
    release();
    if (sharedQuotaKeyLocks.get(lockKey) === chained) {
      sharedQuotaKeyLocks.delete(lockKey);
    }
  }
}

function hasVercelRuntimeCacheBackend(): boolean {
  try {
    const ctxGetter = (globalThis as Record<symbol, unknown>)[
      VERCEL_REQ_CONTEXT_SYMBOL
    ] as { get?: () => { cache?: unknown } } | undefined;
    if (ctxGetter && typeof ctxGetter.get === 'function') {
      const ctx = ctxGetter.get();
      if (ctx && typeof ctx === 'object' && Boolean(ctx.cache)) {
        return true;
      }
    }
  } catch {
    // Fall through to build/runtime cache env check.
  }
  return Boolean(
    process.env.RUNTIME_CACHE_ENDPOINT && process.env.RUNTIME_CACHE_HEADERS
  );
}

function resolveVercelIntentQuotaStore(): IntentQuotaCacheStore | null {
  if (!hasVercelRuntimeCacheBackend()) return null;
  try {
    return getCache({
      namespace: 'rate-shopping-intent-quota-v1',
    }) as IntentQuotaCacheStore;
  } catch {
    return null;
  }
}

function extractStoredQuotaCount(existing: unknown): number | null {
  if (
    typeof existing === 'number' &&
    Number.isSafeInteger(existing) &&
    existing >= 0
  ) {
    return existing;
  }
  if (isPlainRecord(existing)) {
    const rawCount = ownProp(existing, 'count');
    if (
      typeof rawCount === 'number' &&
      Number.isSafeInteger(rawCount) &&
      rawCount >= 0
    ) {
      return rawCount;
    }
  }
  return null;
}

async function peekSharedQuotaCountSafe(
  store: IntentQuotaCacheStore,
  key: string
): Promise<number | null> {
  if (typeof store.get !== 'function') return null;
  try {
    return extractStoredQuotaCount(await store.get(key));
  } catch {
    return null;
  }
}

async function incrementSharedWindowCounter(
  store: IntentQuotaCacheStore,
  key: string,
  ttlSeconds: number,
  cost = 1,
  maxLimit = Number.MAX_SAFE_INTEGER
): Promise<number | null> {
  const safeCost =
    typeof cost === 'number' &&
    Number.isInteger(cost) &&
    cost >= 1 &&
    cost <= MAX_SHOPPING_INTENT_CHECK_BATCH
      ? cost
      : 1;
  const safeMaxLimit =
    typeof maxLimit === 'number' &&
    Number.isSafeInteger(maxLimit) &&
    maxLimit >= 1
      ? maxLimit
      : Number.MAX_SAFE_INTEGER;

  try {
    return await withPerKeyQuotaLock(key, async () => {
      if (typeof store.incrementBy === 'function') {
        const peeked = await peekSharedQuotaCountSafe(store, key);
        if (peeked !== null && peeked + safeCost > safeMaxLimit) {
          return peeked + safeCost;
        }
        const next = await store.incrementBy(key, safeCost, {
          ttl: ttlSeconds,
          name: 'shopping-intent-match-quota',
        });
        if (
          typeof next !== 'number' ||
          !Number.isSafeInteger(next) ||
          next < safeCost
        ) {
          return null;
        }
        return next;
      }

      if (typeof store.increment === 'function') {
        if (safeCost > 1) {
          const peeked = await peekSharedQuotaCountSafe(store, key);
          if (peeked !== null && peeked + safeCost > safeMaxLimit) {
            return peeked + safeCost;
          }
        }
        let latest: number | null = null;
        for (let step = 0; step < safeCost; step += 1) {
          const next = await store.increment(key, {
            ttl: ttlSeconds,
            name: 'shopping-intent-match-quota',
          });
          if (
            typeof next !== 'number' ||
            !Number.isSafeInteger(next) ||
            next < 1
          ) {
            return null;
          }
          const projectedFinal = next + (safeCost - 1 - step);
          if (projectedFinal > safeMaxLimit) {
            return projectedFinal;
          }
          latest = next;
        }
        return latest;
      }

      const existing = await store.get(key);
      const prevCount = extractStoredQuotaCount(existing) ?? 0;
      const nextCount = prevCount + safeCost;
      if (nextCount > safeMaxLimit) {
        return nextCount;
      }
      await store.set(
        key,
        { count: nextCount },
        { ttl: ttlSeconds, name: 'shopping-intent-match-quota' }
      );
      return nextCount;
    });
  } catch {
    return null;
  }
}

/**
 * Enforces a per-client quota (`20/min`) and a deployment budget (`240/min` when
 * a shared quota store is attached, or `60/min` degraded single-instance budget
 * when unconfigured locally) before `matchShoppingIntent` or `checkShoppingIntents` runs:
 * - Uses atomic `store.increment` when provided, or per-key isolate-serialized
 *   Vercel Runtime Cache (`@vercel/functions` `getCache`) `get`+`set` counters.
 * - Charges `options.cost` quota units (`1..5`, default `1`) so batch intent
 *   checks account for every evaluated intent against the shared quota.
 * - Fails closed (`allowed: false, quotaStoreUnavailable: true`) whenever a
 *   configured shared quota store fails so multi-worker bursts never bypass the
 *   shared quota by falling back to `240/min` per worker.
 */
export async function checkIntentMatchDeploymentQuota(
  clientKey: string,
  options?: {
    readonly nowMs?: number;
    readonly cost?: number;
    readonly sharedStore?: IntentQuotaCacheStore | null;
    readonly clientLimiter?: BoundedSlidingWindowRateLimiter;
    readonly deploymentLimiter?: BoundedSlidingWindowRateLimiter;
  }
): Promise<IntentMatchQuotaCheckResult> {
  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const safeCost =
    typeof options?.cost === 'number' &&
    Number.isInteger(options.cost) &&
    options.cost >= 1 &&
    options.cost <= MAX_SHOPPING_INTENT_CHECK_BATCH
      ? options.cost
      : 1;
  const windowMs = 60_000;
  const windowSlot = Math.floor(nowMs / windowMs);
  const resetAtMs = (windowSlot + 1) * windowMs;
  const retryAfterSec = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));

  const sharedStoreConfigured =
    options?.sharedStore !== undefined
      ? options.sharedStore !== null
      : hasVercelRuntimeCacheBackend() ||
        (Boolean(process.env.VERCEL) && process.env.NODE_ENV === 'production');

  const sharedStore =
    options?.sharedStore !== undefined
      ? options.sharedStore
      : resolveVercelIntentQuotaStore();

  const clientLimiter = options?.clientLimiter ?? localIntentMatchClientLimiter;
  const deploymentLimiter =
    options?.deploymentLimiter ??
    (sharedStoreConfigured
      ? localIntentMatchDeploymentLimiter
      : localIntentMatchDegradedDeploymentLimiter);

  const localClient = clientLimiter.check(clientKey, nowMs, safeCost);
  if (!localClient.allowed) {
    return {
      ...localClient,
      scope: 'client',
    };
  }

  const localDeployment = deploymentLimiter.check(
    '__deployment__',
    nowMs,
    safeCost
  );
  if (!localDeployment.allowed) {
    return {
      allowed: false,
      limit: INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      remaining: 0,
      resetSeconds: localDeployment.resetSeconds,
      scope: 'deployment',
    };
  }

  if (!sharedStoreConfigured) {
    return {
      ...localClient,
      remaining: Math.min(localClient.remaining, localDeployment.remaining),
    };
  }

  if (!sharedStore) {
    return {
      allowed: false,
      limit: INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      remaining: 0,
      resetSeconds: retryAfterSec,
      quotaStoreUnavailable: true,
    };
  }

  const clientHash = createHash('sha256')
    .update(clientKey || 'anonymous')
    .digest('hex')
    .slice(0, 24);
  const ttlSeconds = Math.max(5, retryAfterSec + 5);

  const sharedClientCount = await incrementSharedWindowCounter(
    sharedStore,
    `client:${windowSlot}:${clientHash}`,
    ttlSeconds,
    safeCost,
    INTENT_MATCH_CLIENT_LIMIT_PER_MIN
  );
  if (sharedClientCount === null) {
    return {
      allowed: false,
      limit: INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      remaining: 0,
      resetSeconds: retryAfterSec,
      quotaStoreUnavailable: true,
    };
  }
  if (sharedClientCount > INTENT_MATCH_CLIENT_LIMIT_PER_MIN) {
    return {
      allowed: false,
      limit: INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      remaining: 0,
      resetSeconds: retryAfterSec,
      scope: 'client',
    };
  }

  const sharedGlobalCount = await incrementSharedWindowCounter(
    sharedStore,
    `global:${windowSlot}`,
    ttlSeconds,
    safeCost,
    INTENT_MATCH_DEPLOYMENT_LIMIT_PER_MIN
  );
  if (sharedGlobalCount === null) {
    return {
      allowed: false,
      limit: INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      remaining: 0,
      resetSeconds: retryAfterSec,
      quotaStoreUnavailable: true,
    };
  }
  if (sharedGlobalCount > INTENT_MATCH_DEPLOYMENT_LIMIT_PER_MIN) {
    return {
      allowed: false,
      limit: INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
      remaining: 0,
      resetSeconds: retryAfterSec,
      scope: 'deployment',
    };
  }

  const sharedClientRemaining = Math.max(
    0,
    INTENT_MATCH_CLIENT_LIMIT_PER_MIN - sharedClientCount
  );
  const sharedGlobalRemaining = Math.max(
    0,
    INTENT_MATCH_DEPLOYMENT_LIMIT_PER_MIN - sharedGlobalCount
  );

  return {
    allowed: true,
    limit: INTENT_MATCH_CLIENT_LIMIT_PER_MIN,
    remaining: Math.min(
      localClient.remaining,
      sharedClientRemaining,
      sharedGlobalRemaining
    ),
    resetSeconds: localClient.resetSeconds,
  };
}

function matchesFoldedKeyword(
  haystackFolded: string,
  foldedKeyword: string
): boolean {
  if (!foldedKeyword) return true;
  if (foldedKeyword.length === 1) {
    return findWholePhraseSpans(haystackFolded, foldedKeyword).length > 0;
  }
  return haystackFolded.includes(foldedKeyword);
}

const SPEC_SEARCH_TOKEN_RE =
  /^\d+(?:[.,]\d+)?(?:gb|tb|g|hz|khz|mah|wh|w|mp|inch|mm|kg|hp)$/i;

function selectPrimaryCatalogSearchToken(
  keywords: readonly string[]
): string | null {
  if (keywords.length === 0) return null;
  let longestModelToken = '';
  let longestMultiChar = '';
  let longestSpecMultiChar = '';
  for (let i = 0; i < keywords.length; i += 1) {
    const kw = keywords[i]!.trim();
    if (kw.length < 2) continue;
    const isSpecToken = SPEC_SEARCH_TOKEN_RE.test(kw);
    if (isSpecToken) {
      if (kw.length > longestSpecMultiChar.length) {
        longestSpecMultiChar = kw;
      }
      continue;
    }
    if (
      kw.length >= 3 &&
      /[a-z]/i.test(kw) &&
      /\d/.test(kw) &&
      kw.length > longestModelToken.length
    ) {
      longestModelToken = kw;
    }
    if (kw.length > longestMultiChar.length) {
      longestMultiChar = kw;
    }
  }
  if (longestModelToken) {
    return sliceUtf16Safe(longestModelToken, 80);
  }
  if (longestMultiChar) {
    return sliceUtf16Safe(longestMultiChar, 80);
  }
  if (longestSpecMultiChar) {
    return sliceUtf16Safe(longestSpecMultiChar, 80);
  }
  const joined = sliceUtf16Safe(keywords.join(' ').trim(), 80);
  return joined || null;
}

/**
 * Executes zero-token live catalog matching for a validated `ShoppingIntentCriteria`
 * across Rate master products, live multi-store offers, DOSafe merchant trust,
 * and Deal Radar genuine-deal verdicts under a strict bounded read budget:
 * - `<= 2` cached master-product reads (`500`-row coarse `categorySlug` snapshot +
 *   at most `1` `100`-row keyword search only when the snapshot saturates).
 * - `1` cached category-slug map lookup + `1` cached item-link batch lookup.
 * - `<= 12` (`MAX_OFFER_BATCH_CANDIDATES`) cached per-master offer lookups via
 *   `getCachedMasterProductOffers`, failing closed with `RateDataUnavailableError`
 *   if offer verification fails instead of returning a false empty match list.
 */
export async function matchShoppingIntent(
  input: {
    readonly criteria: ShoppingIntentCriteria;
    readonly locale?: SupportedRateLocale;
    readonly limit?: number;
  },
  deps?: ShoppingIntentMatchDeps
): Promise<ShoppingIntentMatchPayload> {
  const { payload } = await matchShoppingIntentWithMode(input, deps);
  return payload;
}

async function matchShoppingIntentWithMode(
  input: {
    readonly criteria: ShoppingIntentCriteria;
    readonly locale?: SupportedRateLocale;
    readonly limit?: number;
  },
  deps?: ShoppingIntentMatchDeps,
  options?: { readonly allowRelaxed?: boolean }
): Promise<{
  readonly payload: ShoppingIntentMatchPayload;
  readonly matchMode: 'strict' | 'relaxed';
}> {
  const allowRelaxed = options?.allowRelaxed !== false;
  const locale = parseStrictSupportedLocale(input.locale, true);
  const criteria = validateShoppingIntentCriteria(input.criteria);
  const limit =
    typeof input.limit === 'number' &&
    Number.isInteger(input.limit) &&
    input.limit >= 1 &&
    input.limit <= MAX_SHOPPING_INTENT_MATCH_LIMIT
      ? input.limit
      : DEFAULT_SHOPPING_INTENT_MATCH_LIMIT;

  const readMasterProducts =
    typeof deps?.getMasterProducts === 'function'
      ? deps.getMasterProducts
      : getCachedMasterProducts;
  const customReadOffersBatch =
    typeof deps?.getMasterProductOffersBatch === 'function'
      ? deps.getMasterProductOffersBatch
      : null;
  let failedOfferReadsCount = 0;
  let firstOfferReadError: unknown = null;
  const readOffersBatch = async (
    masterIds: readonly string[]
  ): Promise<ReadonlyMap<string, MerchantOffer[]>> => {
    if (customReadOffersBatch) {
      return customReadOffersBatch(masterIds);
    }
    const entries = await Promise.all(
      masterIds.map(async (id) => {
        try {
          const offers = await getCachedMasterProductOffers(id);
          return [
            id,
            denseOwnElements<MerchantOffer>(
              offers,
              MAX_RAW_OFFERS_SCAN_PER_MASTER
            ),
          ] as const;
        } catch (err) {
          failedOfferReadsCount += 1;
          if (firstOfferReadError === null) {
            firstOfferReadError = err;
          }
          return [id, [] as MerchantOffer[]] as const;
        }
      })
    );
    return new Map<string, MerchantOffer[]>(entries);
  };
  const readItemLinks =
    typeof deps?.getItemLinksForMasters === 'function'
      ? deps.getItemLinksForMasters
      : getCachedItemLinksForMasters;
  const readCategorySlugById =
    typeof deps?.getCategorySlugById === 'function'
      ? deps.getCategorySlugById
      : getCachedCategorySlugById;

  // Coarse cache-friendly filter params keyed strictly by `categorySlug` so
  // varying prices, brands, or specs reuses the shared deployment-wide Data Cache.
  const coarseCategoryParams: MasterProductFilterParams = {
    categorySlug: criteria.categorySlug ?? 'all',
    minPrice: 1,
    sort: 'merchants_desc',
  };

  const brandFilterSet = new Set<string>(
    criteria.brands.map((b) => foldDiacritics(b))
  );
  const foldedKeywords = criteria.keywords.map((kw) => foldDiacritics(kw));

  interface PreFilteredCandidate {
    readonly master: MasterProduct;
    readonly record: Record<string, unknown>;
    readonly id: string;
    readonly slug: string;
    readonly categorySlug: CanonicalCategorySlug;
    readonly ramGb: number | null;
    readonly storageGb: number | null;
    readonly buyerStars5: number | null;
    readonly reviewCount: number | null;
    readonly expertStars5: number | null;
    readonly ratingStars5: number | null;
    readonly matchedKeywordCount: number;
    readonly priceLikelyInRange: boolean;
  }

  const rawCategoryMap = await readCategorySlugById().catch(
    () => new Map<string, string>()
  );
  const categorySlugById =
    rawCategoryMap instanceof Map ? rawCategoryMap : new Map<string, string>();

  const strictPreFiltered: PreFilteredCandidate[] = [];
  const relaxedPreFiltered: PreFilteredCandidate[] = [];
  const relaxedMinKeywordMatches = !allowRelaxed
    ? null
    : criteria.brands.length >= 2
      ? foldedKeywords.length >= 2
        ? Math.max(
            1,
            Math.min(
              2,
              Math.floor(foldedKeywords.length / criteria.brands.length)
            )
          )
        : null
      : foldedKeywords.length >= 3
        ? Math.max(2, Math.ceil(foldedKeywords.length * 0.5))
        : null;
  const seenMasterIds = new Set<string>();
  let totalCandidatesScanned = 0;

  const ingestCandidateBatch = (
    rawBatch: unknown,
    batchLimit: number
  ): number => {
    const batch = denseOwnElements<MasterProduct>(rawBatch, batchLimit);
    let newlySeenCount = 0;
    for (let i = 0; i < batch.length; i += 1) {
      const master = batch[i];
      if (!isPlainRecord(master)) continue;
      const rawId = cleanText(ownProp(master, 'id'));
      const rawSlug = cleanText(ownProp(master, 'slug'));
      if (!rawId || !rawSlug || isUnsafeKey(rawId) || isUnsafeKey(rawSlug)) {
        continue;
      }
      if (seenMasterIds.has(rawId)) {
        continue;
      }
      seenMasterIds.add(rawId);
      newlySeenCount += 1;
      totalCandidatesScanned += 1;

      const catSlug = getMasterProductCategorySlug(master, categorySlugById);
      if (
        !isCanonicalCategorySlug(catSlug) ||
        catSlug === 'bank-savings' ||
        isNonRetailCategoryOrEntity(catSlug, master.entity_type)
      ) {
        continue;
      }
      if (criteria.categorySlug !== null && catSlug !== criteria.categorySlug) {
        continue;
      }
      const candidateCurrency = resolveListingPriceCurrency({
        categorySlug: catSlug,
        metadata: master.metadata,
      });
      if (candidateCurrency === 'PCT') {
        continue;
      }

      if (brandFilterSet.size > 0) {
        const prodBrandFolded = foldDiacritics(
          cleanText(ownProp(master, 'brand'))
        );
        const prodNameFolded = foldDiacritics(
          cleanText(ownProp(master, 'name'))
        );
        let brandMatched = brandFilterSet.has(prodBrandFolded);
        if (!brandMatched) {
          for (const wantedBrand of brandFilterSet) {
            if (
              wantedBrand &&
              (prodBrandFolded.includes(wantedBrand) ||
                findWholePhraseSpans(prodNameFolded, wantedBrand).length > 0)
            ) {
              brandMatched = true;
              break;
            }
          }
        }
        if (!brandMatched) continue;
      }

      const ramGb = resolveCandidateRamGb(master);
      if (
        criteria.minRamGb !== null &&
        (ramGb === null || ramGb < criteria.minRamGb)
      ) {
        continue;
      }

      const storageGb = resolveCandidateStorageGb(master);
      if (
        criteria.minStorageGb !== null &&
        (storageGb === null || storageGb < criteria.minStorageGb)
      ) {
        continue;
      }

      const rawBuyer = resolveCompareEffectiveUserRating(master);
      const buyerStars5 =
        Number.isFinite(rawBuyer) && rawBuyer > 0
          ? normalizeZero(displayedScore5(Math.min(5, rawBuyer)))
          : null;
      const reviewCount =
        buyerStars5 !== null ? resolveProductReviewCount(master) : null;
      const rawExpert10 = resolveCompareExpertRating10(master);
      const expertStars5 =
        rawExpert10 !== null ? expertScore10ToStars5(rawExpert10) : null;
      const ratingStars5 = buyerStars5 ?? expertStars5;

      if (
        criteria.minStars5 !== null &&
        (ratingStars5 === null || ratingStars5 < criteria.minStars5)
      ) {
        continue;
      }

      let matchedKeywordCount = 0;
      if (foldedKeywords.length > 0) {
        const haystack = buildProductSearchHaystackFolded(master);
        for (let k = 0; k < foldedKeywords.length; k += 1) {
          if (matchesFoldedKeyword(haystack, foldedKeywords[k]!)) {
            matchedKeywordCount += 1;
          }
        }
        if (
          matchedKeywordCount < foldedKeywords.length &&
          (relaxedMinKeywordMatches === null ||
            matchedKeywordCount < relaxedMinKeywordMatches)
        ) {
          continue;
        }
      }

      const rawMinPrice = ownProp(master, 'min_price');
      const storedMinPrice =
        typeof rawMinPrice === 'number' && Number.isFinite(rawMinPrice)
          ? rawMinPrice
          : 0;
      const rawMaxPrice = ownProp(master, 'max_price');
      const storedMaxPrice =
        typeof rawMaxPrice === 'number' && Number.isFinite(rawMaxPrice)
          ? rawMaxPrice
          : storedMinPrice;
      const fitsUpperHint =
        criteria.maxPriceVnd === null ||
        storedMinPrice <= 0 ||
        storedMinPrice <= criteria.maxPriceVnd;
      const fitsLowerHint =
        criteria.minPriceVnd === null ||
        (criteria.trustedMerchantsOnly
          ? storedMaxPrice <= 0 || storedMaxPrice >= criteria.minPriceVnd
          : storedMinPrice <= 0 || storedMinPrice >= criteria.minPriceVnd);

      const candidate: PreFilteredCandidate = {
        master,
        record: master,
        id: rawId,
        slug: rawSlug,
        categorySlug: catSlug,
        ramGb,
        storageGb,
        buyerStars5,
        reviewCount,
        expertStars5,
        ratingStars5,
        matchedKeywordCount,
        priceLikelyInRange: fitsUpperHint && fitsLowerHint,
      };
      if (matchedKeywordCount === foldedKeywords.length) {
        appendItem(strictPreFiltered, candidate);
      } else {
        appendItem(relaxedPreFiltered, candidate);
      }
    }
    return newlySeenCount;
  };

  let catalogReadsUsed = 0;
  const runBoundedCatalogRead = async (
    params: MasterProductFilterParams
  ): Promise<MasterProduct[]> => {
    if (catalogReadsUsed >= MAX_CATALOG_READS_PER_REQUEST) {
      return [];
    }
    catalogReadsUsed += 1;
    return readMasterProducts(params);
  };

  const rawSnapshot = await runBoundedCatalogRead({
    ...coarseCategoryParams,
    limit: SNAPSHOT_CATALOG_FETCH_LIMIT,
  });
  const snapshotRowCount = safeIsArray(rawSnapshot) ? rawSnapshot.length : 0;
  ingestCandidateBatch(rawSnapshot, SNAPSHOT_CATALOG_FETCH_LIMIT);

  // Only issue 1 bounded keyword search query when the 500-item coarse snapshot
  // saturated (meaning items #501+ exist outside the cached popularity slice) and
  // strict pre-filtering has not yet filled the offer-evaluation window.
  if (
    criteria.keywords.length > 0 &&
    snapshotRowCount >= SNAPSHOT_CATALOG_FETCH_LIMIT &&
    strictPreFiltered.length < MAX_OFFER_BATCH_CANDIDATES &&
    catalogReadsUsed < MAX_CATALOG_READS_PER_REQUEST
  ) {
    const primarySearch = selectPrimaryCatalogSearchToken(criteria.keywords);
    if (primarySearch) {
      const keywordBatch = await runBoundedCatalogRead({
        ...coarseCategoryParams,
        search: primarySearch,
        limit: KEYWORD_SEARCH_BATCH_LIMIT,
      });
      ingestCandidateBatch(keywordBatch, KEYWORD_SEARCH_BATCH_LIMIT);
    }
  }

  const usingRelaxedFallback =
    strictPreFiltered.length === 0 && relaxedPreFiltered.length > 0;
  const preFiltered = usingRelaxedFallback
    ? relaxedPreFiltered
    : strictPreFiltered;
  const matchedKeywordCountByMasterId = new Map<string, number>();
  if (usingRelaxedFallback) {
    for (let i = 0; i < preFiltered.length; i += 1) {
      const c = preFiltered[i]!;
      matchedKeywordCountByMasterId.set(c.id, c.matchedKeywordCount);
    }
  }

  preFiltered.sort((a, b) => {
    if (a.priceLikelyInRange !== b.priceLikelyInRange) {
      return a.priceLikelyInRange ? -1 : 1;
    }
    if (
      usingRelaxedFallback &&
      a.matchedKeywordCount !== b.matchedKeywordCount
    ) {
      return b.matchedKeywordCount - a.matchedKeywordCount;
    }
    const mcA =
      typeof ownProp(a.record, 'merchant_count') === 'number'
        ? (ownProp(a.record, 'merchant_count') as number)
        : 0;
    const mcB =
      typeof ownProp(b.record, 'merchant_count') === 'number'
        ? (ownProp(b.record, 'merchant_count') as number)
        : 0;
    if (mcA !== mcB) return mcB - mcA;
    const rA = a.ratingStars5 ?? 0;
    const rB = b.ratingStars5 ?? 0;
    if (rA !== rB) return rB - rA;
    return a.slug.localeCompare(b.slug);
  });

  const offerBatchCap = Math.min(
    MAX_OFFER_BATCH_CANDIDATES,
    Math.max(8, limit + 4)
  );
  const batchCandidates = preFiltered.slice(0, offerBatchCap);
  const candidateIds = batchCandidates.map((c) => c.id);

  const [rawOffersMap, rawItemLinksMap] =
    candidateIds.length > 0
      ? await Promise.all([
          readOffersBatch(candidateIds),
          readItemLinks(candidateIds).catch(
            () => new Map<string, MasterItemLink>()
          ),
        ])
      : [new Map<string, MerchantOffer[]>(), new Map<string, MasterItemLink>()];

  const offersByMaster =
    rawOffersMap instanceof Map
      ? rawOffersMap
      : new Map<string, MerchantOffer[]>();
  const itemLinksByMaster =
    rawItemLinksMap instanceof Map
      ? rawItemLinksMap
      : new Map<string, MasterItemLink>();

  const matchedItems: ShoppingIntentMatchItem[] = [];
  const matchedVerifiedOfferIsos = new Map<string, string[]>();

  for (let i = 0; i < batchCandidates.length; i += 1) {
    const candidate = batchCandidates[i]!;
    const rawOffers = offersByMaster.get(candidate.id) ?? [];
    const { evaluated, platformCount } = evaluatePlausibleOffers(
      rawOffers,
      deps?.nowMs
    );

    const currency = resolveListingPriceCurrency({
      categorySlug: candidate.categorySlug,
      metadata: candidate.master.metadata,
    });

    const marketMinPriceVnd =
      evaluated.length >= 2 ? evaluated[0]!.priceVnd : 0;
    const marketMedianPriceVnd =
      evaluated.length >= 2
        ? computeEvaluatedOffersMedianVnd(evaluated, currency)
        : 0;

    const trustFilteredOffers = criteria.trustedMerchantsOnly
      ? evaluated.filter((o) => o.isTrustedMerchant)
      : evaluated;

    const eligibleOffers = criteria.genuineDealsOnly
      ? trustFilteredOffers.filter((o) => {
          const sig = evaluateSelectedOfferDealSignal(
            o,
            marketMinPriceVnd,
            marketMedianPriceVnd,
            evaluated.length
          );
          return (
            sig.dealVerdict === 'all_time_low' ||
            sig.dealVerdict === 'genuine_deal'
          );
        })
      : trustFilteredOffers;

    // Require at least one verified, current, plausible offer. Never fall back
    // to stored aggregate master.min_price after stale/unavailable/bait offers
    // have been rejected.
    const selectedOffer = eligibleOffers[0] ?? null;
    if (!selectedOffer) {
      continue;
    }

    const lowestVerifiedPriceVnd = selectedOffer.priceVnd;

    if (
      lowestVerifiedPriceVnd <= 0 ||
      lowestVerifiedPriceVnd > MAX_VALID_VND_PRICE
    ) {
      continue;
    }
    if (
      criteria.minPriceVnd !== null &&
      lowestVerifiedPriceVnd < criteria.minPriceVnd
    ) {
      continue;
    }
    if (
      criteria.maxPriceVnd !== null &&
      lowestVerifiedPriceVnd > criteria.maxPriceVnd
    ) {
      continue;
    }

    const highestOfferPrice = Math.max(...evaluated.map((o) => o.priceVnd));
    const maxPriceVnd = Math.max(lowestVerifiedPriceVnd, highestOfferPrice);

    // Bind deal verdict and savings strictly to the selected merchant offer
    // rather than copying a verdict computed for a different seller.
    const { dealVerdict, savingsVsMedianPct, savingsVsMedianVnd } =
      evaluateSelectedOfferDealSignal(
        selectedOffer,
        marketMinPriceVnd,
        marketMedianPriceVnd,
        evaluated.length
      );

    const displayName = formatProductDisplayTitle(candidate.master, locale, {
      categorySlug: candidate.categorySlug,
    });
    const rawName = cleanText(ownProp(candidate.record, 'name')) || displayName;
    const rawBrand = cleanText(ownProp(candidate.record, 'brand')) || 'Rate';
    const imageUrl = productImageUrl(candidate.master) ?? null;
    const productHref = resolveCanonicalMatchHref(
      candidate.master,
      candidate.categorySlug,
      itemLinksByMaster.get(candidate.id),
      categorySlugById
    );

    const bestOffer: ShoppingIntentBestOffer = {
      id: selectedOffer.id,
      platform: selectedOffer.platform,
      merchantName: selectedOffer.merchantName,
      priceVnd: selectedOffer.priceVnd,
      originalPriceVnd: selectedOffer.originalPriceVnd,
      isOfficialMall: selectedOffer.isOfficialMall,
      isTrustedMerchant: selectedOffer.isTrustedMerchant,
      verifiedSafe: selectedOffer.verifiedSafe,
      baitPriceWarning: selectedOffer.baitPriceWarning,
      trustScore: selectedOffer.trustScore,
      url: selectedOffer.url,
    };

    const observedAt = selectedOffer.observedAt;

    const rawMerchantCount = ownProp(candidate.record, 'merchant_count');
    const merchantCount = Math.max(
      evaluated.length,
      typeof rawMerchantCount === 'number' && Number.isFinite(rawMerchantCount)
        ? Math.max(0, Math.round(rawMerchantCount))
        : 0
    );

    // Deterministic 0..100 match ranking score:
    // - Genuine deal bonus (+30 all-time-low, +22 genuine deal, -15 fake-sale trap)
    // - Trusted / official seller bonus (+20 official/verifiedSafe, +14 trusted)
    // - 5-star quality bonus (up to +25 for 5.0 stars)
    // - Budget headroom & store coverage bonus (up to +15)
    let matchScore = 10;
    if (dealVerdict === 'all_time_low') matchScore += 30;
    else if (dealVerdict === 'genuine_deal') matchScore += 22;
    else if (dealVerdict === 'fake_sale_trap') matchScore -= 15;

    if (selectedOffer?.isOfficialMall || selectedOffer?.verifiedSafe) {
      matchScore += 20;
    } else if (selectedOffer?.isTrustedMerchant) {
      matchScore += 14;
    }

    if (candidate.ratingStars5 !== null) {
      matchScore += Math.round(candidate.ratingStars5 * 5);
    }

    if (criteria.maxPriceVnd !== null && criteria.maxPriceVnd > 0) {
      const ratio =
        (criteria.maxPriceVnd - lowestVerifiedPriceVnd) / criteria.maxPriceVnd;
      matchScore += Math.max(0, Math.min(10, Math.round(ratio * 20)));
    }
    matchScore += Math.min(5, platformCount);
    matchScore = Math.max(1, Math.min(100, matchScore));

    const matchedTags = buildMatchedCriteriaTags({
      criteria,
      locale,
      lowestPriceVnd: lowestVerifiedPriceVnd,
      currency,
      categorySlug: candidate.categorySlug,
      ramGb: candidate.ramGb,
      storageGb: candidate.storageGb,
      bestOffer: selectedOffer,
      dealVerdict,
      savingsVsMedianPct,
      ratingStars5: candidate.ratingStars5,
    });

    const expertScoreOrigin = readExpertScoreOrigin(candidate.master);

    appendItem(matchedItems, {
      masterProductId: candidate.id,
      slug: candidate.slug,
      name: rawName,
      displayName,
      brand: rawBrand,
      categorySlug: candidate.categorySlug,
      productHref,
      imageUrl,
      currency,
      lowestVerifiedPriceVnd,
      maxPriceVnd,
      ramGb: candidate.ramGb,
      storageGb: candidate.storageGb,
      ratingStars5: candidate.ratingStars5,
      buyerStars5: candidate.buyerStars5,
      reviewCount: candidate.reviewCount,
      expertStars5: candidate.expertStars5,
      ...(expertScoreOrigin ? { expertScoreOrigin } : {}),
      merchantCount,
      platformCount: Math.max(platformCount, selectedOffer ? 1 : 0),
      bestOffer,
      dealVerdict,
      savingsVsMedianPct,
      savingsVsMedianVnd,
      matchedTags,
      matchScore: normalizeZero(matchScore),
      observedAt,
    });
    matchedVerifiedOfferIsos.set(
      candidate.id,
      evaluated.map((o) => o.observedAt)
    );
  }

  if (
    candidateIds.length > 0 &&
    failedOfferReadsCount > 0 &&
    (failedOfferReadsCount === candidateIds.length || matchedItems.length === 0)
  ) {
    if (firstOfferReadError instanceof RateDataUnavailableError) {
      throw firstOfferReadError;
    }
    const cause =
      firstOfferReadError instanceof Error
        ? { message: firstOfferReadError.message }
        : null;
    throw new RateDataUnavailableError(
      'Live offer verification temporarily unavailable',
      cause
    );
  }

  matchedItems.sort((a, b) => {
    if (usingRelaxedFallback) {
      const mkA = matchedKeywordCountByMasterId.get(a.masterProductId) ?? 0;
      const mkB = matchedKeywordCountByMasterId.get(b.masterProductId) ?? 0;
      if (mkA !== mkB) return mkB - mkA;
    }
    if (a.matchScore !== b.matchScore) return b.matchScore - a.matchScore;
    const starsA = a.ratingStars5 ?? 0;
    const starsB = b.ratingStars5 ?? 0;
    if (starsA !== starsB) return starsB - starsA;
    if (a.lowestVerifiedPriceVnd !== b.lowestVerifiedPriceVnd) {
      return a.lowestVerifiedPriceVnd - b.lowestVerifiedPriceVnd;
    }
    return a.slug.localeCompare(b.slug);
  });

  const topMatches = matchedItems.slice(0, limit);
  const verifiedObservationIsos: string[] = [];
  for (let i = 0; i < topMatches.length; i += 1) {
    const m = topMatches[i]!;
    const verifiedIsos = matchedVerifiedOfferIsos.get(m.masterProductId);
    if (verifiedIsos && verifiedIsos.length > 0) {
      for (let j = 0; j < verifiedIsos.length; j += 1) {
        appendItem(verifiedObservationIsos, verifiedIsos[j]!);
      }
    } else if (m.observedAt) {
      appendItem(verifiedObservationIsos, m.observedAt);
    }
  }

  const freshness =
    verifiedObservationIsos.length > 0
      ? resolveNewestFreshnessIso(verifiedObservationIsos)
      : DATA_FRESHNESS_UNKNOWN;

  return {
    payload: {
      locale,
      criteria,
      summaryChips: buildShoppingIntentSummary(criteria, locale),
      totalCandidatesScanned,
      count: topMatches.length,
      matches: topMatches,
      freshness,
    },
    matchMode: usingRelaxedFallback ? 'relaxed' : 'strict',
  };
}

/**
 * Computes a deterministic `v1:<24-hex>` deal signature across the matched
 * product set, incorporating each product ID, verified in-stock price, and
 * Deal Radar verdict so new matches or price drops change the signature.
 */
export function buildShoppingIntentDealSignature(
  matches: readonly ShoppingIntentMatchItem[]
): string {
  const safeMatches = denseOwnElements<ShoppingIntentMatchItem>(
    matches,
    MAX_SHOPPING_INTENT_MATCH_LIMIT
  );
  const tuples: string[] = [];
  for (let i = 0; i < safeMatches.length; i += 1) {
    const item = safeMatches[i];
    if (!isPlainRecord(item)) continue;
    const rawId = cleanText(ownProp(item, 'masterProductId'));
    const rawPrice = ownProp(item, 'lowestVerifiedPriceVnd');
    const rawVerdict = cleanText(ownProp(item, 'dealVerdict')) || 'none';
    if (
      !rawId ||
      isUnsafeKey(rawId) ||
      typeof rawPrice !== 'number' ||
      !Number.isFinite(rawPrice) ||
      rawPrice <= 0
    ) {
      continue;
    }
    appendItem(tuples, `${rawId}:${Math.round(rawPrice)}:${rawVerdict}`);
  }
  tuples.sort();
  const digest = createHash('sha256')
    .update(tuples.join('|'))
    .digest('hex')
    .slice(0, 24);
  return `v1:${digest}`;
}

function createBatchMemoizedMatchDeps(
  deps?: ShoppingIntentMatchDeps
): ShoppingIntentMatchDeps {
  const baseMasterProducts =
    typeof deps?.getMasterProducts === 'function'
      ? deps.getMasterProducts
      : getCachedMasterProducts;
  const baseCategorySlugById =
    typeof deps?.getCategorySlugById === 'function'
      ? deps.getCategorySlugById
      : getCachedCategorySlugById;
  const baseItemLinks =
    typeof deps?.getItemLinksForMasters === 'function'
      ? deps.getItemLinksForMasters
      : getCachedItemLinksForMasters;
  const customOffersBatch =
    typeof deps?.getMasterProductOffersBatch === 'function'
      ? deps.getMasterProductOffersBatch
      : null;

  const masterProductsByFilterKey = new Map<string, Promise<MasterProduct[]>>();
  let categoryMapPromise: Promise<ReadonlyMap<string, string>> | null = null;
  const resolvedItemLinksByMasterId = new Map<string, MasterItemLink | null>();
  const resolvedOffersByMasterId = new Map<string, MerchantOffer[]>();

  return {
    nowMs: deps?.nowMs,
    getCategorySlugById: () => {
      if (!categoryMapPromise) {
        categoryMapPromise = baseCategorySlugById().catch((err) => {
          categoryMapPromise = null;
          throw err;
        });
      }
      return categoryMapPromise;
    },
    getMasterProducts: (params?: MasterProductFilterParams) => {
      const filterKey = JSON.stringify([
        params?.categorySlug ?? 'all',
        params?.minPrice ?? null,
        params?.sort ?? null,
        params?.limit ?? null,
        params?.search ?? null,
      ]);
      const cached = masterProductsByFilterKey.get(filterKey);
      if (cached) return cached;
      const promise = baseMasterProducts(params).catch((err) => {
        masterProductsByFilterKey.delete(filterKey);
        throw err;
      });
      masterProductsByFilterKey.set(filterKey, promise);
      return promise;
    },
    getItemLinksForMasters: async (masterIds: readonly string[]) => {
      const missingIds = masterIds.filter(
        (id) => !resolvedItemLinksByMasterId.has(id)
      );
      if (missingIds.length > 0) {
        const fetched = await baseItemLinks(missingIds);
        for (let i = 0; i < missingIds.length; i += 1) {
          const id = missingIds[i]!;
          resolvedItemLinksByMasterId.set(
            id,
            fetched instanceof Map ? (fetched.get(id) ?? null) : null
          );
        }
      }
      const out = new Map<string, MasterItemLink>();
      for (let i = 0; i < masterIds.length; i += 1) {
        const id = masterIds[i]!;
        const link = resolvedItemLinksByMasterId.get(id);
        if (link) {
          out.set(id, link);
        }
      }
      return out;
    },
    ...(customOffersBatch
      ? {
          getMasterProductOffersBatch: async (masterIds: readonly string[]) => {
            const missingIds = masterIds.filter(
              (id) => !resolvedOffersByMasterId.has(id)
            );
            if (missingIds.length > 0) {
              const fetched = await customOffersBatch(missingIds);
              for (let i = 0; i < missingIds.length; i += 1) {
                const id = missingIds[i]!;
                resolvedOffersByMasterId.set(
                  id,
                  fetched instanceof Map ? (fetched.get(id) ?? []) : []
                );
              }
            }
            const out = new Map<string, MerchantOffer[]>();
            for (let i = 0; i < masterIds.length; i += 1) {
              const id = masterIds[i]!;
              out.set(id, resolvedOffersByMasterId.get(id) ?? []);
            }
            return out;
          },
        }
      : {}),
  };
}

/**
 * Evaluates up to `MAX_SHOPPING_INTENT_CHECK_BATCH` (`5`) saved shopping intents
 * in one bounded batch request at zero LLM token cost, reusing `matchShoppingIntent`
 * with shared per-request memoized catalog reads and bounded concurrency (`2`).
 */
export async function checkShoppingIntents(
  input: {
    readonly intents: ReadonlyArray<{
      readonly id?: string;
      readonly criteria: ShoppingIntentCriteria;
    }>;
    readonly locale?: SupportedRateLocale;
    readonly limit?: number;
  },
  deps?: ShoppingIntentMatchDeps
): Promise<ShoppingIntentCheckPayload> {
  const validated = validateIntentCheckRequest(input);
  const memoizedDeps = createBatchMemoizedMatchDeps(deps);
  const results = new Array<ShoppingIntentCheckResultItem>(
    validated.intents.length
  );

  let cursor = 0;
  const workerCount = Math.min(
    INTENT_CHECK_BATCH_CONCURRENCY,
    validated.intents.length
  );

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= validated.intents.length) break;
        const item = validated.intents[index]!;
        const { payload: matched } = await matchShoppingIntentWithMode(
          {
            criteria: item.criteria,
            locale: validated.locale,
            limit: validated.limit,
          },
          memoizedDeps,
          { allowRelaxed: false }
        );
        setOwnProperty(results, index, {
          id: item.id,
          criteria: matched.criteria,
          summaryChips: matched.summaryChips,
          totalCandidatesScanned: matched.totalCandidatesScanned,
          count: matched.count,
          matches: matched.matches,
          dealSignature: buildShoppingIntentDealSignature(matched.matches),
          freshness: matched.freshness,
        });
      }
    })
  );

  const safeNowMs =
    typeof deps?.nowMs === 'number' && Number.isFinite(deps.nowMs)
      ? deps.nowMs
      : Date.now();
  const checkedAt = new Date(safeNowMs).toISOString();

  const batchFreshnessIsos: string[] = [];
  for (let i = 0; i < results.length; i += 1) {
    const f = results[i]?.freshness;
    if (typeof f === 'string' && f !== '' && f !== DATA_FRESHNESS_UNKNOWN) {
      appendItem(batchFreshnessIsos, f);
    }
  }

  const freshness =
    batchFreshnessIsos.length > 0
      ? resolveNewestFreshnessIso(batchFreshnessIsos)
      : DATA_FRESHNESS_UNKNOWN;

  return {
    locale: validated.locale,
    count: results.length,
    checkedAt,
    results,
    freshness,
  };
}
