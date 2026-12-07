/**
 * Rating criteria per category, with weights (DOS/Rate#1542, design #1531, D1).
 *
 * A Rate review rates each criterion of its category in stars, and its own
 * star is the weighted average of the criteria it rated, as in JReviews.
 * The lists are versioned: a review keeps the version it was written with, so
 * a later change of weights never rewrites stored reviews. Plain data and
 * functions only, like the rest of `rules`.
 */
import type { SpecGroupKey } from './spec-template.js';

/** Bump whenever a list, a key or a weight changes. */
export const RATING_CRITERIA_VERSION = 1;

/** Schema version for Wave E1 appliance and Wave E2 service criteria. */
export const RATING_CRITERIA_V2_VERSION = 2;

/** Schema version for Wave E3 retail and Wave E4 local place criteria. */
export const RATING_CRITERIA_V3_VERSION = 3;

const V2_RATING_CRITERIA_CATEGORIES = new Set<string>([
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
]);

const V3_RATING_CRITERIA_CATEGORIES_LIST = [
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
] as const;

const V3_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  V3_RATING_CRITERIA_CATEGORIES_LIST
);
const V3_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> = Object.freeze(
  new Set<string>(V3_RATING_CRITERIA_CATEGORIES_LIST)
);

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const V3_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  V3_RATING_CRITERIA_CATEGORIES_EXPORT;

/** Schema version for Wave E5 dental clinic and gym place criteria. */
export const RATING_CRITERIA_V4_VERSION = 4;

const V4_RATING_CRITERIA_CATEGORIES_LIST = [
  'dental-clinics',
  'gyms-fitness',
] as const;

const V4_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  V4_RATING_CRITERIA_CATEGORIES_LIST
);
const V4_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> = Object.freeze(
  new Set<string>(V4_RATING_CRITERIA_CATEGORIES_LIST)
);

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const V4_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  V4_RATING_CRITERIA_CATEGORIES_EXPORT;

/** Schema version for Wave E5 Phase 2 spa, English center, and credit card criteria. */
export const RATING_CRITERIA_V5_VERSION = 5;

const V5_RATING_CRITERIA_CATEGORIES_LIST = [
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
] as const;

const V5_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  V5_RATING_CRITERIA_CATEGORIES_LIST
);
const V5_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> = Object.freeze(
  new Set<string>(V5_RATING_CRITERIA_CATEGORIES_LIST)
);

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const V5_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  V5_RATING_CRITERIA_CATEGORIES_EXPORT;

/** Schema version for Wave E6 monitor, camera, and VPS hosting criteria. */
export const RATING_CRITERIA_V6_VERSION = 6;

const V6_RATING_CRITERIA_CATEGORIES_LIST = [
  'monitors',
  'cameras',
  'vps-hosting',
] as const;

const V6_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  V6_RATING_CRITERIA_CATEGORIES_LIST
);
const V6_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> = Object.freeze(
  new Set<string>(V6_RATING_CRITERIA_CATEGORIES_LIST)
);

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const V6_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  V6_RATING_CRITERIA_CATEGORIES_EXPORT;

/**
 * Schema version for the electronics criteria rebuilt from the criteria that
 * well-known review sites share (DOS/Rate#2065): smartphones, tablets,
 * laptops, earbuds, TVs, monitors and cameras. Smartwatches already matched
 * the sources and stay at version 1. Older reviews keep the version (and so the
 * list) they were written with, see `getRatingCriteria(slug, version)`.
 */
export const RATING_CRITERIA_V7_VERSION = 7;

const V7_RATING_CRITERIA_CATEGORIES_LIST = [
  'smartphones',
  'tablets',
  'laptops',
  'earbuds',
  'tvs',
  'monitors',
  'cameras',
] as const;

const V7_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  V7_RATING_CRITERIA_CATEGORIES_LIST
);
const V7_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> = Object.freeze(
  new Set<string>(V7_RATING_CRITERIA_CATEGORIES_LIST)
);

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const V7_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  V7_RATING_CRITERIA_CATEGORIES_EXPORT;

/**
 * Schema version for the appliance, finance, telecom, hosting, service,
 * place, and retail criteria rebuilt from common review-site criteria
 * (DOS/Rate#2070). Older reviews keep the version (and so the list) they
 * were written with, see `getRatingCriteria(slug, version)`.
 */
export const RATING_CRITERIA_V8_VERSION = 8;

const V8_RATING_CRITERIA_CATEGORIES_LIST = [
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'credit-cards',
  'internet-telecom',
  'vps-hosting',
  'services',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'supplements',
  'cosmetics',
  'mother-baby',
] as const;

const V8_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  V8_RATING_CRITERIA_CATEGORIES_LIST
);
const V8_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> = Object.freeze(
  new Set<string>(V8_RATING_CRITERIA_CATEGORIES_LIST)
);

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const V8_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  V8_RATING_CRITERIA_CATEGORIES_EXPORT;

/**
 * Schema version for Real Estate categories (DOS/Rate#2082).
 * Uses criteria_version = 8 alongside v8 non-electronics criteria without
 * clashing with `RATING_CRITERIA_V8_VERSION` or its category set.
 */
export const RATING_CRITERIA_REAL_ESTATE_VERSION = 8;

const REAL_ESTATE_RATING_CRITERIA_CATEGORIES_LIST = [
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
] as const;

const REAL_ESTATE_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  REAL_ESTATE_RATING_CRITERIA_CATEGORIES_LIST
);
const REAL_ESTATE_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> =
  Object.freeze(new Set<string>(REAL_ESTATE_RATING_CRITERIA_CATEGORIES_LIST));

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const REAL_ESTATE_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  REAL_ESTATE_RATING_CRITERIA_CATEGORIES_EXPORT;

/**
 * Schema version for Multi-Branch Chain Brands (`chains`, DOS/Rate#2104).
 * Uses criteria_version = 8 alongside v8 non-electronics criteria without
 * clashing with `RATING_CRITERIA_V8_VERSION` or its category set.
 */
export const RATING_CRITERIA_CHAIN_VERSION = 8;

const CHAIN_RATING_CRITERIA_CATEGORIES_LIST = ['chains'] as const;
const CHAIN_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  CHAIN_RATING_CRITERIA_CATEGORIES_LIST
);
const CHAIN_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> =
  Object.freeze(new Set<string>(CHAIN_RATING_CRITERIA_CATEGORIES_LIST));

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const CHAIN_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  CHAIN_RATING_CRITERIA_CATEGORIES_EXPORT;

/**
 * Schema version for Financial Organizations (`banks`, DOS/Rate#2157).
 * Uses criteria_version = 8 alongside v8 non-electronics criteria without
 * clashing with `RATING_CRITERIA_V8_VERSION` or its category set.
 */
export const RATING_CRITERIA_BANK_VERSION = 8;

const BANK_RATING_CRITERIA_CATEGORIES_LIST = ['banks'] as const;
const BANK_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  BANK_RATING_CRITERIA_CATEGORIES_LIST
);
const BANK_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> =
  Object.freeze(new Set<string>(BANK_RATING_CRITERIA_CATEGORIES_LIST));

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const BANK_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  BANK_RATING_CRITERIA_CATEGORIES_EXPORT;

/**
 * Schema version for Bank Branches & Transaction Offices (`bank-branches`, DOS/Rate#2276).
 * Uses criteria_version = 8 alongside v8 non-electronics criteria without
 * clashing with `RATING_CRITERIA_V8_VERSION` or its category set.
 */
export const RATING_CRITERIA_BANK_BRANCH_VERSION = 8;

const BANK_BRANCH_RATING_CRITERIA_CATEGORIES_LIST = ['bank-branches'] as const;
const BANK_BRANCH_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  BANK_BRANCH_RATING_CRITERIA_CATEGORIES_LIST
);
const BANK_BRANCH_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> =
  Object.freeze(new Set<string>(BANK_BRANCH_RATING_CRITERIA_CATEGORIES_LIST));

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const BANK_BRANCH_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  BANK_BRANCH_RATING_CRITERIA_CATEGORIES_EXPORT;

/**
 * Schema version for Hosting & Cloud Providers (`hosting-providers`, DOS/Rate#2382).
 * Uses criteria_version = 8 alongside v8 non-electronics criteria without
 * clashing with `RATING_CRITERIA_V8_VERSION` or its category set.
 */
export const RATING_CRITERIA_HOSTING_PROVIDER_VERSION = 8;

const HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES_LIST = [
  'hosting-providers',
] as const;
const HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES_LIST
);
const HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> =
  Object.freeze(
    new Set<string>(HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES_LIST)
  );

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES_EXPORT;

/**
 * Schema version for Telecom & ISP Providers (`telecom-providers`, DOS/Rate#2382).
 * Uses criteria_version = 8 alongside v8 non-electronics criteria without
 * clashing with `RATING_CRITERIA_V8_VERSION` or its category set.
 */
export const RATING_CRITERIA_TELECOM_PROVIDER_VERSION = 8;

const TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES_LIST = [
  'telecom-providers',
] as const;
const TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES_LIST
);
const TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> =
  Object.freeze(
    new Set<string>(TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES_LIST)
  );

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES_EXPORT;

/**
 * Schema version for Hospitals & Clinics (`hospitals-clinics`, DOS/Rate#3139).
 * Uses criteria_version = 8 alongside v8 non-electronics criteria without
 * clashing with `RATING_CRITERIA_V8_VERSION` or its category set.
 */
export const RATING_CRITERIA_HOSPITAL_CLINIC_VERSION = 8;

const HOSPITAL_CLINIC_RATING_CRITERIA_CATEGORIES_LIST = [
  'hospitals-clinics',
] as const;
const HOSPITAL_CLINIC_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  HOSPITAL_CLINIC_RATING_CRITERIA_CATEGORIES_LIST
);
const HOSPITAL_CLINIC_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> =
  Object.freeze(
    new Set<string>(HOSPITAL_CLINIC_RATING_CRITERIA_CATEGORIES_LIST)
  );

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const HOSPITAL_CLINIC_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  HOSPITAL_CLINIC_RATING_CRITERIA_CATEGORIES_EXPORT;

/**
 * Schema version for Schools (`schools`, DOS/Rate#3139).
 * Uses criteria_version = 8 alongside v8 non-electronics criteria without
 * clashing with `RATING_CRITERIA_V8_VERSION` or its category set.
 */
export const RATING_CRITERIA_SCHOOL_VERSION = 8;

const SCHOOL_RATING_CRITERIA_CATEGORIES_LIST = ['schools'] as const;
const SCHOOL_RATING_CRITERIA_CATEGORIES_SET = new Set<string>(
  SCHOOL_RATING_CRITERIA_CATEGORIES_LIST
);
const SCHOOL_RATING_CRITERIA_CATEGORIES_EXPORT: ReadonlySet<string> =
  Object.freeze(new Set<string>(SCHOOL_RATING_CRITERIA_CATEGORIES_LIST));

// Exported as an identifier so the rules-isolation check does not read the strings as module imports.
export const SCHOOL_RATING_CRITERIA_CATEGORIES: ReadonlySet<string> =
  SCHOOL_RATING_CRITERIA_CATEGORIES_EXPORT;

