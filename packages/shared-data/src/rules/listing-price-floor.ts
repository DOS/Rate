/**
 * Price floor for a main device listing. Below it, a listing that claims to be
 * a phone, tablet, watch or laptop is almost always an accessory or a spare
 * part. Earbuds sell for less, so they have their own floor.
 */

/** Below this, a main device listing is treated as an accessory or part. */
export const MINIMUM_DEVICE_PRICE_FLOOR_VND = 1_200_000;
/** Below this, an earbuds listing is treated as an accessory or part. */
export const MINIMUM_EARBUDS_PRICE_FLOOR_VND = 400_000;
/** Below this, a small home-appliance listing (e.g. air purifier) is treated as a filter/part. */
export const MINIMUM_APPLIANCE_PRICE_FLOOR_VND = 400_000;
/** Below this, a Wave E3 consumable retail listing (supplements, cosmetics, mother-baby) is flagged as invalid/sample. */
export const MINIMUM_RETAIL_CONSUMABLE_PRICE_FLOOR_VND = 20_000;
/**
 * Titles or URLs of earbuds listings. A model number or tier may follow the
 * name with no space ("Buds3", "Buds2Pro", "BudsPro3", "Buds3ProFE",
 * "FreeBudsPro4", "AirPodsPro2", "WF1000XM5") (DOS/Rate#1092), and a brand may
 * be glued to the name ("SamsungGalaxyBuds3", "PixelBudsPro2", "RedmiBuds5",
 * "AppleAirPodsPro2", "HuaweiFreeBudsPro4", "SonyWF1000XM5"). AirPods,
 * FreeBuds and WF1000XM need a word start or their own brand just before them
 * ("repairpods" is not AirPods). Over-ear headphones ("WH-1000XM5",
 * "WH CH720N", "WH-L600") are not earbuds and keep the device floor, even when
 * the text also says "tai nghe" (DOS/Rate#1116, DOS/Rate#1125). Any over-ear
 * model in the text wins, so a title naming both a WF- and a WH- model gets
 * the device floor.
 *
 * No ReDoS: the pattern is anchored, so the over-ear lookahead scans the text
 * once. Every repeat ends where the next part starts with a letter, a word
 * boundary or the end, so no two repeats compete for the same characters.
 */
export const EARBUDS_TITLE_REGEX =
  /^(?![\s\S]*(?:\b|_|sony)wh(?:[\s_-]?1000xm|[\s_-][a-z]{1,3}\d))[\s\S]*?(?:\b(?:buds\d*(?:(?:pro|fe|live|core|plus)\d*){0,2}|earpods|soundpeats|wf-|tws|tai[\s_-]*nghe|earbuds|in[\s_-]*ear)|(?:\b|apple)airpods(?:\d+|(?:pro|max)\d*)?|(?:\b|huawei)freebuds\d*(?:(?:pro|se)\d*)?i?|(?:galaxy|pixel|redmi|samsung|enco|tune)buds\d*(?:(?:pro|fe|live|core|plus)\d*){0,2}|(?:\b|sony)wf-?1000xm\d+)\b/i;

const INTERNAL_EARBUDS_TITLE_REGEX = new RegExp(
  EARBUDS_TITLE_REGEX.source,
  EARBUDS_TITLE_REGEX.flags
);

/** Keeps a word boundary between the joined title and URL. */
const TEXT_SEPARATOR = ' ';
const EMPTY = '';
const MAX_TEXT_ITEMS = 64;
const MAX_TEXT_ITEM_LENGTH = 2000;
const MAX_JOINED_TEXT_LENGTH = 4000;
const MAX_OPTION_STRING_LENGTH = 128;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

const SERVICE_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  'bank-savings',
  'internet-telecom',
  'credit-cards',
  'vps-hosting',
  'services',
]);
const PLACE_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'real-estate-projects',
  'bank-branches',
  'hospitals-clinics',
  'schools',
]);
const ORGANIZATION_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'hosting-providers',
  'telecom-providers',
]);
const SMALL_APPLIANCE_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  'air-purifiers',
]);
const RETAIL_CONSUMABLE_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  'supplements',
  'cosmetics',
  'mother-baby',
]);

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function safeGetOwn(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE_RE, EMPTY);
}

function normalizePriceFloor(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
}