const CRITERION_KEYS = [
  'performance',
  'camera',
  'battery',
  'display',
  'design',
  'value',
  'sound',
  'software',
  'keyboard',
  'thermals',
  'health',
  'apps',
  'anc',
  'comfort',
  'calls',
  'connectivity',
  'cooling',
  'energy_efficiency',
  'noise',
  'durability',
  'features',
  'capacity',
  'wash_quality',
  'filtration',
  'filter_cost',
  'service_quality',
  'price',
  'attitude',
  'speed',
  'effectiveness',
  'ingredients',
  'tolerance',
  'packaging',
  'skin_feel',
  'safety',
  'quality',
  'ease_of_use',
  'food_quality',
  'service_attitude',
  'hygiene',
  'ambiance',
  'room_quality',
  'cleanliness',
  'location',
  'service',
  'color',
  'brightness',
  'response_time',
  'gaming',
  'video',
  'interest_rate',
  'rewards',
  'reliability',
  'build_quality',
  'legal_progress',
  'amenities',
  'management_ops',
  'legal_track_record',
  'delivery_timeliness',
  'handover_quality',
  'transparency',
  'after_sales',
  'structural_quality',
  'schedule_adherence',
  'safety_compliance',
  'finishing_me',
  'warranty',
  'security_hygiene',
  'response_attitude',
  'financial_transparency',
  'maintenance',
  'consistency',
  'convenience',
  'digital_experience',
  'fees_transparency',
  'product_ecosystem',
  'uptime_reliability',
  'support_quality',
  'pricing_value',
  'security_features',
  'network_speed',
  'coverage_infrastructure',
  'customer_service',
  'pricing_transparency',
  'equipment_ecosystem',
] as const;

export type RatingCriterionKey = (typeof CRITERION_KEYS)[number];

export const RATING_CRITERION_KEYS: readonly RatingCriterionKey[] =
  Object.freeze(CRITERION_KEYS);

const KNOWN_CRITERION_KEY_SET = new Set<string>(RATING_CRITERION_KEYS);
const LOCALE_CONTROL_CHARS_RE = /\p{Cc}+/gu;
// Unpaired UTF-16 surrogate halves (rejected by PostgreSQL JSONB/UTF-8).
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const MAX_CATEGORY_SLUG_LENGTH = 128;
const MAX_KEY_LENGTH = 128;
const MAX_LOCALE_INPUT_LENGTH = 128;
const MAX_LABEL_LENGTH = 512;
const MAX_CRITERIA_RATING_KEYS = 512;

function clipCodePoints(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) return value;
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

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

function safeGetOwn(record: unknown, key: unknown): unknown {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > MAX_KEY_LENGTH ||
    UNSAFE_KEYS.has(key) ||
    !isPlainRecord(record)
  ) {
    return undefined;
  }
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function ownCatalogValue<T>(
  record: Readonly<Record<string, T>>,
  key: unknown
): T | undefined {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > MAX_CATEGORY_SLUG_LENGTH ||
    UNSAFE_KEYS.has(key)
  ) {
    return undefined;
  }
  return Object.hasOwn(record, key) ? record[key] : undefined;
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

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  const keys = Object.keys(value as Record<string, unknown>);
  for (let i = 0; i < keys.length; i += 1) {
    const child = (value as Record<string, unknown>)[keys[i]!];
    if (
      child !== null &&
      typeof child === 'object' &&
      !Object.isFrozen(child)
    ) {
      deepFreeze(child);
    }
  }
  return value;
}

export function isRatingCriterionKey(key: unknown): key is RatingCriterionKey {
  const candidate = key;
  return (
    typeof candidate === 'string' &&
    candidate.length <= MAX_KEY_LENGTH &&
    !UNSAFE_KEYS.has(candidate) &&
    KNOWN_CRITERION_KEY_SET.has(candidate)
  );
}

export interface RatingCriterion {
  key: RatingCriterionKey;
  label: { vi: string; en: string; cs: string };
  /** Share of the review star, in percent; a category's weights sum to 100. */
  weight: number;
  /** The spec group shown beside the score, when one fits. */
  specGroup: SpecGroupKey | null;
  /** A criterion every review must rate ("Đáng tiền", D5). */
  required: boolean;
}

const LABEL_KEY = 'label';

/**
 * Localized label of a criterion for `vi`, `en`, or `cs` (including regional
 * tags such as `cs-CZ`), defaulting blank/missing inputs to `vi` and falling
 * back to English for unknown non-vi locales.
 */
export function getRatingCriterionLabel(
  criterion: Pick<RatingCriterion, 'label'>,
  locale: string | null | undefined
): string {
  const label = safeGetOwn(criterion, LABEL_KEY);
  if (!isPlainRecord(label)) return '';
  const raw = locale;
  const cleaned =
    typeof raw === 'string'
      ? clipCodePoints(raw, MAX_LOCALE_INPUT_LENGTH)
          .replace(LONE_SURROGATE_RE, '')
          .replace(LOCALE_CONTROL_CHARS_RE, '')
          .trim()
      : '';
  const primary = cleaned
    ? clipCodePoints(cleaned, 32).toLowerCase().split(/[-_]/)[0]
    : 'vi';
  const lang = primary === 'vi' ? 'vi' : primary === 'cs' ? 'cs' : 'en';
  const text = safeGetOwn(label, lang);
  return typeof text === 'string'
    ? clipCodePoints(
        clipCodePoints(text, MAX_LABEL_LENGTH * 2).replace(
          LONE_SURROGATE_RE,
          ''
        ),
        MAX_LABEL_LENGTH
      )
    : '';
}

/** The most criteria a review may leave unrated ("Chưa dùng tới", D5). */
export const MAX_SKIPPED_CRITERIA = 2;

const c = (
  key: RatingCriterionKey,
  vi: string,
  en: string,
  cs: string,
  weight: number,
  specGroup: SpecGroupKey | null,
  required = false
): RatingCriterion => ({
  key,
  label: { vi, en, cs },
  weight,
  specGroup,
  required,
});

/** The required value criterion at a category's own weight. */
const valueCriterion = (weight: number): RatingCriterion =>
  c(
    'value',
    'Đáng tiền',
    'Value for money',
    'Poměr cena / výkon',
    weight,
    null,
    true
  );

const VALUE = valueCriterion(15);

const RATING_CRITERIA: Readonly<Record<string, readonly RatingCriterion[]>> =
  deepFreeze({
    smartphones: [
      c('camera', 'Camera', 'Camera', 'Fotoaparát', 22, 'camera'),
      c(
        'battery',
        'Pin và sạc',
        'Battery and charging',
        'Baterie a nabíjení',
        16,
        'battery'
      ),
      c('display', 'Màn hình', 'Display', 'Displej', 14, 'display'),
      c('performance', 'Hiệu năng', 'Performance', 'Výkon', 14, 'hardware'),
      c(
        'design',
        'Thiết kế và độ bền',
        'Design and build',
        'Design a zpracování',
        8,
        'design'
      ),
      c(
        'software',
        'Phần mềm và cập nhật',
        'Software and updates',
        'Software a aktualizace',
        6,
        null
      ),
      valueCriterion(20),
    ],
    tablets: [
      c('display', 'Màn hình', 'Display', 'Displej', 20, 'display'),
      c('performance', 'Hiệu năng', 'Performance', 'Výkon', 18, 'hardware'),
      c('battery', 'Pin', 'Battery', 'Baterie', 18, 'battery'),
      c(
        'design',
        'Thiết kế và dễ dùng',
        'Design and ease of use',
        'Design a snadné ovládání',
        14,
        'design'
      ),
      c(
        'software',
        'Phần mềm và phụ kiện',
        'Software and accessories',
        'Software a příslušenství',
        10,
        null
      ),
      c(
        'camera',
        'Camera và loa',
        'Cameras and speakers',
        'Kamery a reproduktory',
        5,
        'camera'
      ),
      valueCriterion(15),
    ],
    laptops: [
      c('performance', 'Hiệu năng', 'Performance', 'Výkon', 22, 'hardware'),
      c('battery', 'Pin', 'Battery', 'Baterie', 18, 'battery'),
      c('display', 'Màn hình', 'Display', 'Displej', 17, 'display'),
      c(
        'design',
        'Thiết kế và độ bền',
        'Design and build',
        'Design a zpracování',
        10,
        'design'
      ),
      c(
        'keyboard',
        'Bàn phím và touchpad',
        'Keyboard and touchpad',
        'Klávesnice a touchpad',
        8,
        null
      ),
      c(
        'connectivity',
        'Cổng kết nối',
        'Ports and connectivity',
        'Porty a konektivita',
        5,
        'connectivity'
      ),
      valueCriterion(20),
    ],
    smartwatches: [
      c(
        'health',
        'Theo dõi sức khoẻ',
        'Health tracking',
        'Sledování zdraví',
        25,
        null
      ),
      c('battery', 'Pin', 'Battery', 'Baterie', 20, 'battery'),
      c(
        'design',
        'Thiết kế và đeo',
        'Design and fit',
        'Design a nošení',
        15,
        'design'
      ),
      c(
        'apps',
        'Ứng dụng và kết nối',
        'Apps and connectivity',
        'Aplikace a konektivita',
        15,
        'connectivity'
      ),
      c('display', 'Màn hình', 'Display', 'Displej', 10, 'display'),
      VALUE,
    ],
    earbuds: [
      c('sound', 'Chất âm', 'Sound quality', 'Kvalita zvuku', 30, 'multimedia'),
      c(
        'anc',
        'Chống ồn',
        'Noise cancelling',
        'Potlačení hluku',
        15,
        'multimedia'
      ),
      c(
        'comfort',
        'Đeo thoải mái',
        'Comfort',
        'Pohodlí při nošení',
        15,
        'design'
      ),
      c('battery', 'Pin', 'Battery', 'Baterie', 10, 'battery'),
      c(
        'calls',
        'Mic và gọi',
        'Microphone and calls',
        'Mikrofon a hovory',
        10,
        'multimedia'
      ),
      c(
        'connectivity',
        'Kết nối và tính năng',
        'Connectivity and features',
        'Konektivita a funkce',
        5,
        'connectivity'
      ),
      valueCriterion(15),
    ],
    // Services (entity_type = 'service'): price is what every review must rate.
    services: [
      c(
        'service_quality',
        'Chất lượng dịch vụ',
        'Service quality',
        'Kvalita služeb',
        35,
        null
      ),
      c(
        'price',
        'Giá cả & minh bạch',
        'Pricing & transparency',
        'Cena a transparentnost',
        20,
        null,
        true
      ),
      c(
        'attitude',
        'Thái độ phục vụ',
        'Staff attitude',
        'Přístup personálu',
        20,
        null
      ),
      c(
        'speed',
        'Đúng hẹn & tốc độ',
        'Timeliness & speed',
        'Dochvilnost a rychlost',
        15,
        null
      ),
      c(
        'reliability',
        'Độ tin cậy & hậu mãi',
        'Reliability & follow-through',
        'Spolehlivost a záruka',
        10,
        null
      ),
    ],
    tvs: [
      c(
        'display',
        'Chất lượng hình ảnh',
        'Picture quality',
        'Kvalita obrazu',
        35,
        'display'
      ),
      c(
        'sound',
        'Âm thanh',
        'Sound quality',
        'Kvalita zvuku',
        10,
        'multimedia'
      ),
      c('gaming', 'Chơi game', 'Gaming', 'Hraní her', 10, null),
      c(
        'software',
        'Smart TV và điều khiển',
        'Smart TV and remote',
        'Smart TV a ovladač',
        10,
        null
      ),
      c('design', 'Thiết kế', 'Design', 'Design', 10, 'design'),
      c(
        'connectivity',
        'Cổng kết nối',
        'Ports and connectivity',
        'Porty a konektivita',
        5,
        'connectivity'
      ),
      valueCriterion(20),
    ],
    'air-conditioners': [
      c(
        'cooling',
        'Làm lạnh & khử ẩm',
        'Cooling performance',
        'Chladicí výkon',
        30,
        null
      ),
      c(
        'energy_efficiency',
        'Tiết kiệm điện',
        'Energy efficiency',
        'Energetická účinnost',
        20,
        null
      ),
      c('noise', 'Độ ồn', 'Noise level', 'Hlučnost', 15, null),
      c(
        'ease_of_use',
        'Dễ dùng & lắp đặt',
        'Ease of use & setup',
        'Snadné použití a instalace',
        10,
        null
      ),
      c(
        'features',
        'Tính năng & đảo gió',
        'Features & airflow',
        'Funkce a proudění vzduchu',
        10,
        null
      ),
      VALUE,
    ],
    refrigerators: [
      c(
        'cooling',
        'Làm lạnh & giữ nhiệt ổn định',
        'Cooling & temp stability',
        'Chlazení a stabilita teploty',
        30,
        null
      ),
      c(
        'energy_efficiency',
        'Tiết kiệm điện',
        'Energy efficiency',
        'Energetická účinnost',
        20,
        null
      ),
      c(
        'capacity',
        'Dung tích & bố trí ngăn',
        'Capacity & layout',
        'Objem a uspořádání',
        15,
        null
      ),
      c(
        'ease_of_use',
        'Tiện dụng & vệ sinh',
        'Usability & cleaning',
        'Snadné použití a čištění',
        10,
        null
      ),
      c('noise', 'Độ ồn', 'Noise level', 'Hlučnost', 10, null),
      VALUE,
    ],
    'washing-machines': [
      c(
        'wash_quality',
        'Hiệu quả giặt & vắt',
        'Wash & spin quality',
        'Kvalita praní a odstřeďování',
        35,
        null
      ),
      c(
        'energy_efficiency',
        'Tiết kiệm điện nước',
        'Energy & water efficiency',
        'Úspora energie a vody',
        15,
        null
      ),
      c(
        'ease_of_use',
        'Dễ dùng & chế độ giặt',
        'Ease of use & cycles',
        'Snadné použití a programy',
        15,
        null
      ),
      c(
        'noise',
        'Độ ồn & chống rung',
        'Noise & vibration',
        'Hlučnost a vibrace',
        10,
        null
      ),
      c(
        'durability',
        'Độ bền & bảo vệ vải',
        'Durability & fabric care',
        'Odolnost a šetrnost k prádlu',
        10,
        null
      ),
      VALUE,
    ],
    'air-purifiers': [
      c(
        'filtration',
        'Hiệu quả lọc khí',
        'Filtration performance',
        'Účinnost filtrace',
        35,
        null
      ),
      c('noise', 'Độ ồn', 'Noise level', 'Hlučnost', 20, null),
      c(
        'filter_cost',
        'Chi phí lõi lọc & điện',
        'Filter & running cost',
        'Náklady na filtry a provoz',
        15,
        null
      ),
      c(
        'features',
        'Cảm biến & tính năng',
        'Sensors & features',
        'Senzory a funkce',
        10,
        null
      ),
      c(
        'design',
        'Kích thước & thiết kế',
        'Footprint & design',
        'Rozměry a design',
        5,
        'design'
      ),
      VALUE,
    ],
    'bank-savings': [
      c(
        'interest_rate',
        'Lãi suất & ưu đãi',
        'Interest rate (APY)',
        'Úroková sazba',
        35,
        null
      ),
      c(
        'price',
        'Phí & điều kiện gửi rút',
        'Fees & withdrawal terms',
        'Poplatky a podmínky',
        20,
        null,
        true
      ),
      c(
        'ease_of_use',
        'Ứng dụng & gửi online',
        'App & online access',
        'Aplikace a online správa',
        20,
        null
      ),
      c(
        'service_quality',
        'Chăm sóc khách hàng',
        'Customer service',
        'Zákaznická podpora',
        15,
        null
      ),
      c(
        'safety',
        'An toàn & uy tín ngân hàng',
        'Safety & deposit protection',
        'Bezpečnost a pojištění vkladů',
        10,
        null
      ),
    ],
    'internet-telecom': [
      c(
        'speed',
        'Tốc độ & băng thông',
        'Speed & bandwidth',
        'Rychlost a propustnost',
        30,
        null
      ),
      c(
        'reliability',
        'Ổn định & ít mất mạng',
        'Reliability & uptime',
        'Stabilita a dostupnost',
        25,
        null
      ),
      c(
        'price',
        'Giá cước & minh bạch hóa đơn',
        'Pricing & billing',
        'Cena a vyúčtování',
        20,
        null,
        true
      ),
      c(
        'service_quality',
        'Hỗ trợ kỹ thuật & CSKH',
        'Customer & tech support',
        'Zákaznická a technická podpora',
        15,
        null
      ),
      c(
        'ease_of_use',
        'Lắp đặt & thiết bị Wi-Fi',
        'Setup & equipment',
        'Instalace a vybavení',
        10,
        null
      ),
    ],
    supplements: [
      c(
        'effectiveness',
        'Hiệu quả & hàm lượng',
        'Effectiveness & potency',
        'Účinnost a potence',
        30,
        null
      ),
      c(
        'ingredients',
        'Thành phần & chuẩn nhãn',
        'Ingredients & label accuracy',
        'Složení a přesnost etikety',
        25,
        null
      ),
      c(
        'safety',
        'Độ tinh khiết & an toàn',
        'Purity & safety',
        'Čistota a bezpečnost',
        15,
        null
      ),
      c(
        'tolerance',
        'Độ dung nạp & dễ uống',
        'Tolerance & digestibility',
        'Snášenlivost a vstřebatelnost',
        15,
        null
      ),
      VALUE,
    ],
    cosmetics: [
      c(
        'effectiveness',
        'Hiệu quả sử dụng',
        'Effectiveness',
        'Účinnost',
        30,
        null
      ),
      c(
        'skin_feel',
        'Cảm giác & kết cấu trên da',
        'Skin feel & texture',
        'Pocit a textura na pleti',
        20,
        null
      ),
      c(
        'ingredients',
        'Thành phần & công thức',
        'Ingredients & formula',
        'Složení a receptura',
        15,
        null
      ),
      c(
        'tolerance',
        'Độ dịu nhẹ & không kích ứng',
        'Tolerance & gentleness',
        'Snášenlivost a nedráždivost',
        15,
        null
      ),
      c(
        'packaging',
        'Bao bì & bảo quản hoạt chất',
        'Packaging & stability',
        'Balení a stabilita',
        5,
        null
      ),
      VALUE,
    ],
    'mother-baby': [
      c('safety', 'Độ an toàn', 'Safety', 'Bezpečnost', 35, null),
      c(
        'quality',
        'Chất lượng & độ bền',
        'Quality & durability',
        'Kvalita a odolnost',
        25,
        null
      ),
      c(
        'ease_of_use',
        'Dễ sử dụng & vệ sinh',
        'Ease of use & cleaning',
        'Snadné použití a čištění',
        15,
        null
      ),
      c(
        'comfort',
        'Êm ái & thoải mái cho bé',
        'Child comfort',
        'Pohodlí pro dítě',
        10,
        null
      ),
      VALUE,
    ],
    restaurants: [
      c(
        'food_quality',
        'Chất lượng món ăn',
        'Food quality',
        'Kvalita jídla',
        35,
        null
      ),
      c('service_attitude', 'Thái độ phục vụ', 'Service', 'Obsluha', 20, null),
      c('ambiance', 'Không gian & bầu khí', 'Ambiance', 'Prostředí', 15, null),
      c('hygiene', 'Vệ sinh', 'Hygiene', 'Hygiena', 10, null),
      c(
        'price',
        'Giá cả & đáng tiền',
        'Value & price',
        'Cena a hodnota',
        20,
        null,
        true
      ),
    ],
    cafes: [
      c(
        'food_quality',
        'Chất lượng đồ uống & bánh',
        'Drinks and food',
        'Kvalita nápojů a jídla',
        30,
        null
      ),
      c(
        'ambiance',
        'Không gian, Wi-Fi & chỗ ngồi',
        'Ambiance & seating',
        'Prostředí, Wi-Fi a sezení',
        20,
        null
      ),
      c('service_attitude', 'Thái độ phục vụ', 'Service', 'Obsluha', 15, null),
      c('hygiene', 'Vệ sinh', 'Hygiene', 'Hygiena', 10, null),
      c(
        'location',
        'Vị trí & gửi xe',
        'Location & parking',
        'Lokalita a parkování',
        10,
        null
      ),
      c(
        'price',
        'Giá cả & đáng tiền',
        'Value & price',
        'Cena a hodnota',
        15,
        null,
        true
      ),
    ],
    hotels: [
      c('cleanliness', 'Vệ sinh & sạch sẽ', 'Cleanliness', 'Čistota', 25, null),
      c(
        'room_quality',
        'Chất lượng phòng & nệm',
        'Room quality & comfort',
        'Kvalita pokoje a pohodlí',
        20,
        null
      ),
      c('location', 'Vị trí', 'Location', 'Lokalita', 15, null),
      c(
        'service',
        'Nhân viên & dịch vụ',
        'Staff & service',
        'Personál a služby',
        15,
        null
      ),
      c(
        'features',
        'Tiện ích & Wi-Fi',
        'Facilities & Wi-Fi',
        'Vybavení a Wi-Fi',
        10,
        null
      ),
      VALUE,
    ],
    homestays: [
      c('cleanliness', 'Vệ sinh & sạch sẽ', 'Cleanliness', 'Čistota', 25, null),
      c(
        'room_quality',
        'Chất lượng phòng & đúng ảnh',
        'Room comfort & accuracy',
        'Kvalita pokoje a shoda s popisem',
        25,
        null
      ),
      c(
        'service',
        'Chủ nhà, check-in & hỗ trợ',
        'Host communication & check-in',
        'Komunikace s hostitelem a check-in',
        15,
        null
      ),
      c('location', 'Vị trí', 'Location', 'Lokalita', 15, null),
      valueCriterion(20),
    ],
    'dental-clinics': [
      c(
        'service_quality',
        'Chất lượng điều trị',
        'Treatment quality',
        'Kvalita ošetření',
        30,
        null
      ),
      c(
        'hygiene',
        'Vô trùng & vệ sinh',
        'Sterilization & hygiene',
        'Sterilita a hygiena',
        25,
        null
      ),
      c(
        'service_attitude',
        'Thái độ bác sĩ & giải thích',
        'Doctor manner & communication',
        'Přístup lékaře a personálu',
        15,
        null
      ),
      c(
        'speed',
        'Đặt lịch & thời gian chờ',
        'Booking & wait time',
        'Objednání a čekací doba',
        10,
        null
      ),
      c(
        'location',
        'Vị trí & gửi xe',
        'Location & parking',
        'Lokalita a parkování',
        5,
        null
      ),
      c(
        'price',
        'Chi phí minh bạch',
        'Pricing & value',
        'Cena a transparentnost',
        15,
        null,
        true
      ),
    ],
    'gyms-fitness': [
      c(
        'quality',
        'Thiết bị & lớp tập',
        'Equipment and classes',
        'Vybavení a lekce',
        30,
        null
      ),
      c(
        'hygiene',
        'Vệ sinh & phòng thay đồ',
        'Cleanliness & locker rooms',
        'Čistota a šatny',
        20,
        null
      ),
      c(
        'service_attitude',
        'HLV & nhân viên',
        'Trainers and staff',
        'Trenéři a personál',
        15,
        null
      ),
      c(
        'ambiance',
        'Không gian & độ đông',
        'Space & crowding',
        'Prostředí a vytíženost',
        10,
        null
      ),
      c(
        'location',
        'Vị trí & gửi xe',
        'Location & parking',
        'Lokalita a parkování',
        10,
        null
      ),
      c(
        'value',
        'Đáng tiền & minh bạch gói',
        'Value & membership terms',
        'Cena a podmínky členství',
        15,
        null,
        true
      ),
    ],
    'spas-aesthetics': [
      c(
        'service_quality',
        'Hiệu quả & tay nghề',
        'Treatment quality & skill',
        'Účinnost a odbornost',
        30,
        null
      ),
      c(
        'hygiene',
        'Vệ sinh & an toàn',
        'Hygiene & safety',
        'Hygiena a bezpečnost',
        20,
        null
      ),
      c(
        'service_attitude',
        'Tư vấn & không chèo kéo',
        'Consultation & no hard-sell',
        'Konzultace bez nátlaku',
        15,
        null
      ),
      c(
        'ambiance',
        'Không gian & thư giãn',
        'Ambiance & comfort',
        'Prostředí a pohodlí',
        10,
        null
      ),
      c(
        'speed',
        'Đúng giờ & đủ thời lượng',
        'Punctuality & pacing',
        'Dochvilnost a délka péče',
        10,
        null
      ),
      c(
        'price',
        'Chi phí minh bạch',
        'Price transparency',
        'Transparentnost cen',
        15,
        null,
        true
      ),
    ],
    'english-centers': [
      c(
        'service_quality',
        'Chất lượng giảng dạy',
        'Teaching quality',
        'Kvalita výuky',
        30,
        null
      ),
      c(
        'effectiveness',
        'Tiến bộ & đầu ra',
        'Learning outcomes',
        'Pokrok a výsledky',
        15,
        null
      ),
      c(
        'service_attitude',
        'Giáo viên & hỗ trợ học vụ',
        'Teachers & support',
        'Lektoři a podpora',
        15,
        null
      ),
      c(
        'quality',
        'Giáo trình & cơ sở vật chất',
        'Curriculum & facilities',
        'Osnovy a zázemí',
        15,
        null
      ),
      c(
        'location',
        'Vị trí & lịch học',
        'Location & schedule',
        'Poloha a rozvrh',
        10,
        null
      ),
      c(
        'value',
        'Học phí xứng đáng',
        'Value for tuition',
        'Poměr ceny a přínosu',
        15,
        null,
        true
      ),
    ],
    'credit-cards': [
      c(
        'rewards',
        'Hoàn tiền & tích điểm',
        'Cashback & rewards',
        'Cashback a odměny',
        30,
        null
      ),
      c(
        'price',
        'Phí thường niên & lãi suất',
        'Annual fee & APR',
        'Roční poplatek a úroky',
        25,
        null,
        true
      ),
      c(
        'features',
        'Ưu đãi & bảo hiểm thẻ',
        'Perks & protections',
        'Výhody a pojištění',
        15,
        null
      ),
      c(
        'ease_of_use',
        'Ứng dụng & đổi thưởng',
        'App & redemption ease',
        'Aplikace a čerpání odměn',
        15,
        null
      ),
      c(
        'service_quality',
        'Hỗ trợ & khiếu nại',
        'Support & dispute handling',
        'Podpora a reklamace',
        15,
        null
      ),
    ],
    monitors: [
      c(
        'color',
        'Màu sắc và tương phản',
        'Color and contrast',
        'Barvy a kontrast',
        22,
        'display'
      ),
      c(
        'response_time',
        'Thời gian phản hồi',
        'Response time',
        'Doba odezvy',
        20,
        'display'
      ),
      c(
        'brightness',
        'Độ sáng và HDR',
        'Brightness and HDR',
        'Jas a HDR',
        15,
        'display'
      ),
      c(
        'design',
        'Thiết kế và công thái học',
        'Design and ergonomics',
        'Design a ergonomie',
        13,
        'design'
      ),
      c(
        'connectivity',
        'Cổng kết nối',
        'Ports and connectivity',
        'Porty a konektivita',
        10,
        'connectivity'
      ),
      valueCriterion(20),
    ],
    cameras: [
      c(
        'camera',
        'Chất lượng ảnh',
        'Image quality',
        'Kvalita obrazu',
        30,
        null
      ),
      c(
        'performance',
        'Lấy nét và tốc độ chụp',
        'Autofocus and speed',
        'Ostření a rychlost',
        20,
        null
      ),
      c('video', 'Quay video', 'Video', 'Video', 15, null),
      c(
        'design',
        'Thiết kế và cầm nắm',
        'Build and handling',
        'Zpracování a ergonomie',
        15,
        'design'
      ),
      c(
        'battery',
        'Thời lượng pin',
        'Battery life',
        'Výdrž baterie',
        5,
        'battery'
      ),
      valueCriterion(15),
    ],
    'vps-hosting': [
      c(
        'performance',
        'Hiệu năng CPU & tốc độ mạng',
        'Server & network performance',
        'Výkon serveru a sítě',
        25,
        null
      ),
      c(
        'reliability',
        'Uptime & độ ổn định',
        'Uptime & reliability',
        'Dostupnost a stabilita',
        25,
        null
      ),
      c(
        'price',
        'Giá cước & gia hạn',
        'Pricing & renewal',
        'Cena a prodloužení',
        20,
        null,
        true
      ),
      c(
        'service_quality',
        'Hỗ trợ kỹ thuật',
        'Technical support',
        'Technická podpora',
        15,
        null
      ),
      c(
        'features',
        'Bảo mật, backup & mở rộng',
        'Features & security',
        'Funkce a zabezpečení',
        10,
        null
      ),
      c(
        'ease_of_use',
        'Bảng điều khiển & triển khai',
        'Control panel & setup',
        'Ovládací panel a správa',
        5,
        null
      ),
    ],
    'real-estate-projects': [
      c(
        'build_quality',
        'Chất lượng xây dựng & hoàn thiện',
        'Build quality & finishing',
        'Kvalita stavby a provedení',
        25,
        null
      ),
      c(
        'location',
        'Vị trí & kết nối giao thông',
        'Location & connectivity',
        'Lokalita a dopravní dostupnost',
        20,
        null
      ),
      c(
        'legal_progress',
        'Pháp lý & tiến độ bàn giao',
        'Legal status & handover progress',
        'Právní stav a termín předání',
        20,
        null
      ),
      c(
        'amenities',
        'Tiện ích & không gian sống',
        'Amenities & living space',
        'Vybavení a prostředí',
        15,
        null
      ),
      c(
        'management_ops',
        'Vận hành, an ninh & phí QL',
        'Operations, security & fees',
        'Správa, bezpečnost a poplatky',
        10,
        null
      ),
      c(
        'value',
        'Đáng giá so với tầm giá',
        'Value for price',
        'Poměr ceny a hodnoty',
        10,
        null,
        true
      ),
    ],
    'real-estate-developers': [
      c(
        'legal_track_record',
        'Uy tín pháp lý & ra sổ hồng',
        'Legal & title deed track record',
        'Právní spolehlivost a zápis vlastnictví',
        30,
        null,
        true
      ),
      c(
        'delivery_timeliness',
        'Đúng tiến độ bàn giao',
        'On-time delivery',
        'Dodržení termínu předání',
        25,
        null
      ),
      c(
        'handover_quality',
        'Chất lượng bàn giao thực tế',
        'Handover quality',
        'Kvalita předání',
        20,
        null
      ),
      c(
        'transparency',
        'Minh bạch hợp đồng & tài chính',
        'Contract & financial transparency',
        'Transparentnost smluv a financí',
        15,
        null
      ),
      c(
        'after_sales',
        'Bảo hành & hậu mãi sau bàn giao',
        'Warranty & after-sales',
        'Záruka a poprodejní servis',
        10,
        null
      ),
    ],
    'real-estate-contractors': [
      c(
        'structural_quality',
        'Chất lượng kết cấu & chống thấm',
        'Structural & waterproofing quality',
        'Kvalita konstrukce a hydroizolace',
        30,
        null,
        true
      ),
      c(
        'schedule_adherence',
        'Tuân thủ tiến độ thi công',
        'Construction schedule adherence',
        'Dodržení harmonogramu stavby',
        25,
        null
      ),
      c(
        'safety_compliance',
        'An toàn lao động & môi trường',
        'Safety & environmental compliance',
        'Bezpečnost práce a ekologie',
        20,
        null
      ),
      c(
        'finishing_me',
        'Chất lượng hoàn thiện & M&E',
        'Finishing & M&E quality',
        'Dokončovací práce a TZB',
        15,
        null
      ),
      c(
        'warranty',
        'Trách nhiệm bảo hành công trình',
        'Structural warranty',
        'Záruční servis stavby',
        10,
        null
      ),
    ],
    'property-management': [
      c(
        'security_hygiene',
        'An ninh, PCCC & vệ sinh cảnh quan',
        'Security, fire safety & hygiene',
        'Bezpečnost, PO a čistota',
        25,
        null
      ),
      c(
        'response_attitude',
        'Thái độ & tốc độ xử lý phản ánh',
        'Responsiveness & staff attitude',
        'Přístup a rychlost řešení',
        25,
        null
      ),
      c(
        'financial_transparency',
        'Minh bạch thu chi & quỹ bảo trì',
        'Financial & maintenance fund transparency',
        'Transparentnost vyúčtování a fondu oprav',
        25,
        null
      ),
      c(
        'maintenance',
        'Bảo trì thang máy & kỹ thuật',
        'Elevator & technical maintenance',
        'Údržba výtahů a techniky',
        15,
        null
      ),
      c(
        'value',
        'Hợp lý so với mức phí quản lý',
        'Value for management fee',
        'Poměr ceny a poplatku za správu',
        10,
        null,
        true
      ),
    ],
    chains: [
      c(
        'consistency',
        'Độ đồng đều chi nhánh',
        'Branch Consistency',
        'Konzistence poboček',
        30,
        null
      ),
      c(
        'quality',
        'Chất lượng cốt lõi',
        'Core Quality',
        'Kvalita nabídky',
        25,
        null
      ),
      c(
        'service_attitude',
        'Dịch vụ & CSKH',
        'Service & Support',
        'Služby a podpora',
        20,
        null
      ),
      c(
        'value',
        'Giá trị thương hiệu',
        'Brand Value',
        'Hodnota značky',
        15,
        null,
        true
      ),
      c(
        'convenience',
        'Độ phủ & tiện lợi',
        'Coverage & Convenience',
        'Dostupnost a pohodlí',
        10,
        null
      ),
    ],
    banks: [
      c(
        'safety',
        'Độ an toàn & uy tín',
        'Safety & Reputation',
        'Bezpečnost a důvěryhodnost',
        25,
        null,
        true
      ),
      c(
        'digital_experience',
        'App ngân hàng số',
        'Digital Banking App',
        'Digitální bankovnictví',
        25,
        null
      ),
      c(
        'fees_transparency',
        'Minh bạch biểu phí',
        'Fee Transparency',
        'Transparentnost poplatků',
        20,
        null
      ),
      c(
        'service_quality',
        'Chất lượng CSKH',
        'Customer Service',
        'Zákaznický servis',
        15,
        null
      ),
      c(
        'product_ecosystem',
        'Hệ sinh thái sản phẩm',
        'Product Ecosystem',
        'Produktový ekosystém',
        15,
        null
      ),
    ],
    'bank-branches': [
      c(
        'service_quality',
        'Chất lượng phục vụ',
        'Service Quality',
        'Kvalita obsluhy',
        30,
        null,
        true
      ),
      c(
        'speed',
        'Tốc độ & Thời gian chờ',
        'Speed & Waiting Time',
        'Rychlost a čekání',
        25,
        null
      ),
      c(
        'convenience',
        'Tiện ích & Cơ sở vật chất',
        'Facilities & Convenience',
        'Vybavení a pohodlí',
        20,
        null
      ),
      c(
        'location',
        'Vị trí & Thuận tiện đi lại',
        'Location & Accessibility',
        'Poloha a dostupnost',
        15,
        null
      ),
      c(
        'transparency',
        'Minh bạch tư vấn & Thủ tục',
        'Transparency & Advice',
        'Transparentnost poradenství',
        10,
        null
      ),
    ],
    'hosting-providers': [
      c(
        'uptime_reliability',
        'Độ ổn định & Uptime / SLA',
        'Uptime & SLA Reliability',
        'Dostupnost a spolehlivost SLA',
        30,
        null,
        true
      ),
      c(
        'performance',
        'Hiệu năng hạ tầng & tốc độ',
        'Infrastructure & Speed Performance',
        'Výkon infrastruktury a rychlost',
        25,
        null
      ),
      c(
        'support_quality',
        'Hỗ trợ kỹ thuật 24/7',
        '24/7 Technical Support',
        'Technická podpora 24/7',
        20,
        null
      ),
      c(
        'pricing_value',
        'Giá cả & minh bạch gia hạn',
        'Pricing & Renewal Transparency',
        'Cena a transparentnost prodloužení',
        15,
        null
      ),
      c(
        'security_features',
        'Bảo mật, backup & quản trị',
        'Security, Backup & Management',
        'Zabezpečení, zálohy a správa',
        10,
        null
      ),
    ],
    'telecom-providers': [
      c(
        'network_speed',
        'Tốc độ & độ ổn định đường truyền',
        'Network Speed & Stability',
        'Rychlost a stabilita sítě',
        30,
        null,
        true
      ),
      c(
        'coverage_infrastructure',
        'Vùng phủ sóng & hạ tầng',
        'Coverage & Infrastructure',
        'Pokrytí a infrastruktura',
        25,
        null
      ),
      c(
        'customer_service',
        'Lắp đặt, bảo trì & CSKH',
        'Installation, Maintenance & Support',
        'Instalace, údržba a podpora',
        20,
        null
      ),
      c(
        'pricing_transparency',
        'Giá cước & minh bạch hợp đồng',
        'Pricing & Contract Transparency',
        'Transparentnost cen a smluv',
        15,
        null
      ),
      c(
        'equipment_ecosystem',
        'Thiết bị & hệ sinh thái đi kèm',
        'Equipment & Ecosystem',
        'Zařízení a ekosystém služeb',
        10,
        null
      ),
    ],
    'hospitals-clinics': [
      c(
        'service_quality',
        'Chuyên môn bác sĩ & khám chữa',
        'Medical Expertise & Care',
        'Odbornost lékařů a péče',
        30,
        null,
        true
      ),
      c(
        'hygiene',
        'Cơ sở vật chất & vệ sinh',
        'Facilities & Hygiene',
        'Vybavení a hygiena',
        20,
        null
      ),
      c(
        'speed',
        'Thời gian chờ & quy trình',
        'Wait Time & Process',
        'Čekací doba a proces',
        20,
        null
      ),
      c(
        'service_attitude',
        'Thái độ điều dưỡng & hỗ trợ',
        'Staff Attitude & Support',
        'Přístup personálu a podpora',
        15,
        null
      ),
      c(
        'transparency',
        'Minh bạch chi phí & BHYT',
        'Cost & Insurance Transparency',
        'Transparentnost cen a pojištění',
        15,
        null
      ),
    ],
    schools: [
      c(
        'service_quality',
        'Chất lượng giảng dạy & giáo viên',
        'Teaching & Faculty Quality',
        'Kvalita výuky a učitelů',
        30,
        null,
        true
      ),
      c(
        'quality',
        'Cơ sở vật chất & môi trường học',
        'Facilities & Campus Environment',
        'Vybavení a prostředí školy',
        20,
        null
      ),
      c(
        'service_attitude',
        'Quản trị & đồng hành phụ huynh',
        'Administration & Parent Care',
        'Vedení a komunikace s rodiči',
        20,
        null
      ),
      c(
        'effectiveness',
        'Chương trình & kết quả đầu ra',
        'Curriculum & Outcomes',
        'Studijní program a výsledky',
        15,
        null
      ),
      c(
        'value',
        'Học phí & giá trị nhận được',
        'Tuition & Value',
        'Školné a hodnota',
        15,
        null
      ),
    ],
  });