function joinOwnTexts(texts: unknown): string {
  if (!safeIsArray(texts)) return EMPTY;
  let length: number;
  try {
    length = texts.length;
  } catch {
    return EMPTY;
  }
  if (
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length <= 0
  ) {
    return EMPTY;
  }
  let keys: string[];
  try {
    keys = Object.keys(texts);
  } catch {
    return EMPTY;
  }
  const parts: string[] = [];
  let inspectedIndices = 0;
  let joinedLength = 0;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    if (inspectedIndices >= MAX_TEXT_ITEMS) break;
    inspectedIndices += 1;
    try {
      if (!Object.hasOwn(texts, key)) continue;
      const value = texts[Number(key)];
      if (typeof value === 'string') {
        const remaining = MAX_JOINED_TEXT_LENGTH - joinedLength;
        if (remaining <= 0) break;
        const limit = Math.min(MAX_TEXT_ITEM_LENGTH, remaining);
        const cleaned = stripLoneSurrogates(value.slice(0, limit));
        appendItem(parts, cleaned);
        joinedLength += cleaned.length + TEXT_SEPARATOR.length;
      }
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return parts.join(TEXT_SEPARATOR);
}

export interface MinimumListingPriceOptions {
  categorySlug?: string | null;
  entityType?: 'product' | 'service' | 'place' | 'organization' | null;
  currency?: string | null;
}

/**
 * The floor for a listing: 0 for Wave E2/E5/E6 services, Wave E4/E5/Real Estate places,
 * Real Estate organizations, or PCT-denominated rates,
 * the small-appliance floor for air purifiers, the consumable retail floor (20,000 VND) for
 * Wave E3 categories, the earbuds floor when the category is `earbuds` or the texts (title, URL)
 * name earbuds (without a conflicting non-earbuds category), else the device floor.
 */
const ENTITY_TYPE_KEY = 'entityType';
const CURRENCY_KEY = 'currency';
const CATEGORY_SLUG_KEY = 'categorySlug';

export function minimumListingPriceVnd(
  texts: readonly string[],
  options?: MinimumListingPriceOptions | null
): number {
  const rawEntityType = safeGetOwn(options, ENTITY_TYPE_KEY);
  const entityType =
    typeof rawEntityType === 'string' &&
    rawEntityType.length <= MAX_OPTION_STRING_LENGTH
      ? rawEntityType
      : null;
  const rawCurrency = safeGetOwn(options, CURRENCY_KEY);
  const currency =
    typeof rawCurrency === 'string'
      ? stripLoneSurrogates(rawCurrency.slice(0, MAX_OPTION_STRING_LENGTH))
          .trim()
          .toUpperCase()
      : null;
  const rawCategorySlug = safeGetOwn(options, CATEGORY_SLUG_KEY);
  const categorySlug =
    typeof rawCategorySlug === 'string'
      ? stripLoneSurrogates(rawCategorySlug.slice(0, MAX_OPTION_STRING_LENGTH))
          .trim()
          .toLowerCase() || null
      : null;

  if (
    entityType === 'service' ||
    entityType === 'place' ||
    entityType === 'organization' ||
    currency === 'PCT' ||
    (categorySlug !== null &&
      (SERVICE_CATEGORY_SLUGS.has(categorySlug) ||
        PLACE_CATEGORY_SLUGS.has(categorySlug) ||
        ORGANIZATION_CATEGORY_SLUGS.has(categorySlug)))
  ) {
    return normalizePriceFloor(0);
  }

  if (categorySlug === 'earbuds') {
    return normalizePriceFloor(MINIMUM_EARBUDS_PRICE_FLOOR_VND);
  }

  if (
    categorySlug !== null &&
    SMALL_APPLIANCE_CATEGORY_SLUGS.has(categorySlug)
  ) {
    return normalizePriceFloor(MINIMUM_APPLIANCE_PRICE_FLOOR_VND);
  }

  if (
    categorySlug !== null &&
    RETAIL_CONSUMABLE_CATEGORY_SLUGS.has(categorySlug)
  ) {
    return normalizePriceFloor(MINIMUM_RETAIL_CONSUMABLE_PRICE_FLOOR_VND);
  }

  if (categorySlug !== null) {
    return normalizePriceFloor(MINIMUM_DEVICE_PRICE_FLOOR_VND);
  }

  return normalizePriceFloor(
    INTERNAL_EARBUDS_TITLE_REGEX.test(joinOwnTexts(texts))
      ? MINIMUM_EARBUDS_PRICE_FLOOR_VND
      : MINIMUM_DEVICE_PRICE_FLOOR_VND
  );
}