// A module constant, so the rules-isolation check does not read the string as an import.
const DEFAULT_CRITERIA_CATEGORY = 'smartphones';

/**
 * Earlier criteria lists of categories whose list changed, by criteria version.
 * A review keeps the version it was written with (`rate.reviews.criteria_version`),
 * so its stars are read against the list of that version, not the current one.
 * Versions that are not here are the current list.
 */
const RATING_CRITERIA_HISTORY: Readonly<
  Record<string, Readonly<Record<number, readonly RatingCriterion[]>>>
> = deepFreeze({
  smartphones: {
    1: [
      c('performance', 'Hiệu năng', 'Performance', 'Výkon', 20, 'hardware'),
      c('camera', 'Camera', 'Camera', 'Fotoaparát', 20, 'camera'),
      c(
        'battery',
        'Pin và sạc',
        'Battery and charging',
        'Baterie a nabíjení',
        20,
        'battery'
      ),
      c('display', 'Màn hình', 'Display', 'Displej', 15, 'display'),
      c(
        'design',
        'Thiết kế và độ bền',
        'Design and build',
        'Design a zpracování',
        10,
        'design'
      ),
      VALUE,
    ],
  },
  tablets: {
    1: [
      c('display', 'Màn hình', 'Display', 'Displej', 20, 'display'),
      c('performance', 'Hiệu năng', 'Performance', 'Výkon', 20, 'hardware'),
      c('battery', 'Pin', 'Battery', 'Baterie', 15, 'battery'),
      c(
        'sound',
        'Loa và giải trí',
        'Speakers and media',
        'Reproduktory a multimédia',
        10,
        'multimedia'
      ),
      c(
        'software',
        'Phần mềm và phụ kiện',
        'Software and accessories',
        'Software a příslušenství',
        10,
        null
      ),
      c('design', 'Thiết kế', 'Design', 'Design', 10, 'design'),
      VALUE,
    ],
  },
  laptops: {
    1: [
      c('performance', 'Hiệu năng', 'Performance', 'Výkon', 25, 'hardware'),
      c('display', 'Màn hình', 'Display', 'Displej', 15, 'display'),
      c('battery', 'Pin', 'Battery', 'Baterie', 15, 'battery'),
      c(
        'keyboard',
        'Bàn phím và touchpad',
        'Keyboard and touchpad',
        'Klávesnice a touchpad',
        10,
        null
      ),
      c(
        'thermals',
        'Tản nhiệt và độ ồn',
        'Thermals and noise',
        'Chlazení a hlučnost',
        10,
        'hardware'
      ),
      c(
        'design',
        'Thiết kế và độ bền',
        'Design and build',
        'Design a zpracování',
        10,
        'design'
      ),
      VALUE,
    ],
  },
  earbuds: {
    1: [
      c('sound', 'Chất âm', 'Sound quality', 'Kvalita zvuku', 30, 'multimedia'),
      c(
        'anc',
        'Chống ồn',
        'Noise cancelling',
        'Potlačení hluku',
        15,
        'multimedia'
      ),
      c('battery', 'Pin', 'Battery', 'Baterie', 15, 'battery'),
      c(
        'comfort',
        'Đeo thoải mái',
        'Comfort',
        'Pohodlí při nošení',
        15,
        'design'
      ),
      c(
        'calls',
        'Mic và gọi',
        'Microphone and calls',
        'Mikrofon a hovory',
        10,
        'multimedia'
      ),
      VALUE,
    ],
  },
  tvs: {
    2: [
      c(
        'display',
        'Màn hình và hình ảnh',
        'Display',
        'Displej a obraz',
        30,
        'display'
      ),
      c(
        'sound',
        'Âm thanh',
        'Sound quality',
        'Kvalita zvuku',
        15,
        'multimedia'
      ),
      c(
        'software',
        'Hệ điều hành và Smart TV',
        'Software and Smart TV',
        'Software a Smart TV',
        15,
        null
      ),
      c(
        'connectivity',
        'Cổng kết nối',
        'Connectivity',
        'Konektivita',
        10,
        'connectivity'
      ),
      c('design', 'Thiết kế', 'Design', 'Design', 10, 'design'),
      c(
        'value',
        'Đáng tiền',
        'Value for money',
        'Poměr cena / výkon',
        20,
        null,
        true
      ),
    ],
  },
  monitors: {
    6: [
      c(
        'display',
        'Hiển thị & màu sắc',
        'Display & color',
        'Displej a barvy',
        35,
        'display'
      ),
      c(
        'performance',
        'Tần số quét & phản hồi',
        'Refresh rate & response',
        'Obnovovací frekvence a odezva',
        20,
        'display'
      ),
      c(
        'connectivity',
        'Cổng kết nối',
        'Connectivity',
        'Konektivita',
        15,
        'connectivity'
      ),
      c(
        'design',
        'Thiết kế & công thái học',
        'Design & ergonomics',
        'Design a ergonomie',
        15,
        'design'
      ),
      VALUE,
    ],
  },
  cameras: {
    6: [
      c(
        'camera',
        'Chất lượng ảnh & video',
        'Image & video quality',
        'Kvalita fotek a videa',
        35,
        null
      ),
      c(
        'performance',
        'Lấy nét & tốc độ chụp',
        'Autofocus & shooting speed',
        'Ostření a rychlost snímání',
        20,
        null
      ),
      c(
        'design',
        'Thiết kế & cảm giác cầm',
        'Build & ergonomics',
        'Zpracování a ergonomie',
        15,
        'design'
      ),
      c(
        'battery',
        'Thời lượng pin',
        'Battery life',
        'Výdrž baterie',
        15,
        'battery'
      ),
      VALUE,
    ],
  },
  services: {
    1: [
      c(
        'service_quality',
        'Chất lượng dịch vụ',
        'Service quality',
        'Kvalita služeb',
        35,
        null
      ),
      c('price', 'Giá cả', 'Price', 'Cena', 25, null, true),
      c(
        'attitude',
        'Thái độ phục vụ',
        'Staff attitude',
        'Přístup personálu',
        20,
        null
      ),
      c('speed', 'Tốc độ', 'Speed', 'Rychlost', 20, null),
    ],
  },
  'air-conditioners': {
    2: [
      c(
        'cooling',
        'Làm lạnh',
        'Cooling performance',
        'Chladicí výkon',
        30,
        null
      ),
      c(
        'energy_efficiency',
        'Tiết kiệm điện',
        'Energy efficiency',
        'Energetická účinnost',
        20,
        null
      ),
      c('noise', 'Độ ồn', 'Noise level', 'Hlučnost', 15, null),
      c('durability', 'Độ bền', 'Durability', 'Odolnost', 10, null),
      c('features', 'Tính năng', 'Features', 'Funkce', 10, null),
      VALUE,
    ],
  },
  refrigerators: {
    2: [
      c(
        'cooling',
        'Làm lạnh và bảo quản',
        'Cooling performance',
        'Chlazení a uchování',
        25,
        null
      ),
      c(
        'energy_efficiency',
        'Tiết kiệm điện',
        'Energy efficiency',
        'Energetická účinnost',
        20,
        null
      ),
      c(
        'capacity',
        'Dung tích và bố trí',
        'Capacity and layout',
        'Objem a uspořádání',
        15,
        null
      ),
      c('noise', 'Độ ồn', 'Noise level', 'Hlučnost', 15, null),
      c('design', 'Thiết kế', 'Design', 'Design', 10, 'design'),
      VALUE,
    ],
  },
  'washing-machines': {
    2: [
      c(
        'wash_quality',
        'Hiệu quả giặt',
        'Wash quality',
        'Kvalita praní',
        30,
        null
      ),
      c(
        'noise',
        'Độ ồn và chống rung',
        'Noise and vibration',
        'Hlučnost a vibrace',
        15,
        null
      ),
      c(
        'energy_efficiency',
        'Tiết kiệm điện nước',
        'Energy efficiency',
        'Energetická účinnost',
        15,
        null
      ),
      c('durability', 'Độ bền', 'Durability', 'Odolnost', 15, null),
      c('features', 'Tính năng', 'Features', 'Funkce', 10, null),
      VALUE,
    ],
  },
  'air-purifiers': {
    2: [
      c(
        'filtration',
        'Hiệu quả lọc khí',
        'Filtration performance',
        'Účinnost filtrace',
        30,
        null
      ),
      c('noise', 'Độ ồn', 'Noise level', 'Hlučnost', 20, null),
      c(
        'filter_cost',
        'Chi phí thay lõi lọc',
        'Filter replacement cost',
        'Cena náhradních filtrů',
        15,
        null
      ),
      c(
        'features',
        'Tính năng và cảm biến',
        'Features and sensors',
        'Funkce a senzory',
        10,
        null
      ),
      c('design', 'Thiết kế', 'Design', 'Design', 10, 'design'),
      VALUE,
    ],
  },
  'bank-savings': {
    2: [
      c(
        'service_quality',
        'Chất lượng dịch vụ',
        'Service quality',
        'Kvalita služeb',
        35,
        null
      ),
      c(
        'price',
        'Lãi suất và phí',
        'Rates and fees',
        'Úroky a poplatky',
        25,
        null,
        true
      ),
      c(
        'attitude',
        'Thái độ phục vụ',
        'Staff attitude',
        'Přístup personálu',
        20,
        null
      ),
      c('speed', 'Tốc độ', 'Speed', 'Rychlost', 20, null),
    ],
  },
  'internet-telecom': {
    2: [
      c(
        'service_quality',
        'Chất lượng dịch vụ',
        'Service quality',
        'Kvalita služeb',
        35,
        null
      ),
      c('price', 'Giá cước', 'Price', 'Cena', 25, null, true),
      c(
        'attitude',
        'Thái độ phục vụ',
        'Staff attitude',
        'Přístup personálu',
        20,
        null
      ),
      c('speed', 'Tốc độ', 'Speed', 'Rychlost', 20, null),
    ],
  },
  supplements: {
    3: [
      c(
        'effectiveness',
        'Hiệu quả sử dụng',
        'Effectiveness',
        'Účinnost',
        30,
        null
      ),
      c('ingredients', 'Thành phần', 'Ingredients', 'Složení', 25, null),
      c(
        'tolerance',
        'Độ dung nạp & phản ứng',
        'Tolerance',
        'Snášenlivost',
        15,
        null
      ),
      c('packaging', 'Bao bì & đóng gói', 'Packaging', 'Balení', 10, null),
      c(
        'value',
        'Đáng tiền',
        'Value for money',
        'Poměr cena / výkon',
        20,
        null,
        true
      ),
    ],
  },
  cosmetics: {
    3: [
      c(
        'effectiveness',
        'Hiệu quả sử dụng',
        'Effectiveness',
        'Účinnost',
        30,
        null
      ),
      c(
        'skin_feel',
        'Cảm giác trên da',
        'Skin feel',
        'Pocit na pleti',
        25,
        null
      ),
      c('ingredients', 'Thành phần', 'Ingredients', 'Složení', 20, null),
      c('packaging', 'Bao bì & đóng gói', 'Packaging', 'Balení', 10, null),
      VALUE,
    ],
  },
  'mother-baby': {
    3: [
      c('safety', 'Độ an toàn', 'Safety', 'Bezpečnost', 35, null),
      c('quality', 'Chất lượng hoàn thiện', 'Quality', 'Kvalita', 25, null),
      c(
        'ease_of_use',
        'Dễ sử dụng',
        'Ease of use',
        'Snadnost použití',
        15,
        null
      ),
      c('packaging', 'Bao bì & đóng gói', 'Packaging', 'Balení', 10, null),
      VALUE,
    ],
  },
  restaurants: {
    3: [
      c(
        'food_quality',
        'Chất lượng món ăn',
        'Food quality',
        'Kvalita jídla',
        35,
        null
      ),
      c('price', 'Giá cả', 'Price', 'Cena', 20, null, true),
      c(
        'service_attitude',
        'Thái độ phục vụ',
        'Service attitude',
        'Přístup obsluhy',
        20,
        null
      ),
      c('hygiene', 'Vệ sinh', 'Hygiene', 'Hygiena', 15, null),
      c('ambiance', 'Không gian', 'Ambiance', 'Prostředí', 10, null),
    ],
  },
  cafes: {
    3: [
      c(
        'food_quality',
        'Chất lượng đồ uống',
        'Drinks and food',
        'Kvalita nápojů',
        35,
        null
      ),
      c('price', 'Giá cả', 'Price', 'Cena', 20, null, true),
      c(
        'service_attitude',
        'Thái độ phục vụ',
        'Service attitude',
        'Přístup obsluhy',
        20,
        null
      ),
      c('hygiene', 'Vệ sinh', 'Hygiene', 'Hygiena', 15, null),
      c('ambiance', 'Không gian', 'Ambiance', 'Prostředí', 10, null),
    ],
  },
  hotels: {
    3: [
      c(
        'room_quality',
        'Chất lượng phòng',
        'Room quality',
        'Kvalita pokoje',
        30,
        null
      ),
      c('cleanliness', 'Vệ sinh & sạch sẽ', 'Cleanliness', 'Čistota', 25, null),
      c('location', 'Vị trí', 'Location', 'Lokalita', 20, null),
      c(
        'service',
        'Dịch vụ & tiện ích',
        'Service & amenities',
        'Služby a zázemí',
        15,
        null
      ),
      c(
        'value',
        'Đáng tiền',
        'Value for money',
        'Poměr cena / výkon',
        10,
        null,
        true
      ),
    ],
  },
  homestays: {
    3: [
      c(
        'room_quality',
        'Chất lượng phòng',
        'Room quality',
        'Kvalita pokoje',
        30,
        null
      ),
      c('cleanliness', 'Vệ sinh & sạch sẽ', 'Cleanliness', 'Čistota', 25, null),
      c('location', 'Vị trí', 'Location', 'Lokalita', 20, null),
      c(
        'service',
        'Dịch vụ & tiện ích',
        'Service & amenities',
        'Služby a zázemí',
        15,
        null
      ),
      c(
        'value',
        'Đáng tiền',
        'Value for money',
        'Poměr cena / výkon',
        10,
        null,
        true
      ),
    ],
  },
  'dental-clinics': {
    4: [
      c(
        'service_quality',
        'Chất lượng điều trị',
        'Treatment quality',
        'Kvalita ošetření',
        30,
        null
      ),
      c('hygiene', 'Vô trùng & vệ sinh', 'Hygiene', 'Hygiena', 25, null),
      c(
        'service_attitude',
        'Thái độ bác sĩ & nhân viên',
        'Staff attitude',
        'Přístup personálu',
        20,
        null
      ),
      c('price', 'Chi phí', 'Price', 'Cena', 15, null, true),
      c('location', 'Vị trí', 'Location', 'Lokalita', 10, null),
    ],
  },
  'gyms-fitness': {
    4: [
      c(
        'quality',
        'Chất lượng thiết bị & lớp tập',
        'Equipment and classes',
        'Vybavení a lekce',
        30,
        null
      ),
      c('hygiene', 'Vệ sinh', 'Hygiene', 'Hygiena', 20, null),
      c(
        'service_attitude',
        'Thái độ HLV & nhân viên',
        'Trainers and staff',
        'Trenéři a personál',
        15,
        null
      ),
      c('location', 'Vị trí', 'Location', 'Lokalita', 15, null),
      c(
        'value',
        'Đáng tiền',
        'Value for money',
        'Poměr cena / výkon',
        20,
        null,
        true
      ),
    ],
  },
  'spas-aesthetics': {
    5: [
      c(
        'service_quality',
        'Hiệu quả & tay nghề',
        'Treatment effectiveness & skill',
        'Účinnost a odbornost',
        30,
        null
      ),
      c(
        'hygiene',
        'Vệ sinh & an toàn',
        'Hygiene & safety',
        'Hygiena a bezpečnost',
        25,
        null
      ),
      c(
        'service_attitude',
        'Tư vấn & không chèo kéo',
        'Consultation & no hard-sell',
        'Konzultace bez nátlaku',
        20,
        null
      ),
      c(
        'price',
        'Chi phí minh bạch',
        'Price transparency',
        'Transparentnost cen',
        15,
        null,
        true
      ),
      c(
        'ambiance',
        'Không gian & thư giãn',
        'Ambiance & comfort',
        'Prostředí a pohodlí',
        10,
        null
      ),
    ],
  },
  'english-centers': {
    5: [
      c(
        'service_quality',
        'Chất lượng giảng dạy',
        'Teaching quality',
        'Kvalita výuky',
        35,
        null
      ),
      c(
        'service_attitude',
        'Giáo viên & hỗ trợ',
        'Teachers & support',
        'Lektoři a podpora',
        20,
        null
      ),
      c(
        'quality',
        'Giáo trình & cơ sở vật chất',
        'Curriculum & facilities',
        'Osnovy a zázemí',
        15,
        null
      ),
      c(
        'location',
        'Vị trí & lịch học',
        'Location & schedule',
        'Poloha a rozvrh',
        10,
        null
      ),
      c(
        'value',
        'Học phí xứng đáng',
        'Value for tuition',
        'Poměr ceny a přínosu',
        20,
        null,
        true
      ),
    ],
  },
  'credit-cards': {
    5: [
      c(
        'features',
        'Hoàn tiền & ưu đãi',
        'Cashback & rewards',
        'Cashback a výhody',
        30,
        null
      ),
      c(
        'price',
        'Phí thường niên & lãi suất',
        'Annual fee & interest',
        'Roční poplatek a úroky',
        25,
        null,
        true
      ),
      c(
        'service_quality',
        'Hỗ trợ & khiếu nại',
        'Support & dispute handling',
        'Podpora a reklamace',
        20,
        null
      ),
      c(
        'speed',
        'Tốc độ duyệt & mở thẻ',
        'Approval & issuance speed',
        'Rychlost schválení',
        15,
        null
      ),
      c(
        'ease_of_use',
        'Ứng dụng & quản lý thẻ',
        'App & card management',
        'Aplikace a správa karty',
        10,
        null
      ),
    ],
  },
  'vps-hosting': {
    6: [
      c(
        'performance',
        'Hiệu năng & uptime',
        'Performance & uptime',
        'Výkon a dostupnost',
        30,
        null
      ),
      c(
        'price',
        'Giá cước & gia hạn',
        'Pricing & renewal',
        'Cena a prodloužení',
        25,
        null,
        true
      ),
      c(
        'speed',
        'Tốc độ mạng & SSD',
        'Network & SSD speed',
        'Rychlost sítě a SSD',
        20,
        null
      ),
      c(
        'service_quality',
        'Hỗ trợ kỹ thuật',
        'Technical support',
        'Technická podpora',
        15,
        null
      ),
      c(
        'ease_of_use',
        'Bảng điều khiển & triển khai',
        'Control panel & setup',
        'Ovládací panel a správa',
        10,
        null
      ),
    ],
  },
});

function normalizeCategorySlug(
  categorySlug: string | null | undefined
): string {
  if (
    typeof categorySlug !== 'string' ||
    categorySlug.length > MAX_CATEGORY_SLUG_LENGTH
  ) {
    return '';
  }
  const normalized = categorySlug
    .replace(LONE_SURROGATE_RE, '')
    .replace(LOCALE_CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase();
  return UNSAFE_KEYS.has(normalized) ? '' : normalized;
}

/**
 * Version a category's criteria list was first written at: v1 for the
 * original categories, v2 for Wave E1/E2, and so on up to v6 for Wave E6.
 * It does not move when a later version replaces the list, see
 * `getRatingCriteriaVersion`.
 */
function introducedCriteriaVersion(
  categorySlug: string | null | undefined
): 1 | 2 | 3 | 4 | 5 | 6 | 8 {
  const normalized = normalizeCategorySlug(categorySlug);
  if (
    REAL_ESTATE_RATING_CRITERIA_CATEGORIES_SET.has(normalized) ||
    CHAIN_RATING_CRITERIA_CATEGORIES_SET.has(normalized) ||
    BANK_RATING_CRITERIA_CATEGORIES_SET.has(normalized) ||
    BANK_BRANCH_RATING_CRITERIA_CATEGORIES_SET.has(normalized) ||
    HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES_SET.has(normalized) ||
    TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES_SET.has(normalized) ||
    HOSPITAL_CLINIC_RATING_CRITERIA_CATEGORIES_SET.has(normalized) ||
    SCHOOL_RATING_CRITERIA_CATEGORIES_SET.has(normalized)
  ) {
    return RATING_CRITERIA_REAL_ESTATE_VERSION;
  }
  if (V6_RATING_CRITERIA_CATEGORIES_SET.has(normalized)) {
    return RATING_CRITERIA_V6_VERSION;
  }
  if (V5_RATING_CRITERIA_CATEGORIES_SET.has(normalized)) {
    return RATING_CRITERIA_V5_VERSION;
  }
  if (V4_RATING_CRITERIA_CATEGORIES_SET.has(normalized)) {
    return RATING_CRITERIA_V4_VERSION;
  }
  if (V3_RATING_CRITERIA_CATEGORIES_SET.has(normalized)) {
    return RATING_CRITERIA_V3_VERSION;
  }
  if (V2_RATING_CRITERIA_CATEGORIES.has(normalized)) {
    return RATING_CRITERIA_V2_VERSION;
  }
  return RATING_CRITERIA_VERSION;
}

/**
 * Criteria schema version a NEW review of a category is written with (the
 * newest list of the category). A category keeps the version it was
 * introduced at until a later version replaces its list: the electronics
 * categories of DOS/Rate#2065 (smartphones, tablets, laptops, earbuds, TVs,
 * monitors, cameras) are at v7, the 20 appliance, finance, telecom, hosting,
 * service, place, and retail categories of DOS/Rate#2070 and the 4 Real Estate
 * categories of DOS/Rate#2082 are at v8, and smartwatches remain at v1.
 */
export function getRatingCriteriaVersion(
  categorySlug: string | null | undefined
): 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 {
  const normalized = normalizeCategorySlug(categorySlug);
  if (V8_RATING_CRITERIA_CATEGORIES_SET.has(normalized)) {
    return RATING_CRITERIA_V8_VERSION;
  }
  if (V7_RATING_CRITERIA_CATEGORIES_SET.has(normalized)) {
    return RATING_CRITERIA_V7_VERSION;
  }
  return introducedCriteriaVersion(normalized);
}

/** Categories first written at `RATING_CRITERIA_VERSION` (1), whatever their newest version is now. */
export const RATING_CRITERIA_CATEGORIES: readonly string[] = Object.freeze(
  Object.keys(RATING_CRITERIA).filter(
    (slug) => introducedCriteriaVersion(slug) === RATING_CRITERIA_VERSION
  )
);

/** All categories with their own criteria list (newest version). */
export const RATING_CRITERIA_ALL_CATEGORIES: readonly string[] = Object.freeze(
  Object.keys(RATING_CRITERIA)
);

/**
 * The criteria of a category, in display order. A category without its own
 * list (or none given) rates as a smartphone, the catalog's default category.
 *
 * Without `version` it is the newest list, the one a new review rates. Pass a
 * stored review's `criteria_version` to read that review against the list it
 * was written with: a version the category has an earlier list for returns
 * that list, any other version (or none) the newest list.
 */
export function getRatingCriteria(
  categorySlug: string | null | undefined,
  version?: number | null
): readonly RatingCriterion[] {
  const normalized = normalizeCategorySlug(categorySlug);
  const slug = hasRatingCriteria(normalized)
    ? normalized
    : DEFAULT_CRITERIA_CATEGORY;
  if (
    typeof version === 'number' &&
    Number.isSafeInteger(version) &&
    version >= 1
  ) {
    const earlier = ownCatalogValue(RATING_CRITERIA_HISTORY, slug);
    const versionKey = String(version);
    if (earlier && Object.hasOwn(earlier, versionKey)) {
      return earlier[version]!;
    }
  }
  return RATING_CRITERIA[slug]!;
}

/**
 * Every criteria version a category has a list for, oldest first: the
 * versions with an earlier list, then the newest. A category without its own
 * list has none.
 */
export function getRatingCriteriaVersions(
  categorySlug: string | null | undefined
): readonly number[] {
  const normalized = normalizeCategorySlug(categorySlug);
  if (!hasRatingCriteria(normalized)) return [];
  const history = ownCatalogValue(RATING_CRITERIA_HISTORY, normalized);
  const versions: number[] = [];
  if (history) {
    const keys = Object.keys(history);
    for (let i = 0; i < keys.length; i += 1) {
      const parsed = Number(keys[i]!);
      if (Number.isSafeInteger(parsed) && parsed >= 1) {
        appendItem(versions, parsed);
      }
    }
  }
  appendItem(versions, getRatingCriteriaVersion(normalized));
  versions.sort((a, b) => a - b);
  return versions;
}

/**
 * Whether a category has its own criteria list. An API that must not rate a
 * new category ("tvs") or a typo ("service") as a phone checks this first.
 */
export function hasRatingCriteria(
  categorySlug: string | null | undefined
): boolean {
  return ownCatalogValue(RATING_CRITERIA, categorySlug) !== undefined;
}

/**
 * Criterion stars as stored in `rate.reviews.criteria_ratings`. A criterion
 * the writer left out ("Chưa dùng tới") is missing, undefined or null.
 */
export type CriteriaRatings = Partial<Record<string, number | null>>;

export type CriteriaRatingsIssue =
  | { kind: 'unknown_key'; key: string }
  | { kind: 'bad_star'; key: string }
  | { kind: 'missing_required'; key: RatingCriterionKey }
  | { kind: 'too_many_skipped'; skipped: number };

/** A stored star: any number from 1 to 5 (legacy reviews kept 0.1 steps). */
function isStoredStar(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= 5
  );
}

/** A star the form gives: 1 to 5 in half steps. */
function isStar(value: unknown): value is number {
  return isStoredStar(value) && Number.isInteger(value * 2);
}

/**
 * What is wrong with a review's criterion stars under D5: a key the category
 * does not have, a star outside 1-5 in half steps, a required criterion left
 * out, or more than MAX_SKIPPED_CRITERIA criteria left out. An empty list is
 * a valid review.
 */
export function validateCriteriaRatings(
  categorySlug: string | null | undefined,
  ratings: CriteriaRatings,
  version?: number | null
): CriteriaRatingsIssue[] {
  const criteria = getRatingCriteria(categorySlug, version);
  const known = new Set<string>();
  for (let i = 0; i < criteria.length; i += 1) {
    known.add(criteria[i]!.key);
  }
  const issues: CriteriaRatingsIssue[] = [];
  const given = isPlainRecord(ratings) ? ratings : null;
  const ownValues = new Map<string, unknown>();
  if (given !== null) {
    let keys: string[];
    try {
      keys = Object.keys(given);
    } catch {
      keys = [];
    }
    const keyLimit = Math.min(keys.length, MAX_CRITERIA_RATING_KEYS);
    for (let i = 0; i < keyLimit; i += 1) {
      const key = keys[i]!;
      let hasOwnKey = false;
      try {
        hasOwnKey = Object.hasOwn(given, key);
      } catch {
        hasOwnKey = false;
      }
      if (!hasOwnKey) continue;
      if (!known.has(key)) {
        appendItem(issues, { kind: 'unknown_key', key });
        continue;
      }
      let star: unknown;
      let readable = true;
      try {
        star = given[key];
      } catch {
        readable = false;
      }
      if (readable) {
        ownValues.set(key, star);
        if (star != null && !isStar(star)) {
          appendItem(issues, { kind: 'bad_star', key });
        }
      }
    }
  }
  let skipped = 0;
  for (let i = 0; i < criteria.length; i += 1) {
    const criterion = criteria[i]!;
    if (ownValues.get(criterion.key) != null) continue;
    if (criterion.required) {
      appendItem(issues, { kind: 'missing_required', key: criterion.key });
    } else {
      skipped += 1;
    }
  }
  if (skipped > MAX_SKIPPED_CRITERIA) {
    appendItem(issues, { kind: 'too_many_skipped', skipped });
  }
  return issues;
}

/**
 * A review's own star: the weighted average of the criteria it rated, at one
 * decimal (design 2.2). Keys the category does not have and stars outside
 * 1-5 are ignored; null when nothing valid is rated. Any star from 1 to 5
 * counts, so a legacy review's 0.1-step stars do too: half steps are a rule
 * of the form (validateCriteriaRatings), not of stored data.
 */
export function weightedReviewStar(
  categorySlug: string | null | undefined,
  ratings: CriteriaRatings,
  version?: number | null
): number | null {
  if (!isPlainRecord(ratings)) return null;
  let sum = 0;
  let weights = 0;
  const criteria = getRatingCriteria(categorySlug, version);
  for (let i = 0; i < criteria.length; i += 1) {
    const criterion = criteria[i]!;
    const star = safeGetOwn(ratings, criterion.key);
    if (!isStoredStar(star)) continue;
    if (!Number.isFinite(criterion.weight) || criterion.weight <= 0) continue;
    sum += star * criterion.weight;
    weights += criterion.weight;
  }
  if (weights <= 0 || !Number.isFinite(sum)) return null;
  const result = Math.round((sum * 10) / weights) / 10;
  return Number.isFinite(result) ? (result === 0 ? 0 : result) : null;
}

/** The five keys of the first review form, before the per-category lists. */
export type LegacyCriterionKey =
  'screen' | 'performance' | 'camera' | 'battery' | 'value';

// What each legacy key rated per category. The product page labels an
// earbud's "screen" score soundstage and its "camera" score ANC / mic, so
// they map to sound and anc. A key with no counterpart (a laptop's or
// watch's camera, a tablet's camera in the legacy form, a watch's or earbud's
// performance) maps to nothing and
// its star is dropped. A mapped legacy review can rate fewer criteria than
// validateCriteriaRatings asks of a new one: that check is for new reviews.
const LEGACY_MAP: Readonly<
  Record<string, Partial<Record<LegacyCriterionKey, RatingCriterionKey>>>
> = deepFreeze({
  smartphones: {
    screen: 'display',
    performance: 'performance',
    camera: 'camera',
    battery: 'battery',
    value: 'value',
  },
  tablets: {
    screen: 'display',
    performance: 'performance',
    battery: 'battery',
    value: 'value',
  },
  laptops: {
    screen: 'display',
    performance: 'performance',
    battery: 'battery',
    value: 'value',
  },
  smartwatches: { screen: 'display', battery: 'battery', value: 'value' },
  earbuds: {
    screen: 'sound',
    camera: 'anc',
    battery: 'battery',
    value: 'value',
  },
  services: {},
  tvs: {},
  'air-conditioners': {},
  refrigerators: {},
  'washing-machines': {},
  'air-purifiers': {},
  'bank-savings': {},
  'internet-telecom': {},
  supplements: {},
  cosmetics: {},
  'mother-baby': {},
  restaurants: {},
  cafes: {},
  hotels: {},
  homestays: {},
  'dental-clinics': {},
  'gyms-fitness': {},
  'spas-aesthetics': {},
  'english-centers': {},
  'credit-cards': {},
  monitors: {},
  cameras: {},
  'vps-hosting': {},
  'real-estate-projects': {},
  'real-estate-developers': {},
  'real-estate-contractors': {},
  'property-management': {},
  chains: {},
  banks: {},
  'bank-branches': {},
  'hosting-providers': {},
  'telecom-providers': {},
  'hospitals-clinics': {},
  schools: {},
});

/**
 * A review written with the five legacy keys, in the category's keys. A
 * criterion the legacy form did not ask stays unrated: nothing is inferred.
 * The review API stored legacy stars at 0.1, so any star from 1 to 5
 * carries over as it is.
 */
export function mapLegacyCriteriaRatings(
  categorySlug: string | null | undefined,
  legacy: Partial<Record<string, unknown>>
): CriteriaRatings {
  const normalized = normalizeCategorySlug(categorySlug);
  const map =
    ownCatalogValue(LEGACY_MAP, normalized) ?? LEGACY_MAP.smartphones!;
  const out: CriteriaRatings = {};
  if (!isPlainRecord(legacy)) return out;
  const legacyKeys = Object.keys(map);
  for (let i = 0; i < legacyKeys.length; i += 1) {
    const legacyKey = legacyKeys[i]!;
    const key = ownCatalogValue(map, legacyKey);
    if (!key) continue;
    const star = safeGetOwn(legacy, legacyKey);
    if (isStoredStar(star)) {
      setOwnProperty(out, key, star);
    }
  }
  return out;
}

const DEVICE_CATEGORIES = [
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
] as const;

export type DeviceRatingCategorySlug = (typeof DEVICE_CATEGORIES)[number];

export const RATING_DEVICE_CATEGORIES: readonly DeviceRatingCategorySlug[] =
  Object.freeze(DEVICE_CATEGORIES);

const USE_CASE_PRESET_IDS = [
  'default',
  'gaming',
  'camera',
  'endurance',
  'value',
  'media',
  'study_work',
  'office',
  'creator',
  'fitness',
  'smart_daily',
  'audiophile',
  'commute_anc',
  'calls_work',
] as const;

export type UseCasePresetId = (typeof USE_CASE_PRESET_IDS)[number];

export const RATING_USE_CASE_PRESET_IDS: readonly UseCasePresetId[] =
  Object.freeze(USE_CASE_PRESET_IDS);

const KNOWN_USE_CASE_PRESET_ID_SET = new Set<string>(
  RATING_USE_CASE_PRESET_IDS
);

export function isUseCasePresetId(key: unknown): key is UseCasePresetId {
  const candidate = key;
  return (
    typeof candidate === 'string' &&
    candidate.length <= MAX_KEY_LENGTH &&
    !UNSAFE_KEYS.has(candidate) &&
    KNOWN_USE_CASE_PRESET_ID_SET.has(candidate)
  );
}

export interface RatingUseCasePreset {
  readonly id: UseCasePresetId;
  readonly label: {
    readonly vi: string;
    readonly en: string;
    readonly cs: string;
  };
  /** Share of each category criterion in percent; a preset's weights sum to 100. */
  readonly weights: Readonly<Partial<Record<RatingCriterionKey, number>>>;
}

const p = (
  id: UseCasePresetId,
  vi: string,
  en: string,
  cs: string,
  weights: Readonly<Partial<Record<RatingCriterionKey, number>>>
): RatingUseCasePreset => ({
  id,
  label: { vi, en, cs },
  weights,
});

function defaultPresetWeights(
  categorySlug: string
): Readonly<Partial<Record<RatingCriterionKey, number>>> {
  const out: Partial<Record<RatingCriterionKey, number>> = {};
  const criteria = getRatingCriteria(categorySlug);
  for (let i = 0; i < criteria.length; i += 1) {
    const criterion = criteria[i]!;
    setOwnProperty(out, criterion.key, criterion.weight);
  }
  return Object.freeze(out);
}

const RATING_USE_CASE_PRESETS: Readonly<
  Record<string, readonly RatingUseCasePreset[]>
> = deepFreeze({
  smartphones: [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('smartphones')
    ),
    p(
      'gaming',
      'Cày game & pin trâu',
      'Gaming & battery',
      'Hraní her a výdrž',
      {
        performance: 40,
        battery: 20,
        display: 15,
        value: 10,
        camera: 5,
        design: 5,
        software: 5,
      }
    ),
    p(
      'camera',
      'Nhiếp ảnh & quay vlog',
      'Camera & creator',
      'Fotoaparát a vlog',
      {
        camera: 45,
        display: 20,
        battery: 10,
        performance: 10,
        design: 5,
        software: 5,
        value: 5,
      }
    ),
    p(
      'endurance',
      'Bền bỉ & thực dụng',
      'Endurance & durability',
      'Výdrž a odolnost',
      {
        battery: 35,
        design: 20,
        value: 20,
        performance: 10,
        software: 5,
        display: 5,
        camera: 5,
      }
    ),
    p('value', 'Đáng tiền nhất (P/P)', 'Value-first', 'Nejlepší cena / výkon', {
      value: 40,
      performance: 15,
      battery: 15,
      display: 10,
      camera: 10,
      design: 5,
      software: 5,
    }),
  ],
  tablets: [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('tablets')
    ),
    p(
      'media',
      'Xem phim & giải trí',
      'Media & entertainment',
      'Filmy a zábava',
      {
        display: 40,
        camera: 20,
        battery: 20,
        performance: 5,
        software: 5,
        design: 5,
        value: 5,
      }
    ),
    p(
      'study_work',
      'Học tập & ghi chú',
      'Study & productivity',
      'Studium a poznámky',
      {
        software: 25,
        display: 20,
        battery: 20,
        performance: 15,
        design: 10,
        camera: 5,
        value: 5,
      }
    ),
    p(
      'gaming',
      'Chơi game & đa nhiệm',
      'Gaming & multitasking',
      'Hraní her a výkon',
      {
        performance: 40,
        display: 25,
        battery: 15,
        software: 5,
        design: 5,
        camera: 5,
        value: 5,
      }
    ),
    p('value', 'Đáng tiền nhất (P/P)', 'Value-first', 'Nejlepší cena / výkon', {
      value: 40,
      display: 15,
      performance: 15,
      battery: 15,
      software: 5,
      design: 5,
      camera: 5,
    }),
  ],
  laptops: [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('laptops')
    ),
    p(
      'office',
      'Văn phòng & di động',
      'Office & portability',
      'Kancelář a mobilita',
      {
        battery: 30,
        keyboard: 20,
        design: 20,
        display: 10,
        performance: 10,
        connectivity: 5,
        value: 5,
      }
    ),
    p(
      'creator',
      'Lập trình & đồ họa nặng',
      'Coding & creator',
      'Programování a grafika',
      {
        performance: 35,
        display: 25,
        connectivity: 10,
        keyboard: 10,
        design: 10,
        battery: 5,
        value: 5,
      }
    ),
    p(
      'gaming',
      'Gaming & hiệu năng',
      'Gaming & performance',
      'Hraní her a výkon',
      {
        performance: 45,
        display: 20,
        battery: 10,
        value: 10,
        keyboard: 5,
        design: 5,
        connectivity: 5,
      }
    ),
    p('value', 'Đáng tiền nhất (P/P)', 'Value-first', 'Nejlepší cena / výkon', {
      value: 40,
      performance: 20,
      battery: 15,
      display: 10,
      keyboard: 5,
      design: 5,
      connectivity: 5,
    }),
  ],
  smartwatches: [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('smartwatches')
    ),
    p('fitness', 'Thể thao & sức khỏe', 'Fitness & health', 'Sport a zdraví', {
      health: 45,
      battery: 25,
      design: 10,
      display: 10,
      apps: 5,
      value: 5,
    }),
    p(
      'endurance',
      'Pin dài ngày & đi phượt',
      'Multi-day endurance',
      'Vícedenní výdrž',
      {
        battery: 45,
        design: 20,
        health: 15,
        display: 10,
        apps: 5,
        value: 5,
      }
    ),
    p(
      'smart_daily',
      'Đeo hằng ngày & tiện ích',
      'Smart apps & daily wear',
      'Chytré funkce a nošení',
      {
        apps: 30,
        design: 25,
        display: 20,
        health: 10,
        battery: 10,
        value: 5,
      }
    ),
    p('value', 'Đáng tiền nhất (P/P)', 'Value-first', 'Nejlepší cena / výkon', {
      value: 40,
      health: 20,
      battery: 15,
      design: 10,
      apps: 10,
      display: 5,
    }),
  ],
  earbuds: [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('earbuds')
    ),
    p(
      'audiophile',
      'Nghe nhạc chuyên sâu',
      'Audiophile sound',
      'Audiofilský poslech',
      {
        sound: 50,
        comfort: 15,
        anc: 10,
        battery: 10,
        calls: 5,
        connectivity: 5,
        value: 5,
      }
    ),
    p(
      'commute_anc',
      'Đi làm & chống ồn ANC',
      'ANC & commute',
      'Cestování a ANC',
      {
        anc: 35,
        comfort: 25,
        battery: 15,
        sound: 10,
        calls: 5,
        connectivity: 5,
        value: 5,
      }
    ),
    p(
      'calls_work',
      'Họp online & đàm thoại',
      'Meetings & calls',
      'Schůzky a hovory',
      {
        calls: 40,
        comfort: 20,
        battery: 15,
        anc: 10,
        sound: 5,
        connectivity: 5,
        value: 5,
      }
    ),
    p('value', 'Đáng tiền nhất (P/P)', 'Value-first', 'Nejlepší cena / výkon', {
      value: 40,
      sound: 25,
      battery: 15,
      anc: 5,
      comfort: 5,
      calls: 5,
      connectivity: 5,
    }),
  ],
  services: [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('services')
    ),
  ],
  tvs: [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('tvs')
    ),
  ],
  'air-conditioners': [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('air-conditioners')
    ),
  ],
  refrigerators: [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('refrigerators')
    ),
  ],
  'washing-machines': [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('washing-machines')
    ),
  ],
  'air-purifiers': [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('air-purifiers')
    ),
  ],
  'bank-savings': [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('bank-savings')
    ),
  ],
  'internet-telecom': [
    p(
      'default',
      'Cân bằng mặc định',
      'Balanced default',
      'Vyvážený výchozí',
      defaultPresetWeights('internet-telecom')
    ),
  ],
  ...Object.fromEntries(
    [
      ...V3_RATING_CRITERIA_CATEGORIES_SET,
      ...V4_RATING_CRITERIA_CATEGORIES_SET,
      ...V5_RATING_CRITERIA_CATEGORIES_SET,
      ...V6_RATING_CRITERIA_CATEGORIES_SET,
      ...REAL_ESTATE_RATING_CRITERIA_CATEGORIES_SET,
      ...CHAIN_RATING_CRITERIA_CATEGORIES_SET,
      ...BANK_RATING_CRITERIA_CATEGORIES_SET,
      ...BANK_BRANCH_RATING_CRITERIA_CATEGORIES_SET,
      ...HOSTING_PROVIDER_RATING_CRITERIA_CATEGORIES_SET,
      ...TELECOM_PROVIDER_RATING_CRITERIA_CATEGORIES_SET,
      ...HOSPITAL_CLINIC_RATING_CRITERIA_CATEGORIES_SET,
      ...SCHOOL_RATING_CRITERIA_CATEGORIES_SET,
    ].map((slug) => [
      slug,
      [
        p(
          'default',
          'Cân bằng mặc định',
          'Balanced default',
          'Vyvážený výchozí',
          defaultPresetWeights(slug)
        ),
      ],
    ])
  ),
});

/**
 * Curated RTINGS-style use-case presets for a category (DOS/Rate#1864).
 * Unknown or null categories fall back to `smartphones`, matching `getRatingCriteria`.
 */
export function getRatingUseCasePresets(
  categorySlug: string | null | undefined
): readonly RatingUseCasePreset[] {
  const normalized = normalizeCategorySlug(categorySlug);
  return (
    ownCatalogValue(RATING_USE_CASE_PRESETS, normalized) ??
    RATING_USE_CASE_PRESETS.smartphones!
  );
}

export function getRatingUseCasePresetLabel(
  preset: Pick<RatingUseCasePreset, 'label'>,
  locale: string | null | undefined
): string {
  return getRatingCriterionLabel(preset, locale);
}
