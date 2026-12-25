import {
  MAX_VALID_VND_PRICE,
  UNKNOWN_VARIANT_KEY,
  isExplicitServiceModelKey,
  splitModelKey,
  type ProductSpecifications,
  type KeySpecs,
  type VariantSource,
} from '@repo/shared-data';
import {
  detectProductOrigin,
  mergeCustomFields,
  sanitizeCustomFields,
  type CustomFields,
  type ProductOrigin,
} from '@repo/shared-data/rules';
import { SELLER_CLAIM_RE } from './display-name-cleanup.js';
import { foldLookalikes } from './lookalike-fold.js';
import {
  extractConsumableAttributeCustomFields,
  extractMarketplaceAttributeCustomFields,
  originCountryFromMarketplaceValue,
} from './marketplace-attribute-custom-fields.js';
import type { ShopeeProduct } from './types.js';
import {
  namesCeramicCase,
  isMacbookProWithProChip,
  namesSamsungOtherWatchLine,
  HUAWEI_WATCH_5_BASE_SIZE,
  readHuaweiWatchVariant,
  macbookProDeviations,
  macbookProLine,
  namesTitaniumCaseBesideGps,
  namesTitaniumCase,
  LAPTOP_RAM_SIZES,
  macbookBaseRams,
  withLaptopRamSuffix,
  namesLaptopSkuCode,
  readLaptopRam,
  readSamsungWatchVariant,
} from './variant-attributes.js';

export {
  detectProductOrigin,
  extractConsumableAttributeCustomFields,
  extractMarketplaceAttributeCustomFields,
  originCountryFromMarketplaceValue,
  type ProductOrigin,
};

const WAVE_E_CUSTOM_FIELD_ALIASES: Readonly<Record<string, string>> = {
  btu: 'capacity_btu',
  cooling_ways: 'two_way',
  fridge_style: 'door_style',
  coverage_m2: 'room_area_m2',
  hepa_grade: 'filter_grades',
};

function canonicalWaveECustomFieldKey(key: string): string {
  return Object.hasOwn(WAVE_E_CUSTOM_FIELD_ALIASES, key) ? WAVE_E_CUSTOM_FIELD_ALIASES[key]! : key;
}

export const MAX_VALID_RAM_GB = 2048;
export const MAX_VALID_STORAGE_GB = 65536;
export const MAX_NORMALIZED_COLOR_LENGTH = 80;
export const MAX_NORMALIZED_COLOR_COUNT = 24;
export const MAX_NORMALIZED_IMAGE_URL_LENGTH = 2048;
export const MAX_NORMALIZED_IMAGE_COUNT = 50;
export const MAX_NORMALIZED_DESCRIPTION_LENGTH = 8000;

function stripControlChars(input: string): string {
  if (typeof input !== 'string') return '';
  return input.replace(/(?:(?![\t\r\n])\p{Cc})/gu, ' ');
}

function normalizeHttpAssetUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_NORMALIZED_IMAGE_URL_LENGTH || /[\s\p{Cc}]/u.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      !host.includes('.') ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..') ||
      host.startsWith('[') ||
      /^\d+(?:\.\d+){3}$/.test(host) ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export type CanonicalCategorySlug =
  | 'smartphones'
  | 'tablets'
  | 'laptops'
  | 'smartwatches'
  | 'earbuds'
  | 'tvs'
  | 'air-conditioners'
  | 'refrigerators'
  | 'washing-machines'
  | 'air-purifiers'
  | 'bank-savings'
  | 'internet-telecom'
  | 'supplements'
  | 'cosmetics'
  | 'mother-baby'
  | 'restaurants'
  | 'cafes'
  | 'hotels'
  | 'homestays'
  | 'dental-clinics'
  | 'gyms-fitness'
  | 'spas-aesthetics'
  | 'english-centers'
  | 'credit-cards'
  | 'monitors'
  | 'cameras'
  | 'vps-hosting'
  | 'real-estate-projects'
  | 'real-estate-developers'
  | 'real-estate-contractors'
  | 'property-management'
  | 'chains'
  | 'banks'
  | 'bank-branches'
  | 'hosting-providers'
  | 'telecom-providers'
  | 'hospitals-clinics'
  | 'schools';

export const CANONICAL_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'hospitals-clinics',
  'schools',
]);

export const WAVE_E1_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
]);

export const WAVE_E2_SERVICE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'bank-savings',
  'internet-telecom',
]);

/** Wave E5 Phase 2 service categories (DOS/Rate#1968): credit cards. */
export const WAVE_E5_SERVICE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'credit-cards',
]);

/** Wave E6 hardware product categories (DOS/Rate#1976): monitors and cameras. */
export const WAVE_E6_PRODUCT_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'monitors',
  'cameras',
]);

/** Wave E6 service categories (DOS/Rate#1976): VPS & hosting. */
export const WAVE_E6_SERVICE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'vps-hosting',
]);

/** Every category whose masters are `entity_type = 'service'` (Wave E2, E5, and E6). */
export const SERVICE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  ...WAVE_E2_SERVICE_CATEGORY_SLUGS,
  ...WAVE_E5_SERVICE_CATEGORY_SLUGS,
  ...WAVE_E6_SERVICE_CATEGORY_SLUGS,
]);

/**
 * Categories permitted to supply explicit service Item/Variant keys
 * (`vps-hosting`, `bank-savings`, `internet-telecom`, `credit-cards`) (DOS/Rate#2057).
 */
export const EXPLICIT_SERVICE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  ...SERVICE_CATEGORY_SLUGS,
]);

export const WAVE_E3_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'supplements',
  'cosmetics',
  'mother-baby',
]);

export const WAVE_E4_PLACE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
]);

/** Wave E5 local place categories (DOS/Rate#1937, #1968): dental clinics, gyms, spas, English centers. */
export const WAVE_E5_PLACE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
]);

/** Real Estate project place category (DOS/Rate#2082): `entity_type = 'place'`. */
export const REAL_ESTATE_PLACE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'real-estate-projects',
]);

/** Real Estate organization categories (DOS/Rate#2082): `entity_type = 'organization'`. */
export const REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
]);

/** Multi-branch chain brand organization category (DOS/Rate#2104): `entity_type = 'organization'`. */
export const CHAIN_ORGANIZATION_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'chains',
]);

/** Licensed bank and financial issuer organization category (DOS/Rate#2157): `entity_type = 'organization'`. */
export const BANK_ORGANIZATION_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'banks',
]);

/** Bank branches and transaction offices (DOS/Rate#2276): `entity_type = 'place'`. */
export const BANK_BRANCH_PLACE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'bank-branches',
]);

/** Hospitals & Clinics Place category (DOS/Rate#3139): `entity_type = 'place'`. */
export const HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'hospitals-clinics',
]);

/** Schools Place category (DOS/Rate#3139): `entity_type = 'place'`. */
export const SCHOOL_PLACE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set(['schools']);

/** Hosting & Cloud provider organization category (DOS/Rate#2382): `entity_type = 'organization'`. */
export const HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> =
  new Set(['hosting-providers']);

/** Telecom & ISP provider organization category (DOS/Rate#2382): `entity_type = 'organization'`. */
export const TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> =
  new Set(['telecom-providers']);

/** Every category whose masters are `entity_type = 'organization'`. */
export const ORGANIZATION_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  ...REAL_ESTATE_ORGANIZATION_CATEGORY_SLUGS,
  ...CHAIN_ORGANIZATION_CATEGORY_SLUGS,
  ...BANK_ORGANIZATION_CATEGORY_SLUGS,
  ...HOSTING_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
  ...TELECOM_PROVIDER_ORGANIZATION_CATEGORY_SLUGS,
]);

/** Every category whose masters are `entity_type = 'place'` (Wave E4, Wave E5, Real Estate projects, and bank branches). */
export const PLACE_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  ...WAVE_E4_PLACE_CATEGORY_SLUGS,
  ...WAVE_E5_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  ...HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  ...SCHOOL_PLACE_CATEGORY_SLUGS,
]);

/**
 * Categories permitted to supply explicit Item/Variant keys (services, Real Estate
 * projects/organizations, bank branches, hospitals/clinics, and schools) (DOS/Rate#2057, #2082, #2276, #3139).
 */
export const EXPLICIT_KEY_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  ...EXPLICIT_SERVICE_CATEGORY_SLUGS,
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  ...HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  ...SCHOOL_PLACE_CATEGORY_SLUGS,
  ...ORGANIZATION_CATEGORY_SLUGS,
]);

export const SIZELESS_CATEGORY_SLUGS: ReadonlySet<CanonicalCategorySlug> = new Set([
  'earbuds',
  ...WAVE_E1_CATEGORY_SLUGS,
  ...SERVICE_CATEGORY_SLUGS,
  ...WAVE_E3_CATEGORY_SLUGS,
  ...PLACE_CATEGORY_SLUGS,
  ...ORGANIZATION_CATEGORY_SLUGS,
  ...WAVE_E6_PRODUCT_CATEGORY_SLUGS,
]);

/** Panel and size words a monitor title may put between its series and its model code. */
const MONITOR_SPEC_SKIP_RE =
  /^(?:inch(?:es)?|ips|va|tn|fhd|full|hd|qhd|wqhd|uwqhd|dqhd|uhd|4k|2k|5k|6k|8k|\d+hz|\d+(?:[.,]\d+)?ms|hdr\d*|[248]k\d*hz|(?:fhd|qhd|uhd|hd)\d+hz|\d{3,4}p)$/iu;

export type ProductCondition = 'new' | 'like_new_99' | 'used' | 'refurbished';

export interface NormalizedProductCandidate {
  category_slug: CanonicalCategorySlug;
  entity_type?: 'product' | 'service' | 'place' | 'organization';
  metadata?: Record<string, unknown>;
  brand: string;
  model: string;
  variant_name: string;
  model_key: string;
  /**
   * Item fields (DOS/Rate#1151). `normalize()` always sets them; they are optional
   * so candidates built elsewhere stay valid, and the matcher derives the keys
   * from `model_key` when they are missing.
   * `item_key` = `brand:model`, the first two `model_key` segments.
   */
  item_key?: string;
  /** The literal third `model_key` segment: `256gb`, `1024gb`, `unknown`. */
  variant_key?: string;
  /** Item name and slug, never with a storage size. */
  item_name?: string;
  item_slug?: string;
  /**
   * The listing's variant is known: a stated or single-size storage, or a line
   * with no storage axis (earbuds). False only for "storage not stated".
   */
  variant_known?: boolean;
  /** How the variant was found; null when it is not known. */
  variant_source?: Extract<
    VariantSource,
    'title' | 'sku' | 'single_size' | 'single_variant'
  > | null;
  /** Numeric variant sort order (0..9999), when explicitly provided for service plans/tenors. */
  sort_order?: number | null;
  /** True when a valid `explicitModelKey` override set this candidate's Item/Variant keys. */
  explicit_service_key?: boolean;
  /** Explicit trimmed variant display name supplied by a trusted service crawler. */
  explicit_variant_name?: string;
  /** Explicit display name for the parent `rate.items` row supplied by a trusted service crawler. */
  explicit_item_name?: string;
  /**
   * False when the title gives no model segment, or sells an accessory for a device
   * (`isAccessoryTitle`, DOS/Rate#1505). The key then carries the
   * `unkeyed` placeholder model instead of an empty segment (`samsung::unknown`),
   * and the pipeline and matcher reject the candidate (UnkeyableProductTitleError).
   */
  keyable?: boolean;
  name: string;
  slug: string;
  storage_gb: number | null; // null = unparseable from the title; identity carries ':unknown'
  /**
   * A storage the title names that the model is not sold in (registry `storages_gb`). The
   * listing then keys as ':unknown'; a hint to a master of another size is a conflict
   * (DOS/Rate#1739). Absent otherwise.
   */
  unsold_storage_gb?: number;
  needs_review: boolean; // true when identity could not be confidently derived or listing is non-new (plan v7 §5.2, Audit C6)
  condition?: ProductCondition;
  /** The condition the sanitized title alone states; the ingest check reads it (DOS/Rate#1430). */
  title_condition?: ProductCondition;
  origin?: ProductOrigin;
  ram_gb: number | null;
  screen_size_inch: number | null;
  battery_mah: number | null;
  /** null = not known: no registry entry and no 5G in a phone or tablet title (DOS/Rate#1196). */
  has_5g: boolean | null;
  colors: string[];
  images: string[];
  specifications: ProductSpecifications;
  key_specs: KeySpecs;
  description?: string;
  is_benchmark_enriched?: boolean;
  spec_source?: 'benchmark_registry' | 'ai_unverified' | 'crawled_title';
  spec_enrichment_meta?: {
    provider: string;
    model: string;
    enriched_at: string;
  };
}

/** Model segment of a title that names no model (`keyable: false`). */
export const UNKEYED_MODEL_SEGMENT = 'unkeyed';

/**
 * A title with no model to key on (e.g. it would key as `samsung::unknown`). The
 * listing has no identity to match, so it is rejected before anything is written
 * (DOS/Rate#1151). `normalize()` itself never throws; it marks `keyable: false`.
 */
export class UnkeyableProductTitleError extends Error {
  readonly code = 'UNKEYABLE_PRODUCT_TITLE';
  constructor(title: string) {
    super(
      `Cannot key product title (no model segment): ${JSON.stringify(String(title ?? '').slice(0, 200))}`
    );
    this.name = 'UnkeyableProductTitleError';
  }
}

/**
 * A used, like-new or refurbished listing. `rate.products` stores no condition, so
 * linked to a master its lower price would become the new device's `min_price` and
 * feed the deal radar. The listing is rejected before anything is written until
 * condition is stored (DOS/Rate#1430).
 */
export class NonNewListingError extends Error {
  readonly code = 'NON_NEW_LISTING';
  readonly condition: Exclude<ProductCondition, 'new'>;

  constructor(title: unknown, condition: Exclude<ProductCondition, 'new'>) {
    super(
      `Cannot ingest a non-new listing (condition=${condition}): ${JSON.stringify(String(title ?? '').slice(0, 200))}`
    );
    this.name = 'NonNewListingError';
    this.condition = condition;
  }
}

/**
 * A trade-in offer for the buyer's old device, which says nothing about the listing's own:
 * a trade-in verb right before "(máy|điện thoại) cũ" ("thu mua máy cũ", "lên đời máy cũ",
 * "trợ giá máy cũ", "hỗ trợ đổi máy cũ"), or "cũ" right before "lên đời" or "đổi/lấy mới"
 * ("thu cũ đổi mới", "máy cũ lên đời"). A few filler words or an amount ("2 triệu") may sit
 * between verb and device, and a hyphen, colon or comma may separate the words. "Mới" is not
 * a trade-in when a number or a warranty term follows it ("đổi mới 99%", "đổi mới trong 30
 * ngày"), and a bare "hỗ trợ" is not a trade-in verb ("hỗ trợ máy cũ").
 */
const SEP = String.raw`[\s\-:,]*`;
const OLD_DEVICE = String.raw`(?:(?:máy|điện\s*thoại|đt)${SEP})?cũ`;
const TRADE_IN_FILLER = String.raw`(?:(?:từ|cho|mọi|các|bằng|khi|lại|giá\s*cao|\d+(?:[.,]\d+)?\s*(?:triệu|tr|k|đ))${SEP})*`;
const TRADE_IN_TO_NEW = String.raw`(?:lên${SEP}đời|(?:lấy|đổi|sang)${SEP}(?:(?:máy|điện\s*thoại)${SEP})?mới(?!\s*(?:\d|trong|sau|nếu|khi)))`;
const TRADE_IN_PHRASE = new RegExp(
  String.raw`(?:(?:hỗ\s*trợ${SEP})?(?:thu(?:\s*mua)?|đổi|lên${SEP}đời)|trợ\s*giá)${SEP}` +
    TRADE_IN_FILLER +
    OLD_DEVICE +
    String.raw`(?:${SEP}${TRADE_IN_TO_NEW})?` +
    '|' +
    OLD_DEVICE +
    SEP +
    TRADE_IN_TO_NEW,
  'gi'
);

/**
 * Defect or opened-box words of a variant name: a marketplace seller lists a returned or
 * damaged unit under the device's name and states it only on the variant ("Galaxy Buds3 Pro
 * - Quicksand White, mở ra có lỗi - chưa qua sử dụng"). "không có lỗi", "không bị lỗi" and a warranty
 * condition ("nếu có lỗi 1 đổi 1", "hoàn tiền nếu hàng lỗi") are a promise of a good unit, not a defect.
 */
const DEFECTIVE_VARIANT_NAME =
  /(?<!(?:không|nếu|khi|trường\s*hợp|hoặc|if)\s+)(?:có\s*lỗi|bị\s*lỗi|lỗi\s*khi\s*mở|hàng\s*lỗi|đã\s*mở\s*hộp)/iu;

/**
 * Condition of a listing from its variant names (DOS/Rate#3676). The title decides first
 * (`detectProductCondition`); a title with no condition word can still sell only returned or
 * defective units, named on every variant. A listing with one good variant stays 'new': the
 * defective variants are then a choice among several.
 */
export function detectVariantCondition(models: unknown): ProductCondition {
  if (!Array.isArray(models) || models.length === 0) return 'new';
  for (const model of models as unknown[]) {
    const name =
      typeof model === 'object' && model !== null ? (model as { name?: unknown }).name : undefined;
    if (typeof name !== 'string' || !DEFECTIVE_VARIANT_NAME.test(name)) return 'new';
  }
  return 'like_new_99';
}

/**
 * Wording of a unit whose warranty is already running (DOS/Rate#4818): "(kích t12)", "kích hoạt
 * tháng 12", "kích BH", "đã kích", "đã kích hoạt", "đã active". A title hit rejects the listing,
 * so the rule prefers a miss to a new device dropped: the title must name a phone, tablet, watch
 * or Apple device, and the clause around the phrase must not negate it ("chưa hề kích BH"),
 * offer it ("hỗ trợ kích BH", "tặng ... kích hoạt tháng 12") or say it of a licence or a SIM.
 */
const WORD_START = String.raw`(?<![\p{L}\p{N}])`;
const WORD_END = String.raw`(?![\p{L}\p{N}])`;
const MONTH = String.raw`(?:t\s*\.?|tháng)\s*(?:1[0-2]|0?[1-9])${WORD_END}`;
const WARRANTY = String.raw`(?:bh|bảo\s*hành)`;
const ACTIVATED_PHRASE = new RegExp(
  WORD_START +
    '(?:' +
    [
      String.raw`(?:k[íi]ch(?:\s*hoạt)?|(?<!(?:buds|watch|band|fit)\s*(?:\d+\s*)?)active)\s*(?:${WARRANTY}\s*)?(?:từ\s*)?${MONTH}`,
      String.raw`k[íi]ch\s*(?:hoạt\s*)?(?:${WARRANTY}\s*)?(?:1[0-2]|0?[1-9])/20\d\d${WORD_END}`,
      String.raw`k[íi]ch\s*${WARRANTY}${WORD_END}(?=\s*(?:$|[^\p{L}\p{N}\s]|(?:rồi|sẵn)${WORD_END}))`,
      String.raw`đã\s*(?:(?:được|bị)\s*)?(?:kích\s*hoạt|actived?|activated)${WORD_END}(?!\s*noise)`,
      String.raw`đã\s*(?:(?:được|bị)\s*)?kích(?=\s*(?:$|[^\p{L}\p{N}\s]|(?:online|sẵn)${WORD_END}))`,
    ].join('|') +
    ')',
  'giu'
);
const ACTIVATED_DEVICE = new RegExp(
  `${WORD_START}(?:điện\\s*thoại|smartphone|máy\\s*tính\\s*bảng|tablet|iphone|ipad|macbook|airpods|apple\\s*watch|galaxy|samsung\\s*(?:[samf]\\s?\\d{1,2}|note|tab|z\\s*(?:fold|flip))|motorola|iqoo|xperia|nothing\\s*phone|xiaomi|redmi|poco|oppo|vivo|realme|honor|oneplus|pixel|nokia|tecno|infinix)(?!\\p{L})`,
  'iu'
);
const NOT_ACTIVATED_BEFORE = new RegExp(
  `${WORD_START}(?:chưa|không|ko|k|chẳng|hỗ\\s*trợ|giúp|tự|sẽ|cần|cách|để|nếu|khi|có\\s*thể|tặng|kèm|nhận|mua|giảm|deal|ưu\\s*đãi|miễn\\s*phí|hướng\\s*dẫn|đăng\\s*ký|tem|qr|win(?:dows)?|office|bản\\s*quyền|(?<!(?:2|dual|hai)\\s*)e?sim)${WORD_END}`,
  'iu'
);
const NOT_ACTIVATED_AFTER = new RegExp(
  `${WORD_START}(?:win(?:dows)?|office|microsoft|bản\\s*quyền|key|e?sim|gói|data|tài\\s*khoản|cloud|nhận|tặng|ưu\\s*đãi)${WORD_END}`,
  'iu'
);
/** Only the full sentence counts in a description: return terms there also say "đã ACTIVE". */
const ACTIVATED_SENTENCE = new RegExp(
  String.raw`${WORD_START}đã\s*được\s*kích\s*hoạt\s*bảo\s*hành${WORD_END}`,
  'giu'
);
const NOT_ACTIVATED_SENTENCE_BEFORE = new RegExp(
  `${WORD_START}(?:chưa|không|nếu|khi|có\\s*thể|hoặc|trường\\s*hợp|đổi|trả|hoàn|với|cho|những|các|mọi)${WORD_END}`,
  'iu'
);
const NOT_ACTIVATED_SENTENCE_AFTER = new RegExp(
  `${WORD_START}(?:không|miễn|chưa)${WORD_END}`,
  'iu'
);
/** The reward of an activation offer, in the clause after it: "kích hoạt tháng 12 - Nhận quà". */
const REWARD_NEXT = /^[\s\-)\]}]*(?:nhận|tặng)(?!\p{L})/iu;
const CLAUSE_BREAK = /[,.;:|()[\]{}+!\n]|\s-\s/u;
/** A policy heading ("Không áp dụng đổi trả:") governs the bullet under it. */
const DESCRIPTION_LEAD_BREAK = /[,.;|()[\]{}+!]/u;
const CLAUSE_WINDOW = 80;

/** True when `phrase` occurs in a clause that neither `before` nor `after` disarms. */
function statesActivated(
  text: string,
  phrase: RegExp,
  before: RegExp,
  after: RegExp,
  leadBreak = CLAUSE_BREAK
): boolean {
  for (const match of text.matchAll(phrase)) {
    const end = match.index + match[0].length;
    const lead = text.slice(Math.max(0, match.index - CLAUSE_WINDOW), match.index);
    const tail = text.slice(end, end + CLAUSE_WINDOW);
    const clauseLead = lead.split(leadBreak).at(-1) ?? '';
    const clauseTail = tail.split(CLAUSE_BREAK)[0] ?? '';
    // "Chưa qua sử dụng" describes the unit's use, not its warranty.
    const ownLead = clauseLead.replace(/chưa\s*(?:qua\s*)?sử\s*dụng/giu, ' ');
    if (!before.test(ownLead) && !after.test(clauseTail) && !REWARD_NEXT.test(tail)) return true;
  }
  return false;
}

function isActivatedTitle(title: string): boolean {
  const text = title.normalize('NFC');
  return (
    ACTIVATED_DEVICE.test(text) &&
    statesActivated(text, ACTIVATED_PHRASE, NOT_ACTIVATED_BEFORE, NOT_ACTIVATED_AFTER)
  );
}

function isActivatedDescription(description: string): boolean {
  return statesActivated(
    description.normalize('NFC'),
    ACTIVATED_SENTENCE,
    NOT_ACTIVATED_SENTENCE_BEFORE,
    NOT_ACTIVATED_SENTENCE_AFTER,
    DESCRIPTION_LEAD_BREAK
  );
}

/**
 * Detect listing physical condition from product title and optional description (Audit C6).
 * Strips promotional trade-in phrases ("thu cũ đổi mới", "thu máy cũ lên đời") before matching
 * so new retail listings offering trade-in programs are not misclassified as used devices; a
 * non-new listing is rejected at ingest (DOS/Rate#1430).
 */
export function detectProductCondition(title: string, description?: string): ProductCondition {
  const safeTitle = typeof title === 'string' ? title : '';
  const safeDesc = typeof description === 'string' ? description : '';
  const cleanTitle = safeTitle.replace(TRADE_IN_PHRASE, ' ');
  const cleanDesc = safeDesc.replace(TRADE_IN_PHRASE, ' ');

  const checkSource = (text: string): ProductCondition | null => {
    if (
      /(?:\brefurbished\b|tân\s*trang|hàng\s*đổi\s*bảo\s*hành|trả\s*bảo\s*hành|\bcpo\b|certified\s*pre-?owned)/i.test(
        text
      )
    ) {
      return 'refurbished';
    }
    if (
      /(?:\blike\s*new\b|\blikenew\b|mới\s*9[5-9]%|đẹp\s*9[5-9]%|zin\s*9[5-9]%|(?:máy|ngoại\s*hình|hình\s*thức|keng|pin)\s*9[5-9]%|siêu\s*lướt|hàng\s*lướt|máy\s*lướt|hàng\s*trưng\s*bày|máy\s*trưng\s*bày|\bopen\s*box\b|đã\s*kích\s*hoạt\s*bảo\s*hành)/i.test(
        text
      )
    ) {
      return 'like_new_99';
    }
    if (
      /(?:máy\s*cũ|hàng\s*cũ|điện\s*thoại\s*cũ|đã\s*qua\s*sử\s*dụng|\bsecond\s*hand\b|\b2nd\s*hand\b|thanh\s*lý\s*máy\s*cũ|máy\s*trần\s*cũ)/i.test(
        text
      )
    ) {
      return 'used';
    }
    return null;
  };

  const fromTitle = checkSource(cleanTitle);
  if (fromTitle) return fromTitle;
  if (isActivatedTitle(cleanTitle)) return 'like_new_99';

  const explicitlyNewInTitle =
    /(?:mới\s*100%|nguyên\s*seal|fullbox\s*nguyên\s*seal|chưa\s*active|chưa\s*kích\s*hoạt)/i.test(
      cleanTitle
    );
  if (!explicitlyNewInTitle && cleanDesc) {
    const fromDesc = checkSource(cleanDesc);
    if (fromDesc) return fromDesc;
    if (isActivatedDescription(cleanDesc)) return 'like_new_99';
  }

  return 'new';
}

/** Apple apps and services a device can support or run. */
const APPLE_SERVICE = String.raw`apple\s?(?:tv\+?|music|airplay\s?\d?|home(?:kit)?|arcade)|airplay\s?\d?|homekit|siri`;
/** Ends a service name: "TV+" keeps its "+", which would otherwise read as a Plus model. */
const SERVICE_END = String.raw`(?![a-z0-9+])`;
/** "hỗ trợ Apple TV", "tích hợp: AirPlay 2", "có ứng dụng Apple TV", "works with Siri". */
const SERVICE_MENTION_RE = new RegExp(
  String.raw`\b(?:hỗ trợ|tích hợp|có sẵn|cài sẵn|ứng dụng|app|kết nối|tương thích(?: với)?|supports?|works with|compatible with):? (?:(?:ứng dụng|app) )?(?:${APPLE_SERVICE})${SERVICE_END}`,
  'gi'
);
/**
 * A television of another brand: an "Apple TV" in it is the app, never the Apple TV box
 * ("Apple TV 4K - Smart TV Box" names no other brand and stays the box).
 */
const TELEVISION_TITLE_RE = /\btivi\b|\b(?:smart|google|android|qled|oled) ?tv\b/i;
const TELEVISION_BRAND_RE =
  /\b(?:samsung|lg|sony|tcl|xiaomi|casper|panasonic|sharp|toshiba|philips|hisense|coocaa|aqua|skyworth|i?ffalcon|asanzo|nanoco)\b/i;
const APPLE_SERVICE_RE = new RegExp(String.raw`\b(?:${APPLE_SERVICE})${SERVICE_END}`, 'gi');

/**
 * Drops the apps and services a title says the product supports, so they set no brand or
 * model: "Smart Tivi Samsung 55 inch hỗ trợ Apple TV" is a Samsung, not an Apple TV
 * (DOS/Rate#1195). `title` has single spaces.
 */
function stripServiceMentions(title: string): string {
  const stripped = title.replace(SERVICE_MENTION_RE, ' ');
  const otherBrandTv = TELEVISION_TITLE_RE.test(stripped) && TELEVISION_BRAND_RE.test(stripped);
  return (otherBrandTv ? stripped.replace(APPLE_SERVICE_RE, ' ') : stripped)
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** Apple product families, for a title whose line no Apple pattern matched (DOS/Rate#817). */
const APPLE_FAMILIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/iphone/i, 'iPhone'],
  [/ipad/i, 'iPad'],
  [/macbook/i, 'MacBook'],
  [/\bwatch\b/i, 'Watch'],
  [/airpods/i, 'AirPods'],
  // Lines with no pattern of their own; on a tie the first listed wins (DOS/Rate#819).
  [/apple\s*tv\s*4k/i, 'TV 4K'],
  [/apple\s*tv/i, 'TV'],
  [/vision\s*pro/i, 'Vision Pro'],
  [/mac\s*mini/i, 'Mac mini'],
  [/mac\s*studio/i, 'Mac Studio'],
  [/\bimac\b/i, 'iMac'],
  [/homepod\s*mini/i, 'HomePod mini'],
  [/homepod/i, 'HomePod'],
  // An Apple Pencil is never the iPhone a title with no line falls back to; a stylus that
  // only says "Pencil" is not Apple's (DOS/Rate#1194).
  [/apple\s*pencil/i, 'Pencil'],
];

/**
 * The product's own part of a title, before a gift or bundle after it: "HomePod mini" in
 * "HomePod mini tặng dây Apple Watch Series 10", "MacBook Air M3" in "MacBook Air M3 +
 * Apple Watch" and "HomePod mini +Apple Watch", "HomePod mini (Tặng dây Apple Watch)". A
 * marker that opens the title
 * ("Tặng ốp - Apple Watch", "[Tặng ốp] Apple Watch") leaves it whole; one after only a
 * word ("Quà tặng Apple Watch") leaves a part that names no product. Composed
 * form, so "tặng" is found in a decomposed (NFD) title too (DOS/Rate#1407).
 */
function ownProductPart(title: string): string {
  const composed = title.normalize('NFC');
  // A bracketed promo that opens the title is dropped when the product follows it: "[Sạc
  // Apple Watch tặng kèm] AirPods Pro 2" is the AirPods and "[Samsung tặng tai nghe]
  // Galaxy Tab S9" the tablet, but "(AirPods Pro 2 tặng dây Apple Watch) Chính hãng" names
  // the product inside the brackets (DOS/Rate#1407, #1422).
  const block = /^\s*(?:\[[^\]]*\]|\([^)]*\)|【[^】]*】)/u.exec(composed)?.[0].length ?? 0;
  // Only the part right after the brackets counts, before its own gift: "[iPhone 16 256GB]
  // Điện thoại tặng tai nghe" keeps the brackets, which name the product.
  const rest = composed.slice(block);
  const restCut = rest.search(GIFT_CUT);
  const body =
    block > 0 && namesProduct(restCut > 0 ? rest.slice(0, restCut) : rest) ? rest : composed;
  const at = body.search(GIFT_CUT);
  if (at > 0) {
    // "AirPods 4 tặng kèm khi mua iPhone 16 Pro Max" sells what follows "khi mua"; "tặng
    // kèm khi mua online: tai nghe" names no product right there and cuts as usual
    // (DOS/Rate#1422).
    const buying = /^(?:(?:tặng|kèm)\s*)*(?:khi|lúc)\s+mua\s+/iu.exec(body.slice(at));
    const sold = buying ? body.slice(at + buying[0].length) : '';
    const soldName = sold.replace(/^(?:apple|điện thoại|máy)\s+/iu, '');
    if (
      soldName &&
      (APPLE_FAMILIES.some(([family]) => soldName.search(family) === 0) ||
        soldName.search(PHONE_BRAND_RE) === 0)
    )
      return sold;
  }
  return at > 0 ? body.slice(0, at) : body;
}

/** A gift or bundle marker, also without diacritics, as a whole word (DOS/Rate#3574). */
const GIFT_SIZE_MARKER = String.raw`(?:t[aặ]ng|k[eè]m|qu[aà]|free|combo\s+k[eè]m|\+\s*ph[uụ]\s*ki[eệ]n)`;
/**
 * A gifted storage item: a memory card, USB stick or cloud allowance. Not "SSD", "HDD" or "ổ
 * cứng" (a refurbished laptop's "kèm SSD 512GB" is its own disk) and not a bare "data" or "cloud".
 */
const GIFT_STORAGE_ITEM = String.raw`(?:th[eẻ]\s*nh[oớ]|th[eẻ]\s*(?:sd|tf)|micro\s*sd|sd\s*card|tf\s*card|memory\s*card|usb|flash\s*drive|google\s*(?:one|drive)|icloud|onedrive|dropbox)`;
const GIFT_STORAGE_SIZE = String.raw`\d+(?:[.,]\d+)?\s*(?:TB|GB|G|T)(?![\p{L}\d])`;
/** "Tặng thẻ nhớ 64G", "kèm USB 32GB", "Quà tặng ổ cứng 1TB": the item, then its size. */
const GIFT_ITEM_THEN_SIZE_RE = new RegExp(
  String.raw`(?<![\p{L}\d])${GIFT_SIZE_MARKER}(?:\s+[\p{L}-]+){0,3}?\s+${GIFT_STORAGE_ITEM}(?![\p{L}\d])(?:\s+(?:dung\s*l[uượ]+ng|[23]\.\d))?\s*${GIFT_STORAGE_SIZE}`,
  'giu'
);
/** "Tặng 100GB Google One", "kèm 64G thẻ nhớ": the size, then the item. */
const GIFT_SIZE_THEN_ITEM_RE = new RegExp(
  String.raw`(?<![\p{L}\d])${GIFT_SIZE_MARKER}(?:\s+[\p{L}-]+){0,2}?\s*${GIFT_STORAGE_SIZE}\s*${GIFT_STORAGE_ITEM}(?![\p{L}\d])`,
  'giu'
);

/**
 * The title as the storage scan reads it: the size of a gifted or bundled storage item is not the
 * product's own ("Xiaomi Redmi Note 14 Tặng thẻ nhớ 64G", "iPhone 15 Pro Max 256GB kèm USB 32G",
 * "tặng 100GB Google One"). Only the gift clause is blanked, so a size the title states elsewhere,
 * also after a gift ("Xiaomi 15T tặng ốp lưng 256GB"), still counts. Length is kept (blanks, not
 * cuts) so token positions stay valid (DOS/Rate#3574).
 */
const GLUED_AIRPODS_4_ANC_RE = /(?<![\p{L}\d])air\s{0,2}pods?\s{0,2}4[\s-]{0,3}anc(?![\p{L}\d])/giu;
const GLUED_AIRPODS_4_RE = /(?<![\p{L}\d])air\s{0,2}pods?\s{0,2}4(?![\p{L}\d])/giu;

function normalizeAirpods4Spelling(text: string): string {
  return text
    .replace(GLUED_AIRPODS_4_ANC_RE, 'AirPods 4 ANC')
    .replace(GLUED_AIRPODS_4_RE, 'AirPods 4');
}

const LEADING_PROMO_SIM_PREFIX_RE =
  /^\s{0,4}(?:(?:qu[aà]\s{1,2})?(?:tặng|tang)(?:\s{1,2}(?:kèm|kem))?|kèm|kem|ưu\s{0,2}đãi|uu\s{0,2}dai|khuyến\s{0,2}mãi|khuyen\s{0,2}mai|km)\s{1,3}(?:[^\s|()[\]:-]{1,24}\s{1,3}){0,4}?(?:e-?sim|sim|data|gói\s{0,2}cước|goi\s{0,2}cuoc)\b[^-|:\n]{0,48}(?:[-|:]{1,3}|\s{1,3}\/)\s{0,4}/iu;
const LEADING_NON_PRODUCT_BRACKETS_RE =
  /^\s{0,4}(?:(?:\[[^[\]]{0,48}\]|\([^()]{0,48}\)|【[^】]{0,48}】)\s{0,4}){1,3}/u;

function stripLeadingPromoSimPrefix(text: string): string {
  const direct = LEADING_PROMO_SIM_PREFIX_RE.exec(text);
  if (direct) {
    const rest = text.slice(direct[0].length).trim();
    return rest && namesDevice(rest) ? rest : text;
  }
  const leadBrackets = LEADING_NON_PRODUCT_BRACKETS_RE.exec(text);
  if (!leadBrackets || namesProduct(leadBrackets[0])) return text;
  const afterBrackets = text.slice(leadBrackets[0].length);
  const match = LEADING_PROMO_SIM_PREFIX_RE.exec(afterBrackets);
  if (!match) return text;
  const rest = afterBrackets.slice(match[0].length).trim();
  return rest && namesDevice(rest) ? `${leadBrackets[0]}${rest}` : text;
}

function blankLeadingPromoSimPrefix(text: string): string {
  const blank = (whole: string): string => ' '.repeat(whole.length);
  const direct = LEADING_PROMO_SIM_PREFIX_RE.exec(text);
  if (direct && namesDevice(text.slice(direct[0].length).trim())) {
    return blank(direct[0]) + text.slice(direct[0].length);
  }
  const leadBrackets = LEADING_NON_PRODUCT_BRACKETS_RE.exec(text);
  if (!leadBrackets || namesProduct(leadBrackets[0])) return text;
  const afterBrackets = text.slice(leadBrackets[0].length);
  const match = LEADING_PROMO_SIM_PREFIX_RE.exec(afterBrackets);
  if (!match || !namesDevice(afterBrackets.slice(match[0].length).trim())) return text;
  return leadBrackets[0] + blank(match[0]) + afterBrackets.slice(match[0].length);
}

/** Categories with a storage axis where a bare `512G` / `1T` names the size (DOS/Rate#3495, #3574). */
const BARE_SIZE_MODEL_CATEGORIES: ReadonlySet<string> = new Set([
  'smartphones',
  'tablets',
  'laptops',
]);
const BARE_SIZE_MODEL_STOP_RE = /^(?:(?:8|12|16|24|32|48|64|128|256|512)G|[12]T)(?![\p{L}\d])/iu;

const PROMO_SIM_BRACKET_RE = /\[[^[\]]{0,160}\]|\([^()]{0,160}\)|【[^】]{0,160}】/gu;
const PROMO_GIFT_MARKER_IN_BRACKET_RE =
  /(?<![\p{L}\d])(?:tặng|tang|kèm|kem|ưu\s{0,2}đãi|uu\s{0,2}dai|quà|qua(?:\s{1,2}tang)?|khuyến\s{0,2}mãi|khuyen\s{0,2}mai|km|voucher|free|miễn\s{0,2}phí|mien\s{0,2}phi)(?![\p{L}\d])/iu;
const PROMO_SIM_OR_DATA_TOKEN_RE = /(?<![\p{L}\d])(?:e-?sim|sim|data|gói|goi)(?![\p{L}\d])/iu;
const PROMO_TELECOM_PLAN_IN_BRACKET_RE =
  /(?<![\p{L}\d])(?:gói\s{0,2}cước|goi\s{0,2}cuoc)(?![\p{L}\d])/iu;
const PROMO_SIM_CARRIER_SRC =
  '(?:viettel|vinaphone|vina|mobifone|mobi|vietnamobile|local|wintel|reddi|fpt|itel|gmobile)';
const PROMO_SIM_DATA_ALLOWANCE_SRC = String.raw`\d{1,4}(?:[.,]\d{1,2})?\s{0,2}(?:(?:gb|mb|tb)(?:\s{0,2}/\s{0,2}(?:ngày|ngay|tháng|thang|năm|nam|day|month|d|m|\d{1,3}\s{0,2}(?:ngày|ngay|d)))?|g\s{0,2}/\s{0,2}(?:ngày|ngay|tháng|thang|day|month))`;
const PROMO_SIM_OFFER_TOKEN_SRC = String.raw`(?:${PROMO_SIM_CARRIER_SRC}|${PROMO_SIM_DATA_ALLOWANCE_SRC}|data|free|miễn\s{0,2}phí|mien\s{0,2}phi|không\s{0,2}giới\s{0,2}hạn|khong\s{0,2}gioi\s{0,2}han|unlimited|trọn\s{0,2}gói|tron\s{0,2}goi|4g/5g|5g/4g|du\s{0,2}lịch|du\s{0,2}lich|quốc\s{0,2}tế|quoc\s{0,2}te|siêu\s{0,2}tốc|sieu\s{0,2}toc|tốc\s{0,2}độ\s{0,2}cao|toc\s{0,2}do\s{0,2}cao|nghe\s{0,2}gọi|nghe\s{0,2}goi|\d{1,2}\s{0,2}(?:tháng|thang|năm|nam)|(?:1[0-2]|[1-9])t)`;
const STANDALONE_PROMO_SIM_BRACKET_RE = new RegExp(
  String.raw`^[([【]\s{0,4}(?:` +
    String.raw`(?:${PROMO_SIM_CARRIER_SRC}\s{1,2})?(?:(?:thẻ|the)\s{1,2})?(?:e-?sim|sim)(?:` +
    String.raw`(?:\s{1,2}(?:4g|vật\s{0,2}lý|vat\s{0,2}ly))?\s{1,2}5\s?g|` +
    String.raw`(?:(?:[\s+-]{1,3}|,\s{0,2})(?:4g|vật\s{0,2}lý|vat\s{0,2}ly))?(?:(?:[\s+-]{1,3}|,\s{0,2})${PROMO_SIM_OFFER_TOKEN_SRC}){1,6}(?:(?:[\s+-]{1,3}|,\s{0,2})5\s?g)?` +
    String.raw`)|` +
    String.raw`data\s{1,2}5\s?g|` +
    String.raw`5\s?g\s{1,2}(?:data\s{1,2}(?:e-?sim|sim)|(?:e-?sim|sim)\s{1,2}(?:card|data|${PROMO_SIM_CARRIER_SRC}|${PROMO_SIM_DATA_ALLOWANCE_SRC}))` +
    String.raw`)(?![\p{L}\d])[^[\]()【】]{0,120}[)\]】]$`,
  'iu'
);

function isPromoSimBracket(bracket: string): boolean {
  if (PROMO_TELECOM_PLAN_IN_BRACKET_RE.test(bracket)) return true;
  if (PROMO_GIFT_MARKER_IN_BRACKET_RE.test(bracket) && PROMO_SIM_OR_DATA_TOKEN_RE.test(bracket)) {
    return true;
  }
  return STANDALONE_PROMO_SIM_BRACKET_RE.test(bracket);
}

function withoutGiftSizes(title: string): string {
  const blank = (whole: string): string => ' '.repeat(whole.length);
  return blankLeadingPromoSimPrefix(title)
    .replace(PROMO_SIM_BRACKET_RE, bracket =>
      isPromoSimBracket(bracket) ? blank(bracket) : bracket
    )
    .replace(GIFT_ITEM_THEN_SIZE_RE, blank)
    .replace(GIFT_SIZE_THEN_ITEM_RE, blank);
}

const SIM_5G_PHRASE_RE = new RegExp(
  String.raw`(?<![\p{L}\d])(?:${PROMO_SIM_CARRIER_SRC}\s{1,2})?(?:e-?sim|sim)(?:(?:\s{1,2}(?:vật\s{0,2}lý|vat\s{0,2}ly|4g))?(?:\s{1,2}${PROMO_SIM_OFFER_TOKEN_SRC}){1,5}\s{1,2}|\s{0,2})5\s?g(?![\p{L}\d])`,
  'giu'
);
const TRAILING_GIFT_SIM_TRIGGER_RE =
  /(?<![\p{L}\d])(?:tang|tặng|kem|kèm|uu\s{0,2}dai|ưu\s{0,2}đãi|khuyến\s{0,2}mãi|khuyen\s{0,2}mai|km)\s{1,3}(?:[^\s|()[\]]{1,24}\s{1,3}){0,4}?(?:sim|e-?sim|data|goi|gói)\b/iu;

const DUAL_SIM_PLUS_ESIM_SPEC_RE =
  /(\bsim(?:\s{1,2}(?:vật\s{0,2}lý|vat\s{0,2}ly))?)\s?\+\s?(e-?sim\b(?!\s{1,2}5\s?g\b))/giu;

/**
 * True when a listing title indicates 5G on the device itself rather than in a
 * bundled SIM/promo clause (`tặng sim 5G`, `tang sim 5G`, `[Sim 5G]`, `(Sim 5G)`,
 * `[Ưu đãi SIM 5G]`) while preserving device connectivity spec parentheticals
 * such as `(5G, 2 SIM)`, `(2 SIM, 5G)`, `(5G / 2 SIM)`, and `(Dual SIM, 5G)`.
 */
export function hasOwnProduct5gToken(title: string): boolean {
  const leadStripped = stripLeadingPromoSimPrefix(title.normalize('NFC')).replace(
    DUAL_SIM_PLUS_ESIM_SPEC_RE,
    '$1 & $2'
  );
  const own = stripLeadingPromoSimPrefix(ownProductPart(leadStripped).normalize('NFC'));
  const withoutPromoBrackets = stripLeadingPromoSimPrefix(
    own.replace(PROMO_SIM_BRACKET_RE, bracket => (isPromoSimBracket(bracket) ? ' ' : bracket))
  );
  let withoutTrailingGiftSim = withoutPromoBrackets;
  const trailingGiftSim = TRAILING_GIFT_SIM_TRIGGER_RE.exec(withoutTrailingGiftSim);
  if (trailingGiftSim && trailingGiftSim.index > 0) {
    withoutTrailingGiftSim = withoutTrailingGiftSim.slice(0, trailingGiftSim.index);
  }
  const cleaned = withoutTrailingGiftSim
    .replace(SIM_5G_PHRASE_RE, (match, offset: number, str: string) => {
      const before = str.slice(Math.max(0, offset - 16), offset);
      return /(?:^|[^\p{L}\d])(?:[12]|hai|dual|nano|micro|multi)\s{1,3}$/iu.test(before)
        ? match
        : ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
  if (!/\b5\s?g\b/i.test(cleaned)) return false;
  if (/\b4\s?g\b/i.test(cleaned) && !/\b(?:4\s?g\/5\s?g|5\s?g\/4\s?g)\b/i.test(cleaned)) {
    return false;
  }
  return true;
}

const SAMSUNG_TAB_S10_FE_OWN_RE = /galaxy\s*tab\s*s10\s*fe(?![\p{L}\d+])(?!\s*(?:\+|plus))/iu;
const SAMSUNG_TAB_S10_FE_5G_SKU_RE = /(?<![\p{L}\d])(?:sm-?)?x526[a-z0-9]*(?![\p{L}\d])/iu;

export type SamsungTabS10FeVariant = 'wifi' | '5g';

/**
 * Classifies a Samsung Galaxy Tab S10 FE title into `'5g'` vs `'wifi'` (excluding Tab S10 FE+ /
 * Plus and bundled titles where Tab S10 FE appears only as a gift after `+` / `tặng` / `kèm`).
 * Shared between ProductNormalizer and Tier 2 fuzzy-match conflict detection
 * (DOS/Rate-Services#1782).
 */
export function resolveSamsungTabS10FeVariant(title: string): SamsungTabS10FeVariant | null {
  // Normalize glued `FE+` before `ownProductPart` so `GIFT_CUT`'s ` ?\+ ` never truncates
  // `Tab S10 FE+ <rest>` into `Tab S10 FE` (keeping spaced `FE + <gift>` bundles intact).
  const normalized = title.normalize('NFC').replace(/(galaxy\s*tab\s*s10\s*fe)\+/giu, '$1 Plus');
  const own = ownProductPart(normalized);
  if (!SAMSUNG_TAB_S10_FE_OWN_RE.test(own)) return null;
  if (hasOwnProduct5gToken(normalized) || SAMSUNG_TAB_S10_FE_5G_SKU_RE.test(own)) {
    return '5g';
  }
  return 'wifi';
}

const REDMI_PAD_2_OWN_RE = /redmi\s*pad\s*2(?![\p{L}\d.])(?!\s*(?:pro|se)(?![\p{L}\d]))/iu;
const REDMI_PAD_2_COMPACT_97_RE = /(?<![\p{L}\d])9[.,]7(?![\d])/u;
const REDMI_PAD_2_SPACED_RAM_ROM_PLUS_RE =
  /(?<![\p{L}\d])([46](?:\s{0,2}gb?)?)\s{0,3}\+\s{0,3}(\d{2,4}(?:\s{0,2}gb?)?)(?![\p{L}\d])/giu;
const STANDALONE_SIM_4G_BRACKET_RE =
  /[([【]\s*(?:(?:thẻ|the)\s+)?(?:e-?sim|sim)(?:\s+(?:4g|5g|data|viettel|vina(?:phone)?|mobi(?:fone)?)){1,3}\s*[)\]】]/giu;
const REDMI_PAD_2_RAM_4G_RE = /(?<![\p{L}\d])(?:ram\s*[:=-]?\s*4\s*g|4\s*g\s*ram)(?![\p{L}\d])/giu;
const REDMI_PAD_2_CELLULAR_4G_RE =
  /(?<![\p{L}\d])(?:4g(?!(?:\s*[/+]\s*|-)\d{2,4}(?:\s*gb?)?(?![\p{L}\d]))|lte)(?![\p{L}\d])/iu;
const REDMI_PAD_2_FIRST_RAM_RE =
  /(?<![\p{L}\d])(?:([468])\s*gb|ram\s*[:=-]?\s*([468])\s*gb?|([468])\s*gb?\s*ram|([468])\s*g?(?:\s*[/+]\s*|-)128(?:\s*gb?)?)(?![\p{L}\d])/iu;

export type RedmiPad2Variant = '4g' | 'wifi-6gb' | 'base';

/**
 * Classifies an 11-inch Xiaomi Redmi Pad 2 title into `'4g'`, `'wifi-6gb'`, or `'base'`
 * (excluding Redmi Pad 2 Pro / SE / 9.7" compact models, bundled gifts, promo SIM clauses, and
 * `4G/128GB` / `RAM 4G` memory shorthand). Shared between ProductNormalizer and Tier 2
 * fuzzy-match conflict detection (DOS/Rate-Services#1782).
 */
export function resolveRedmiPad2Variant(title: string): RedmiPad2Variant | null {
  // Normalize spaced RAM + ROM pairs (`4G + 128GB`, `6 + 128GB`) before `ownProductPart` so
  // `GIFT_CUT`'s ` ?\+ ` never splits the memory shorthand into a trailing `4G` or bare `6`.
  const normalized = title.normalize('NFC').replace(REDMI_PAD_2_SPACED_RAM_ROM_PLUS_RE, '$1/$2');
  const own = ownProductPart(normalized);
  if (!REDMI_PAD_2_OWN_RE.test(own) || REDMI_PAD_2_COMPACT_97_RE.test(own)) return null;
  const base = stripLeadingPromoSimPrefix(own)
    .replace(PROMO_SIM_BRACKET_RE, bracket => (isPromoSimBracket(bracket) ? ' ' : bracket))
    .replace(STANDALONE_SIM_4G_BRACKET_RE, ' ');
  const giftSim = TRAILING_GIFT_SIM_TRIGGER_RE.exec(base);
  const cleaned = (giftSim && giftSim.index > 0 ? base.slice(0, giftSim.index) : base).replace(
    REDMI_PAD_2_RAM_4G_RE,
    ' 4GB '
  );
  if (REDMI_PAD_2_CELLULAR_4G_RE.test(cleaned)) {
    return '4g';
  }
  const firstRam = REDMI_PAD_2_FIRST_RAM_RE.exec(cleaned);
  if ((firstRam?.[1] ?? firstRam?.[2] ?? firstRam?.[3] ?? firstRam?.[4]) === '6') {
    return 'wifi-6gb';
  }
  return 'base';
}

/** True when the text names a product: an Apple family, a phone brand or a category. */
function namesProduct(text: string): boolean {
  return (
    APPLE_FAMILIES.some(([family]) => family.test(text)) ||
    PHONE_BRAND_RE.test(text) ||
    categorySlugOf(text.toLowerCase()) !== null
  );
}

/**
 * Phone brands: an own part that names one and no category of its own keeps the phone
 * default, so "Samsung Galaxy S25 tặng tai nghe Galaxy Buds 3" is not earbuds
 * (DOS/Rate#1422). A line of these brands with a category pattern ("Galaxy Watch",
 * "Galaxy Buds", "Galaxy Tab") matches it first; one with none ("Redmi Watch", "Galaxy
 * Book") falls to the phone default, as it does with no gift.
 */
const PHONE_BRAND_RE =
  /\b(?:samsung|galaxy|xiaomi|redmi|poco|oppo|vivo(?!\s*book)|realme|pixel|oneplus|honor|iqoo|xperia|nokia|motorola|tecno|infinix|nothing\s*(?:-\s*)?phone|cmf\s*phone)\b/i;

/**
 * A Huawei phone line (P, Nova, Mate, Pura, Y, Enjoy). Huawei is not in PHONE_BRAND_RE, which stays
 * narrow because Huawei also makes watches, bands, tablets and earbuds, but a title whose own part
 * is one of these phones keeps the phone default when its gift is a Huawei Band or Watch (#3102).
 */
const HUAWEI_PHONE_RE =
  /\bhuawei[\s-]{0,2}(?:p[\s-]{0,2}(?:\d|smart|pro)|nova|mate\s{0,2}(?:\d|x|s(?![a-z]))|pura|enjoy|y\d|g\d|gr\d|pocket|ascend)/i;

/**
 * A Huawei phone title that leaves the brand out and opens with the model ("Mate X5 tặng Huawei
 * Band 9", "P60 Pro tặng Huawei Band 9", "Điện thoại Nova 12"). Only the start of the own part
 * counts, and only in a title that also says "huawei" (its gift is a Huawei Band or Watch), so a bare
 * P30 or Nova word is not read as a phone (#3112).
 */
const HUAWEI_BRANDLESS_PHONE_RE =
  /^\s*(?:(?:điện thoại|smartphone)\s+)?(?:mate\s{0,2}(?:\d{2}|x[a-z]?\d?)|p\d{2}|nova\s{0,2}\d{1,2}|pura\s{0,2}\d{2})(?![\p{L}\d])/iu;

/**
 * A bundle joined without a gift word: "OPPO Find X8 Pro | OPPO Watch 3", "Honor Pad 9 và Honor
 * Band 9", "Galaxy S24 combo Galaxy Watch7", "iPhone 15 free Apple Watch". For the category only,
 * the part before it names the product when that part names one itself (#3112). It is not part of
 * GIFT_CUT, which also decides sizes, 5G and phone names, where a " | " or "và" is often a spec.
 */
const BUNDLE_CUT =
  /\||,(?!\d)|(?<!\d),| [-–—] (?!\d)|(?<!\d) [-–—] | & |(?<![\p{L}\d])(?:và|combo|free|quà|bonus|gift|with|cùng|với)(?![\p{L}\d])/iu;

const BUNDLE_CUT_ALL = new RegExp(BUNDLE_CUT.source, 'giu');

/**
 * Where a gift or bundle starts: "tặng" / "kèm" as words, a "+" with spaces round it, or a
 * " +" right before a letter ("HomePod mini +Apple Watch"). A "+" glued on both sides is
 * part of a name ("iPhone 15+128GB"), and "+ Cellular" / "+ LTE" / "+ 5 năm" belong to the
 * product, as in OWN_PART_END (DOS/Rate#1407, #1422).
 */
const GIFT_CUT =
  /(?<![\p{L}\d])(?:tặng|kèm)(?![\p{L}\d])| ?\+ (?!cellular|lte|(?:\d+ ?)?năm(?![\p{L}\d]))| \+(?!cellular|lte)(?=\p{L})/iu;

/** The same markers, every one, to find the last before a gifted product (DOS/Rate#1422). */
const GIFT_CUT_ALL = new RegExp(GIFT_CUT.source, 'giu');

/**
 * Where a gift phrase ends: a closing bracket, a "|" separator, a comma, or a " - " that
 * is not a model range between two numbers ("ốp iPhone 13 - 15 Pro Max"); "AirPods - 15"
 * ends the gift (DOS/Rate#1422).
 */
const GIFT_PHRASE_END =
  /[)\]】,|]|(?<!\d) [-–] |(?<=\d) [-–] (?!\d{1,2}(?: ?(?:pro|plus|max|mini)(?![\p{L}\d])| ?(?:$|[,|)\]】])))/iu;

/**
 * A product other than a phone, as the title's own part names it (a gift such as "tặng sạc
 * dự phòng" is cut first), also when a phone brand makes it ("Máy lọc không khí Xiaomi",
 * "Xiaomi Smart Air Purifier 4", "Xiaomi Mi Band 8") (DOS/Rate#1761). A Vietnamese title
 * opens with its product noun, so the short nouns ("loa", "màn hình", which a phone title
 * also uses for its own parts) count only at the start, after any promo brackets; the
 * longer names count anywhere. A bare "Máy" opens phone titles too ("Máy Samsung Galaxy
 * A54"), so only a named appliance counts.
 */
const LEADING_BRACKETS = String.raw`^(?:\s*(?:\[[^\]]*\]|【[^】]*】|\([^)]*\)))*\s*`;
const NON_PHONE_OPENING_RE = new RegExp(
  `${LEADING_BRACKETS}(?:loa|speaker|soundbar|màn hình|monitor|tivi|tv|smart tv|quạt|đèn|bóng đèn|camera|router|bộ phát|bàn phím|keyboard|chuột|mouse|tay cầm|nồi|bếp|tủ lạnh|điều hòa|ổ cắm|bàn chải|cân|xe|robot|sạc dự phòng|pin dự phòng|power ?bank)(?![\\p{L}\\d])`,
  'iu'
);
const NON_PHONE_PRODUCT_RE =
  /(?<![\p{L}\d])(?:máy (?:lọc|hút bụi|chiếu|sấy|cạo râu|giặt|lạnh|xay|pha|in|ảnh|quay phim|tạo ẩm|massage|rửa)|air purifier|robot hút bụi|robot vacuum|vacuum cleaner|bluetooth speaker|soundbar|smart tv|tv box|projector|sạc dự phòng|pin dự phòng|power ?bank|(?:mi|smart|redmi|huawei|honor) band)(?![\p{L}\d])/iu;
const OPENS_WITH_PHONE_WORD_RE = new RegExp(`${LEADING_BRACKETS}điện thoại(?![\\p{L}\\d])`, 'iu');
/** Phone makers PHONE_BRAND_RE leaves out (it decides categories, so it stays narrow). */
const OTHER_PHONE_MAKER_RE =
  /\b(?:huawei|vsmart|zte|nubia|meizu|itel|zenfone|tcl|hmd|aquos|ulefone|doogee|blackview|oukitel|masstel|sumo|fairphone|cat s\d{2}|alcatel|wiko|benco|lava|inoi|kyocera)\b/i;

/** True when a title names a phone: an iPhone, "điện thoại", or a phone maker (DOS/Rate#1761). */
export function namesPhone(title: string, model: string): boolean {
  if (/^iphone\b/i.test(model)) return true;
  const own = ownProductPart(title);
  if (NON_PHONE_OPENING_RE.test(own) || NON_PHONE_PRODUCT_RE.test(own)) {
    return OPENS_WITH_PHONE_WORD_RE.test(own);
  }
  return (
    /(?<![\p{L}\d])(?:iphone|điện thoại|smartphone|phone)(?![\p{L}\d])/iu.test(own) ||
    PHONE_BRAND_RE.test(own) ||
    OTHER_PHONE_MAKER_RE.test(own)
  );
}

/** True when the text names an Apple family other than `line` (DOS/Rate#1407). */
function namesAppleFamilyOtherThan(text: string, line: string): boolean {
  return APPLE_FAMILIES.some(([family, name]) => name !== line && family.test(text));
}

const APPLE_GENERATION_BY_YEAR: Readonly<Record<string, string>> = {
  'TV 4K 2017': '1',
  'TV 4K 2021': '2',
  'TV 4K 2022': '3',
  'HomePod 2018': '1',
  'HomePod 2023': '2',
};

/** "Apple TV 4K II" is the 2nd generation (DOS/Rate#1194). */
const ROMAN_GENERATIONS: Readonly<Record<string, string>> = { ii: '2', iii: '3', iv: '4' };

/**
 * A chip that names the generation of a line a title states without one: the Apple TV 4K
 * (A15) is the 3rd (2022). Read only when the title names no generation (DOS/Rate#1194).
 */
const APPLE_CHIP_GENERATIONS: ReadonlyArray<readonly [string, RegExp, string]> = [
  ['TV 4K', /\ba15\b/i, 'TV 4K 3'],
  ['TV 4K', /\ba12\b/i, 'TV 4K 2'],
  ['TV 4K', /\ba10x\b/i, 'TV 4K 1'],
  ['AirPods', /\bh2\b/i, 'AirPods 4'],
  ['HomePod', /\bs7\b/i, 'HomePod 2'],
];

/**
 * Apple part numbers (the 5 characters before the region suffix, "MN873SA/A") that name
 * a line's generation: [line without a generation, line with it] (DOS/Rate#1194).
 */
const APPLE_PART_NUMBERS: Readonly<Record<string, readonly [string, string]>> = {
  MQD22: ['TV 4K', 'TV 4K 1'],
  MP7P2: ['TV 4K', 'TV 4K 1'],
  MXGY2: ['TV 4K', 'TV 4K 2'],
  MXH02: ['TV 4K', 'TV 4K 2'],
  MN873: ['TV 4K', 'TV 4K 3'],
  MN893: ['TV 4K', 'TV 4K 3'],
  MV7N2: ['AirPods', 'AirPods 2'],
  MRXJ2: ['AirPods', 'AirPods 2'],
  MME73: ['AirPods', 'AirPods 3'],
  MPNY3: ['AirPods', 'AirPods 3'],
  MXP63: ['AirPods', 'AirPods 4'],
  MXP93: ['AirPods', 'AirPods 4 ANC'],
  MQD83: ['AirPods Pro', 'AirPods Pro 2'],
  MTJV3: ['AirPods Pro', 'AirPods Pro 2'],
  MQHV2: ['HomePod', 'HomePod 1'],
  MQHW2: ['HomePod', 'HomePod 1'],
  MQJ73: ['HomePod', 'HomePod 2'],
  MQJ83: ['HomePod', 'HomePod 2'],
  MK0C2: ['Pencil', 'Pencil 1'],
  MQLY3: ['Pencil', 'Pencil 1'],
  MU8F2: ['Pencil', 'Pencil 2'],
  MUWA3: ['Pencil', 'Pencil USB-C'],
  MX2D3: ['Pencil', 'Pencil Pro'],
};

// An accessory named first: the title sells a case, a cover, a screen protector, a
// stylus, a keyboard, a charger or a strap for a device, not the device ("Ốp lưng iPad
// mini A20 Pro", "Kính cường lực iPhone 16 Pro Max", DOS/Rate#1505). Only the opening
// words count, so a gift after the device ("iPad mini A20 Pro tặng ốp lưng") and a
// watch's own case ("Apple Watch Series 10 46mm Titanium Case") keep the device. A
// "combo", "bộ" or "set" before the accessory, and titles typed without diacritics
// ("Op lung"), count too.
const ACCESSORY_OPENER =
  /^(?:(?:combo|bộ|set|hàng\s*chính\s*hãng)\s+)?(?:(?:vỏ\s*)?ốp(?:\s*lưng)?|op\s*lung|bao\s*(?:da|đựng)|túi\s*(?:chống\s*sốc|đựng|máy\s*ảnh)|ba\s*lô\s*máy\s*ảnh|balo\s*máy\s*ảnh|kính\s*(?:cường\s*lực|camera|bảo\s*vệ|lọc)|kinh\s*loc|cường\s*lực|(?:miếng|bộ)\s*dán|dán\s*(?:màn\s*hình|lưng|camera|ppf)|phim\s*dán|skin(?:\s*dán)?|bút|bàn\s*phím|magic\s*keyboard|(?:củ|đế)\s*sạc|sạc(?:\s*rời)?|pin\s*(?:rời|sạc|dự\s*phòng|máy\s*ảnh)|cáp|dây|giá\s*(?:đỡ|treo(?:\s*màn\s*hình)?)|tay\s*(?:đỡ|nâng)(?:\s*màn\s*hình)?|arm\s*màn\s*hình|chân\s*(?:đế\s*(?:rời|màn\s*hình)|máy(?:\s*ảnh)?)|chan\s*may(?:\s*anh)?|đèn\s*(?:treo\s*màn\s*hình|flash)|ống\s*kính(?:\s*rời)?|ong\s*kinh(?:\s*roi)?|lens|tripods?|monopods?|gimbals?|thẻ\s*nhớ|the\s*nho|memory\s*cards?|filters?|lens\s*hoods?|hood|loa\s*che\s*nắng|ngàm\s*chuyển|ngam\s*chuyen|mount\s*adapters?|tủ\s*chống\s*ẩm|nắp\s*(?:ống\s*kính|lens|body)|lens\s*caps?|khung\s*bảo\s*vệ|cage|monitor\s*(?:arm|mount|stand|light\s*bar|riser)|lõi\s*lọc|màng\s*lọc|ống\s*đồng|điều\s*khiển\s*(?:tivi|tv|điều\s*hòa|máy\s*lạnh)|remote\s*(?:tivi|tv|điều\s*hòa|máy\s*lạnh)|(?:silicone\s*|clear\s*|leather\s*|magsafe\s*)?cases?|covers?|folio|(?:tempered\s*)?glass|screen\s*protectors?|stylus|keyboard|charger|cable)(?![\p{L}\d])/iu;
// Words that make "Apple Pencil" what something fits or copies, not what it is.
const PENCIL_FIT_WORD =
  /(?<![\p{L}\d])(?:cho|for|thay|như|giống|kiểu|dùng|tương\s*thích|compatible|khe|đựng|ngăn)(?![\p{L}\d])/iu;

// Device lines named like an accessory: the line word, its model ("13", "1040 G3", "G1")
// and the brand that owns the line right after it. HP's Folio laptops ("Folio 13 HP Core
// i5 8GB", DOS/Rate#1539).
const DEVICE_LINE_OPENERS: readonly RegExp[] = [
  /^folio\s+(?:\d{1,4}[a-z]?|g\d)(?:\s+g\d)?\s+[([]?hp[)\]]?(?![\p{L}\d])/iu,
];
// The promo words ACCESSORY_OPENER lets come before the accessory.
const OPENER_PROMO = /^(?:(?:combo|bộ|set|hàng\s*chính\s*hãng)\s+)?/iu;
// Phone, watch, tablet and laptop accessories named first that ACCESSORY_OPENER leaves out: a
// battery, a selfie stick, a mount, a bag/backpack/sleeve, a cooling pad, a power adapter or an
// accessory set. A device title never opens with these words.
const DEVICE_ACCESSORY_OPENER_RE =
  /^(?:pin|battery|gậy|gay|mounts?|phụ\s*kiện|phu\s*kien|túi|tui|giá\s*đỡ|gia\s*do|balo|ba\s*lô|ba\s*lo|sleeves?|cặp\s*(?:laptop|đựng|chống\s*sốc)|đế\s*tản\s*nhiệt|de\s*tan\s*nhiet|quạt\s*tản\s*nhiệt|quat\s*tan\s*nhiet|cooling\s*pads?|adapter(?:\s*(?:nguồn|nguon|sạc|sac))?|bộ\s*(?:nguồn|sạc)|bo\s*(?:nguon|sac)|cục\s*sạc|cuc\s*sac|dây\s*(?:nguồn|sạc)|day\s*(?:nguon|sac)|bản\s*lề|ban\s*le|vỏ\s*(?:máy|laptop)|vo\s*(?:may|laptop)|quạt\s*cpu|quat\s*cpu|linh\s*kiện|linh\s*kien)(?![\p{L}\d])/iu;
// Accessories that ACCESSORY_OPENER does not name, typed with or without diacritics, and
// fit words, right after a laptop name: "Folio 13 HP sleeve", "Folio 13 HP tui chong soc",
// "Folio 13 HP sac 45W". "cho" is not one: "Folio 13 HP cho sinh viên" is the laptop.
const LAPTOP_ACCESSORY_OPENER =
  /^(?:sleeves?|pouch|bags?|balo|ba\s*lô|túi|tui|bao|adapter|battery|decal|stand|casing|miếng|mieng|kinh|dan|sac|cap|ban\s*phim|tempered|tương\s*thích|tuong\s*thich|compatible|thay)(?![\p{L}\d])/iu;

/**
 * A device whose line name is also an accessory word: "Folio 13 HP ..." is an HP Folio
 * laptop, not a folio case (DOS/Rate#1539). The line's own brand must come right after its
 * model, so "Folio case for iPad", "Folio 13 cho HP" and "Folio 12 iPad Pro HP" stay
 * accessories, and an accessory right after the brand ("Folio 13 HP op lung") is still one.
 * What comes later is the laptop's own text ("bàn phím có đèn", "dùng cho văn phòng").
 */
function opensWithDeviceLine(opening: string): boolean {
  const title = opening.replace(OPENER_PROMO, '');
  return DEVICE_LINE_OPENERS.some(line => {
    const head = line.exec(title);
    if (!head) return false;
    // "Folio 13 HP - sleeve da" and "Folio 13 HP (sleeve)" read the word after the dash.
    const rest = title.slice(head[0].length).replace(/^[\s\p{P}\p{S}]+/u, '');
    return !ACCESSORY_OPENER.test(rest) && !LAPTOP_ACCESSORY_OPENER.test(rest);
  });
}

/**
 * A pen sold as itself: "Bút cảm ứng (chính hãng) Apple Pencil Pro" is the Apple Pencil,
 * its own product. Only the pen word and promo words may come before "Apple Pencil"; a
 * case "có khe đựng Apple Pencil" or a pen "cho iPad như Apple Pencil" is not one.
 */
function opensWithApplePencil(opening: string): boolean {
  const at = /apple\s*pencil(?![\p{L}])/iu.exec(opening)?.index;
  if (at === undefined) return false;
  const before = opening.slice(0, at);
  if (!/^(?:(?:bút|stylus)(?![\p{L}\d])|$)/iu.test(before.trim())) return false;
  return !PENCIL_FIT_WORD.test(before) && !namesProduct(before);
}

/**
 * The title from its first product word: emoji, punctuation and promo brackets before it
 * dropped. A bracket is dropped only when a product follows it ("[Chính hãng] Ốp lưng
 * iPhone 16"); one that holds the product ("[Ốp lưng iPhone 16 Pro Max] Trong suốt") is
 * read without its brackets.
 */
function openingWords(text: string): string {
  let rest = text;
  for (;;) {
    const before = rest;
    rest = rest.replace(/^(?:(?![[(【])[\s\p{P}\p{S}])+/u, '');
    const block = /^(?:\[([^\]]*)\]|\(([^)]*)\)|【([^】]*)】)/u.exec(rest);
    if (block) {
      const after = rest.slice(block[0].length);
      rest = namesProduct(after) ? after : `${block[1] ?? block[2] ?? block[3] ?? ''} ${after}`;
    }
    if (rest === before) return rest.trim();
  }
}

const CAMERA_ACCESSORY_COMPAT_ITEM_RE =
  /(?<![\p{L}\d])(?:lens|ống[\s-]{0,2}kính|ong[\s-]{0,2}kinh|tripods?|chân[\s-]{0,2}máy|chan[\s-]{0,2}may|túi|tui|ba[\s-]{0,2}lô|balo|filters?|kính[\s-]{0,2}lọc|kinh[\s-]{0,2}loc|đèn[\s-]{0,2}flash|den[\s-]{0,2}flash|flash|gimbals?|cage|khung[\s-]{0,2}bảo[\s-]{0,2}vệ|khung[\s-]{0,2}bao[\s-]{0,2}ve|pin|sạc|sac|hoods?|ngàm[\s-]{0,2}chuyển|ngam[\s-]{0,2}chuyen|micro|mic|gậy|gay|mounts?|ốp|case|cover|dán|dan|kính[\s-]{0,2}cường[\s-]{0,2}lực|kinh[\s-]{0,2}cuong[\s-]{0,2}luc|dây[\s-]{0,2}đeo|day[\s-]{0,2}deo|bao[\s-]{0,2}(?:da|đựng|dung)|phụ[\s-]{0,2}kiện|phu[\s-]{0,2}kien|battery|adapters?)(?![\p{L}\d])/iu;
const CAMERA_ACCESSORY_COMPAT_TARGET_RE =
  /(?<![\p{L}\d])(?:cho|for|dành[\s-]{0,2}cho|danh[\s-]{0,2}cho)[\s-]{1,2}(?:máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|osmo|mirrorless|dslr|sony|canon|nikon|fujifilm|gopro|hero[\s-]{0,2}\d|dji|insta360)(?![\p{L}\d])/iu;
// An accessory named first, then a DJI, GoPro or Insta360 device it is for, with no "cho" between
// them: "Pin DJI Osmo Action 4 chính hãng", "Combo phụ kiện DJI Osmo Pocket 4P" (DOS/Rate#3557).
const CAMERA_ACCESSORY_OPENER_RE =
  /^(?:pin|battery|gậy|gay|mounts?|phụ[\s-]{0,2}kiện|phu[\s-]{0,2}kien|dây[\s-]{0,2}đeo|day[\s-]{0,2}deo|ốp|case|dán|kính[\s-]{0,2}cường[\s-]{0,2}lực|bao[\s-]{0,2}(?:da|đựng)|sạc|sac)(?![\p{L}\d])/iu;
const CAMERA_ACTION_DEVICE_RE =
  /(?<![\p{L}\d])(?:dji|osmo|gopro|hero[\s-]{0,2}\d|insta360|action[\s-]{0,2}\d)(?![\p{L}\d])/iu;
const CAMERA_BODY_NOUN_OPENER_RE =
  /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|camera[\s-]{0,2}hành[\s-]{0,2}động|camera[\s-]{0,2}hanh[\s-]{0,2}dong|action[\s-]{0,2}cam(?:era)?|máy[\s-]{0,2}quay|may[\s-]{0,2}quay|mirrorless|dslr|gopro[\s-]{0,2}(?:hero|max)|dji[\s-]{0,2}(?:osmo[\s-]{0,2}(?:action|pocket)|action[\s-]{0,2}\d|pocket[\s-]{0,2}\d)|insta360[\s-]{0,2}(?:x\d|ace|go[\s-]{0,2}\d|one))(?![\p{L}\d])/iu;
const CAMERA_BODY_LINE_OPENER_RE =
  /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:sony[\s-]{0,2}(?:alpha|a(?!(?:80|90|95)[jklm](?![\p{L}\d]))\d[a-z0-9-]{0,10}|zv-[a-z0-9-]{1,12}|fx\d[a-z0-9-]{0,8}|rx\d[a-z0-9-]{0,8}|ilce-[a-z0-9-]{1,12}|dsc-[a-z0-9-]{1,12})|canon[\s-]{0,2}(?:eos|powershot|ixus)|fujifilm[\s-]{0,2}(?:x(?:-[a-z0-9-]{1,12}|(?![fc]\d{1,3}(?:[\s-]{0,2}-[\s-]{0,2}\d{1,3})?[\s-]{0,2}mm)[a-z]\d{1,3}[a-z0-9-]{0,8}|100[a-z0-9]{0,4})|gfx[\s-]{0,2}\d[a-z0-9-]{0,8}|instax)|nikon[\s-]{0,2}(?:z[\s-]{0,2}(?!(?:\d{1,3}[\s-]{0,2}-[\s-]{0,2})?\d{1,3}(?:[.,]\d)?[\s-]{0,2}mm(?![\p{L}\d]))\d[a-z0-9-]{0,8}|z[\s-]{0,2}fc?|d\d{3}[a-z0-9-]{0,8}|coolpix)|(?:panasonic[\s-]{0,2})?lumix[\s-]{0,2}(?:s|g|gh|gx|tz|lx)\d[a-z0-9-]{0,10}|om[\s-]{0,2}system[\s-]{0,2}om-\d[a-z0-9-]{0,8}|olympus[\s-]{0,2}(?:om-d|pen[\s-]{0,2}e-[a-z0-9-]{1,10}|tg-\d[a-z0-9-]{0,8})|leica[\s-]{0,2}(?:(?:q|m|sl)\d[a-z0-9-]{0,8}|d-lux|sofort)|ricoh[\s-]{0,2}gr[\s-]{0,2}(?:iii|ii|3|2)[a-z0-9-]{0,8})(?![\p{L}\d])/iu;
const CAMERA_LENS_WORD_RE =
  /(?<![\p{L}\d])(?:ống[\s-]{0,2}kính|ong[\s-]{0,2}kinh|lens)(?![\p{L}\d])/iu;
const CAMERA_NON_LENS_ACCESSORY_RE =
  /(?<![\p{L}\d])(?:đèn[\s-]{0,2}flash|den[\s-]{0,2}flash|gimbals?|cage|khung[\s-]{0,2}bảo[\s-]{0,2}vệ|khung[\s-]{0,2}bao[\s-]{0,2}ve|chân[\s-]{0,2}máy(?:[\s-]{0,2}ảnh)?|chan[\s-]{0,2}may(?:[\s-]{0,2}anh)?|tripods?|monopods?|túi[\s-]{0,2}(?:đựng[\s-]{0,2})?máy[\s-]{0,2}ảnh|tui[\s-]{0,2}(?:dung[\s-]{0,2})?may[\s-]{0,2}anh|túi[\s-]{0,2}đựng|tui[\s-]{0,2}dung|ba[\s-]{0,2}lô[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}may[\s-]{0,2}anh|thẻ[\s-]{0,2}nhớ|the[\s-]{0,2}nho|memory[\s-]{0,2}cards?|kính[\s-]{0,2}lọc|kinh[\s-]{0,2}loc|filters?|lens[\s-]{0,2}hoods?|hood|loa[\s-]{0,2}che[\s-]{0,2}nắng|ngàm[\s-]{0,2}chuyển|ngam[\s-]{0,2}chuyen|mount[\s-]{0,2}adapters?|pin[\s-]{0,2}rời|pin[\s-]{0,2}roi|sạc[\s-]{0,2}rời|sac[\s-]{0,2}roi|tủ[\s-]{0,2}chống[\s-]{0,2}ẩm|tu[\s-]{0,2}chong[\s-]{0,2}am)(?![\p{L}\d])/iu;
const BARE_FOCAL_LENGTH_RE =
  /(?<![\p{L}\d])(?:(?:xf|xc|gf|fe|rf-?s?|ef-?[sm]?|dx|fx|dg|dc|e|z)[\s-]{0,2})?(?:\d{1,3}[\s-]{0,2}-[\s-]{0,2}\d{1,3}|\d{1,3}(?:[.,]\d)?)[\s-]{0,2}mm(?![\p{L}\d])/iu;
const BARE_LENS_APERTURE_OR_MOUNT_RE =
  /(?<![\p{L}\d])(?:(?:f[\s/:-]{0,2}\d(?:[.,]\d{1,2})?|fujinon|nikkor|sigma|tamron|viltrox|samyang|tokina|laowa|ttartisan|7artisans|zeiss|voigtlander|sirui|meike)(?![\p{L}\d])|(?:sony[\s-]{0,2}(?:fe|e)|canon[\s-]{0,2}(?:rf-?s?|ef-?[sm]?)|nikon[\s-]{0,2}(?:z|nikkor|af-?[sp])|fujifilm[\s-]{0,2}(?:xf|xc|gf))(?:(?![\p{L}\d])|(?=\d{1,3}(?:[\s-]{0,2}-[\s-]{0,2}\d{1,3})?[\s-]{0,2}mm(?![\p{L}\d]))))/iu;
const CAMERA_LEADING_PROMO_BRACKET_RE =
  /^\s{0,4}(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}/u;
const CAMERA_LEADING_RETAIL_PREFIX_RE =
  /^(?:(?:hàng|hang)[\s-]{1,2}(?:chính[\s-]{1,2}hãng|chinh[\s-]{1,2}hang|nhập[\s-]{1,2}khẩu|nhap[\s-]{1,2}khau|mới|moi|công[\s-]{1,2}ty|cong[\s-]{1,2}ty)|chính[\s-]{1,2}hãng|chinh[\s-]{1,2}hang|nhập[\s-]{1,2}khẩu|nhap[\s-]{1,2}khau|combo|bộ|bo|full[\s-]{0,2}box|new|mới|moi)(?![\p{L}\d])[\s:!|/-]{0,4}/iu;

function stripCameraLeadingRetailPrefix(text: string): string {
  let rest = text.trimStart();
  for (let i = 0; i < 4; i++) {
    const before = rest;
    rest = rest.replace(CAMERA_LEADING_PROMO_BRACKET_RE, '');
    rest = rest.replace(CAMERA_LEADING_RETAIL_PREFIX_RE, '').trimStart();
    if (rest === before) break;
  }
  return rest;
}

const MONITOR_BUILT_IN_CAMERA_ALLOW_RE =
  /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)(?![\p{L}\d])|(?<![\p{L}\d])(?:apple[\s-]{0,2}(?:studio[\s-]{0,2}display|pro[\s-]{0,2}display[\s-]{0,2}xdr)|ultrasharp|ultragear|thinkvision|zenscreen|(?:gaming|ultrawide|computer|pc|curved|oled|4k|2k|portable|ips)[\s-]{0,2}monitors?)(?![\p{L}\d])/iu;
const MONITOR_NON_BUILT_IN_CAMERA_RE =
  /(?<![\p{L}\d])camera[\s-]{0,2}(?:hành[\s-]{0,2}trình|hanh[\s-]{0,2}trinh|an[\s-]{0,2}ninh|giám[\s-]{0,2}sát|giam[\s-]{0,2}sat|wifi|wi-fi|ip|quan[\s-]{0,2}sát|quan[\s-]{0,2}sat|ngoài[\s-]{0,2}trời|ngoai[\s-]{0,2}troi|trong[\s-]{0,2}nhà|trong[\s-]{0,2}nha|lùi|lui|ô[\s-]{0,2}tô|o[\s-]{0,2}to|nội[\s-]{0,2}soi|noi[\s-]{0,2}soi|hành[\s-]{0,2}động|hanh[\s-]{0,2}dong|thể[\s-]{0,2}thao|the[\s-]{0,2}thao|360)(?![\p{L}\d])/iu;
const MONITOR_CABLE_RE =
  /(?<![\p{L}\d])(?:cáp|cap)[\s-]{0,2}(?:hdmi|displayport|vga)(?![\p{L}\d])/giu;
const INCLUDED_CABLE_PREFIX_RE =
  /(?:^|[\s([/+,-])(?:có|co|kèm(?:[\s-]{1,2}theo)?|kem(?:[\s-]{1,2}theo)?|tặng|tang|hỗ[\s-]{0,2}trợ|ho[\s-]{0,2}tro|cổng|cong|gồm|gom|kết[\s-]{0,2}nối|ket[\s-]{0,2}noi)[\s-]{1,2}$/iu;
const LAPTOP_WORD_RE = /(?<![\p{L}\d])laptop(?![\p{L}\d])/giu;
const PORTABLE_MONITOR_CUE_RE =
  /(?<![\p{L}\d])(?:màn[\s-]{0,2}hình[\s-]{0,2}(?:di[\s-]{0,2}động|rời)|man[\s-]{0,2}hinh[\s-]{0,2}(?:di[\s-]{0,2}dong|roi)|portable[\s-]{0,2}monitors?|zenscreen|gram[\s-]{0,2}\+view)(?![\p{L}\d])/iu;
const PORTABLE_MONITOR_FOR_PREFIX_RE =
  /(?:^|[\s([/+,-])(?:cho|dành[\s-]{0,2}cho|danh[\s-]{0,2}cho|for|kết[\s-]{0,2}nối|ket[\s-]{0,2}noi|tương[\s-]{0,2}thích|tuong[\s-]{0,2}thich)[\s-]{1,2}(?:(?:pc|mac|điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai)[\s/,&-]{1,3}){0,2}$/iu;

function hasCameraAccessoryCompatibility(text: string): boolean {
  const targetMatch = CAMERA_ACCESSORY_COMPAT_TARGET_RE.exec(text);
  if (!targetMatch) return false;
  return CAMERA_ACCESSORY_COMPAT_ITEM_RE.test(text.slice(0, targetMatch.index));
}

function isBareStandaloneLens(text: string, opensWithCameraBody: boolean): boolean {
  return (
    !opensWithCameraBody &&
    BARE_FOCAL_LENGTH_RE.test(text) &&
    BARE_LENS_APERTURE_OR_MOUNT_RE.test(text)
  );
}

function hasNonMonitorCameraMention(text: string): boolean {
  if (!/(?<![\p{L}\d])camera(?![\p{L}\d])/iu.test(text)) return false;
  if (MONITOR_NON_BUILT_IN_CAMERA_RE.test(text)) return true;
  return !MONITOR_BUILT_IN_CAMERA_ALLOW_RE.test(text);
}

function hasStandaloneMonitorCable(text: string): boolean {
  MONITOR_CABLE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MONITOR_CABLE_RE.exec(text)) !== null) {
    const prefix = text.slice(Math.max(0, match.index - 24), match.index);
    if (!INCLUDED_CABLE_PREFIX_RE.test(prefix)) {
      return true;
    }
  }
  return false;
}

function hasNonMonitorLaptopMention(text: string): boolean {
  LAPTOP_WORD_RE.lastIndex = 0;
  let match = LAPTOP_WORD_RE.exec(text);
  if (!match) return false;
  if (!PORTABLE_MONITOR_CUE_RE.test(text)) return true;
  while (match !== null) {
    const prefix = text.slice(Math.max(0, match.index - 32), match.index);
    if (!PORTABLE_MONITOR_FOR_PREFIX_RE.test(prefix)) {
      return true;
    }
    match = LAPTOP_WORD_RE.exec(text);
  }
  return false;
}

/**
 * Whether a title sells an accessory for a device rather than the device: it opens with
 * the accessory (DOS/Rate#1505). Opening promo brackets ("[Hàng chính hãng]") are skipped.
 * An Apple Pencil is its own product, and a bundle that puts the device after a short
 * accessory and a "+" ("Sạc nhanh + iPhone 16 Pro Max 256GB") sells the device.
 */
export function isAccessoryTitle(
  title: string,
  categorySlug?: CanonicalCategorySlug | null
): boolean {
  if (
    categorySlug &&
    (SERVICE_CATEGORY_SLUGS.has(categorySlug) ||
      WAVE_E3_CATEGORY_SLUGS.has(categorySlug) ||
      PLACE_CATEGORY_SLUGS.has(categorySlug) ||
      ORGANIZATION_CATEGORY_SLUGS.has(categorySlug))
  ) {
    return false;
  }
  const t =
    typeof title === 'string'
      ? stripLeadingPromoSimPrefix(
          normalizeAirpods4Spelling(foldLookalikes(title).normalize('NFC'))
        )
      : '';
  // What the title sells, not a gift it opens with: "Ốp lưng tặng kèm khi mua iPhone 16 Pro
  // Max" sells the iPhone (DOS/Rate#1407).
  const ownPart = stripLeadingPromoSimPrefix(ownProductPart(t));
  const opening = stripLeadingPromoSimPrefix(openingWords(ownPart));
  if (categorySlug === 'monitors') {
    if (
      /(?<![\p{L}\d])(?:giá[\s-]{0,2}treo[\s-]{0,2}màn[\s-]{0,2}hình|gia[\s-]{0,2}treo[\s-]{0,2}man[\s-]{0,2}hinh|tay[\s-]{0,2}(?:đỡ|do|nâng|nang)[\s-]{0,2}(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)|arm[\s-]{0,2}(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)|chân[\s-]{0,2}đế[\s-]{0,2}rời|chan[\s-]{0,2}de[\s-]{0,2}roi|dán[\s-]{0,2}màn[\s-]{0,2}hình|dan[\s-]{0,2}man[\s-]{0,2}hinh|kính[\s-]{0,2}cường[\s-]{0,2}lực|kinh[\s-]{0,2}cuong[\s-]{0,2}luc|miếng[\s-]{0,2}dán[\s-]{0,2}(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)|mieng[\s-]{0,2}dan[\s-]{0,2}man[\s-]{0,2}hinh|đèn[\s-]{0,2}treo[\s-]{0,2}màn[\s-]{0,2}hình|den[\s-]{0,2}treo[\s-]{0,2}man[\s-]{0,2}hinh|monitor[\s-]{0,2}(?:arm|mount|stand|light[\s-]{0,2}bar|riser|hood|protector)|screen[\s-]{0,2}protectors?)(?![\p{L}\d])/iu.test(
        ownPart
      )
    ) {
      return true;
    }
  }
  if (categorySlug === 'cameras') {
    if (hasCameraAccessoryCompatibility(ownPart)) {
      return true;
    }
    const cameraOpening = stripCameraLeadingRetailPrefix(opening);
    const opensWithCameraNoun = CAMERA_BODY_NOUN_OPENER_RE.test(cameraOpening);
    const opensWithCameraBody =
      opensWithCameraNoun || CAMERA_BODY_LINE_OPENER_RE.test(cameraOpening);
    if (!opensWithCameraNoun && CAMERA_NON_LENS_ACCESSORY_RE.test(ownPart)) {
      return true;
    }
    if (
      !opensWithCameraBody &&
      CAMERA_ACCESSORY_OPENER_RE.test(cameraOpening) &&
      CAMERA_ACTION_DEVICE_RE.test(ownPart)
    ) {
      return true;
    }
    if (
      !opensWithCameraBody &&
      (CAMERA_LENS_WORD_RE.test(ownPart) || isBareStandaloneLens(ownPart, opensWithCameraBody))
    ) {
      return true;
    }
  }
  // A phone or watch accessory that ACCESSORY_OPENER does not name: "Pin cho Apple Watch Series
  // 10", "Gậy selfie cho iPhone 16", "Combo phụ kiện cho iPhone 16 Pro Max" (DOS/Rate#3557). It
  // goes through the same "+" bundle check below, so "Pin + iPhone 16 Pro Max" sells the device.
  const opensWithDeviceAccessory =
    (categorySlug === 'smartphones' ||
      categorySlug === 'smartwatches' ||
      categorySlug === 'laptops' ||
      categorySlug === 'tablets') &&
    DEVICE_ACCESSORY_OPENER_RE.test(opening.replace(OPENER_PROMO, ''));
  if (
    !(ACCESSORY_OPENER.test(opening) || opensWithDeviceAccessory) ||
    opensWithApplePencil(opening) ||
    opensWithDeviceLine(opening)
  ) {
    return false;
  }
  // The part before a gift stops at the "+", so the bundle is read on the whole title.
  const whole = openingWords(t);
  const plus = whole.indexOf('+');
  if (plus > 0) {
    const before = whole.slice(0, plus);
    const after = whole.slice(plus + 1).trim();
    if (!namesProduct(before) && namesProduct(after) && !ACCESSORY_OPENER.test(after)) {
      return false;
    }
  }
  return true;
}

// A Samsung TV model code in a title: `UA55DU7700`, `QA65QN70H` or the size-first `55U8500H`.
// Every repetition is bounded.
const SAMSUNG_TV_CODE_IN_TITLE_RE =
  /(?<![\p{L}\d])(?:[uq]a\d{2,3}[a-z]{1,2}\d{2,4}[a-z0-9]{0,6}|\d{2,3}(?:qn|ls|du|cu|au|bu|u|m|q|s|d)\d{2,4}[a-z]{0,2})(?![\p{L}\d])/iu;

/**
 * Detect canonical category slug from product title (or optional upstream hint)
 * across all 27 canonical categories.
 */
export function detectCategorySlug(
  title: string,
  categoryHint?: string | null
): CanonicalCategorySlug {
  const cleanHint =
    typeof categoryHint === 'string'
      ? (stripControlChars(categoryHint).trim().toLowerCase() as CanonicalCategorySlug)
      : null;
  if (cleanHint && CANONICAL_CATEGORY_SLUGS.has(cleanHint)) {
    return cleanHint;
  }
  const raw =
    typeof title === 'string'
      ? stripLeadingPromoSimPrefix(
          normalizeAirpods4Spelling(foldLookalikes(stripControlChars(title)).normalize('NFC'))
        )
      : '';
  const t = raw.toLowerCase();
  // A gift or bundle after the product is not its category: "AirPods Pro 2 tặng dây Apple
  // Watch" is earbuds, "iPhone 15 Plus tặng đồng hồ thông minh" a phone (DOS/Rate#1407). An own
  // part that names no category falls back to the whole title, unless it names another
  // Apple product or a phone brand, which keeps the phone default (DOS/Rate#1422).
  const own = bundleHead(ownProductPart(t), t);
  if (own !== t) {
    const ownSlug = categorySlugOf(own);
    if (ownSlug) return ownSlug;
    // A cut inside an opening promo bracket ("[Samsung tặng bao da] Galaxy Tab S9") leaves
    // no product to go by, so the whole title decides.
    const insidePromo = /^\s*(?:\[[^\]]*|\([^)]*|【[^】]*)$/u.test(own);
    if (
      !insidePromo &&
      (namesAppleFamilyOtherThan(own, 'Watch') ||
        PHONE_BRAND_RE.test(own) ||
        HUAWEI_PHONE_RE.test(own) ||
        brandlessHuaweiPhone(own, t) ||
        // A speaker, router or robot that has no category of its own: the head alone would be
        // the uncategorised default, and a watch bundled after it does not change that (#3149).
        namesNonPhoneProduct(own))
    )
      return 'smartphones';
  }
  return categorySlugOf(t) ?? 'smartphones';
}

/**
 * The part of an own product part before a bundle separator ("|", "và", "combo", "free", "quà")
 * when that part names a product itself; otherwise the part whole (#3112).
 */
function bundleHead(own: string, title: string): string {
  // A "combo" that opens the title only labels the pack: the cut is the next separator. Each
  // cut is tried in turn, so a weak one that does not apply (a list inside the head) does not
  // hide a later bundle separator; the count is bounded for a hostile run of separators.
  let tried = 0;
  for (const match of own.matchAll(BUNDLE_CUT_ALL)) {
    if (match.index === 0) continue;
    if (++tried > MAX_BUNDLE_CUTS) break;
    const head = own.slice(0, match.index).trim();
    const from = match.index + match[0].length;
    // Only the start of the tail is read: the second product comes right after the joiner.
    const tail = own.slice(from, from + 120);
    if (
      WEAK_BUNDLE_JOINER_RE.test(match[0])
        ? weakBundleApplies(head, tail, title)
        : namesBundleProduct(head, title)
    ) {
      return head;
    }
  }
  return own;
}

const MAX_BUNDLE_CUTS = 8;

/** The weak joiners also separate ingredient and spec lists ("Vitamin C, Hyaluronic Acid"). */
const WEAK_BUNDLE_JOINER_RE = /^(?:,| [-–—] | & |with|cùng|với)$/iu;

/** A device noun that opens a tail describes the head ("Samsung 55 inch - Smart TV 4K"). */
const LEADING_DEVICE_NOUN_RE =
  /^\s*(?:(?:(?:smart|google|android)\s*)?(?:tivi|tv)|tai\s*nghe|màn\s*hình|máy\s*ảnh|camera|loa)(?![\p{L}\d])/iu;

/**
 * A weak joiner cuts only before a device, and only after a head that is a product without doubt:
 * its own category, an iPhone, a Huawei phone, a non-phone product, or a phone brand with its
 * model when the tail is not a device noun describing it. Other Apple lines (Pencil, Mac mini)
 * keep the whole title, as their compatibility lists name iPads and Watches (#3149).
 */
function weakBundleApplies(head: string, tail: string, title: string): boolean {
  if (!namesDevice(tail)) return false;
  if (
    categorySlugOf(head.toLowerCase()) !== null ||
    /iphone/i.test(head) ||
    HUAWEI_PHONE_RE.test(head) ||
    brandlessHuaweiPhone(head, title)
  )
    return true;
  return (
    (namesNonPhoneProduct(head) ||
      (PHONE_BRAND_RE.test(head) && PHONE_MODEL_TOKEN_RE.test(head))) &&
    !LEADING_DEVICE_NOUN_RE.test(tail)
  );
}

const DEVICE_CATEGORIES: ReadonlySet<CanonicalCategorySlug> = new Set([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'monitors',
  'cameras',
]);

/** True when the text names an Apple family, a phone brand or a device category (#3149). */
function namesDevice(text: string): boolean {
  const category = categorySlugOf(text.toLowerCase());
  return (
    APPLE_FAMILIES.some(([family]) => family.test(text)) ||
    PHONE_BRAND_RE.test(text) ||
    (category !== null && DEVICE_CATEGORIES.has(category))
  );
}

/** A phone model token: letters glued to digits ("s24", "x8", "reno12") or two digits ("14t"). */
const PHONE_MODEL_TOKEN_RE =
  /(?<![\p{L}\d])(?:[a-z]+\d+[a-z]*|\d{2,3}(?!(?:gb|tb|mb|mah|inch|hz|mm|cm|kg|w|v)(?![a-z]))[a-z]*|pixel\s+\d)(?![\p{L}\d])/iu;

/**
 * True when the part before a bundle separator names a product on its own: a category, an Apple
 * family, a Huawei phone, or a phone brand with its model. A bare brand ("Samsung", "Xiaomi
 * Chính hãng", "Samsung 2 trong 1") is a shop or brand label, not the product, so the whole title
 * decides there (#3112).
 */
function namesBundleProduct(head: string, title: string): boolean {
  return (
    categorySlugOf(head.toLowerCase()) !== null ||
    APPLE_FAMILIES.some(([family]) => family.test(head)) ||
    HUAWEI_PHONE_RE.test(head) ||
    brandlessHuaweiPhone(head, title) ||
    namesNonPhoneProduct(head) ||
    (PHONE_BRAND_RE.test(head) && PHONE_MODEL_TOKEN_RE.test(head))
  );
}

/**
 * True when the part opens with a non-phone product, also behind a maker's name ("Xiaomi Loa
 * Bluetooth", "Samsung Soundbar"), or names a named appliance or band (#3149).
 */
function namesNonPhoneProduct(part: string): boolean {
  const rest = part.replace(
    /^\s*(?:xiaomi|redmi|poco|mi|samsung|oppo|vivo|realme|honor|huawei|nokia|motorola)\s+/iu,
    ''
  );
  return NON_PHONE_OPENING_RE.test(rest) || NON_PHONE_PRODUCT_RE.test(part);
}

/** A Huawei phone title without the brand, in a title that names Huawei elsewhere (#3112). */
function brandlessHuaweiPhone(own: string, title: string): boolean {
  return HUAWEI_BRANDLESS_PHONE_RE.test(own) && /huawei/i.test(title);
}

/** The category a lower-cased title names, or null (DOS/Rate#1407). */
function categorySlugOf(t: string): CanonicalCategorySlug | null {
  // Credit cards run before bank-savings so cards mentioning savings/cashback classify
  // as credit-cards, while excluding gift/memory/SIM/scratch/flash/name cards, card
  // holders/readers, and retail installment promos paid via credit card (DOS/Rate#1968).
  const isNonCreditCardItem =
    /(?<![\p{L}\d])(?:thẻ\s*(?:quà\s*tặng|nhớ|sim|cào|điện\s*thoại|nạp|game|garena|zing|học|tên|nhân\s*viên|từ|thang\s*máy|giữ\s*xe|bảo\s*hành|thành\s*viên|hội\s*viên|tập|bài|đồ\s*chơi)|the\s*(?:qua\s*tang|nho|sim|cao|dien\s*thoai|nap|game|hoc|ten|nhan\s*vien|tu|bao\s*hanh|thanh\s*vien|hoi\s*vien|tap|bai)|gift\s*cards?|memory\s*cards?|micro\s*sd|sd(?:xc|hc)?\s*cards?|tf\s*cards?|cfexpress|sim\s*cards?|card\s*readers?|đầu\s*đọc\s*thẻ|dau\s*doc\s*the|ví\s*(?:đựng\s*thẻ|da|nam|nữ|card)|vi\s*(?:dung\s*the|da|nam|nu|card)|(?:bao|hộp|túi|ngăn|kẹp|dây\s*đeo)\s*(?:đựng\s*|bảo\s*vệ\s*|da\s*đựng\s*)?thẻ|(?:bao|hop|tui|kep|day\s*deo)\s*(?:dung\s*|bao\s*ve\s*)?the|ốp\s*lưng|op\s*lung|bóp|bop|miếng\s*dán|mieng\s*dan|sticker|skin\s*dán|máy\s*quẹt\s*thẻ|may\s*quet\s*the|card\s*holders?|rfid\s*(?:wallet|sleeve|blocker|holder)|chống\s*rfid|flash\s*cards?|bộ\s*thẻ|bo\s*the|(?:trả\s*góp|tra\s*gop|thanh\s*toán|thanh\s*toan|giảm\s*giá|giam\s*gia)\s*(?:\d+%\s*)?(?:(?:qua|bằng|bang|với|voi)\s+)?(?:thẻ\s*tín\s*dụng|the\s*tin\s*dung)|iphone|ipad|macbook|galaxy\s*(?:s\d|z\s*|a\d|m\d|tab|watch|buds)|điện\s*thoại|laptop|máy\s*tính|màn\s*hình|máy\s*ảnh|camera|vps|hosting|tivi|tủ\s*lạnh|máy\s*giặt|điều\s*hòa|điều\s*hoà|máy\s*lạnh|máy\s*lọc\s*(?:không\s*)?khí|tai\s*nghe|airpods|apple\s*watch|smartwatch|đồng\s*hồ|smart\s*tv|oled\s*tv|qled\s*tv|xiaomi|redmi|poco|oppo|vivo|realme)(?![\p{L}\d])/iu.test(
      t
    );
  if (
    !isNonCreditCardItem &&
    /(?<![\p{L}\d])(?:thẻ\s*tín\s*dụng|the\s*tin\s*dung|credit\s*cards?|thẻ\s*(?:visa|mastercard|jcb|amex)\s*tín\s*dụng|mở\s*thẻ\s*(?:tín\s*dụng|visa|mastercard|jcb))(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'credit-cards';
  }
  if (
    /(?<![\p{L}\d])(?:gửi\s*tiết\s*kiệm|tiết\s*kiệm\s*(?:online|trực\s*tuyến|có\s*kỳ\s*hạn|tại\s*quầy|ngân\s*hàng)|lãi\s*suất\s*(?:tiết\s*kiệm|huy\s*động|tiền\s*gửi)|tiền\s*gửi\s*(?:tiết\s*kiệm|có\s*kỳ\s*hạn)|bank\s*savings?|term\s*deposit)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'bank-savings';
  }
  if (
    /(?<![\p{L}\d])(?:gói\s*cước\s*(?:internet|cáp\s*quang|wifi|4g|5g|di\s*động|data|truyền\s*hình)|internet\s*(?:cáp\s*quang|gia\s*đình|doanh\s*nghiệp|giga|sky|meta|f-game)|lắp\s*(?:mạng|đặt)\s*(?:internet|wifi|cáp\s*quang)|cáp\s*quang\s*(?:vnpt|viettel|fpt)|home\s*(?:net|combo|internet)|fiber\s*(?:internet|wifi)|sim\s*data\s*trọn\s*gói)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'internet-telecom';
  }
  const isNonVpsHostingItem =
    /(?<![\p{L}\d])(?:chứng[\s-]{0,2}khoán|chung[\s-]{0,2}khoan|cổ[\s-]{0,2}phiếu|co[\s-]{0,2}phieu|securities|smartone|smartpro|tài[\s-]{0,2}khoản[\s-]{0,2}giao[\s-]{0,2}dịch|tai[\s-]{0,2}khoan[\s-]{0,2}giao[\s-]{0,2}dich|nha[\s-]{0,2}khoa|khách[\s-]{0,2}sạn|khach[\s-]{0,2}san|homestay|nhà[\s-]{0,2}hàng|nha[\s-]{0,2}hang|quán[\s-]{0,2}cà[\s-]{0,2}phê|quan[\s-]{0,2}ca[\s-]{0,2}phe|spa|điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|smartphone|iphone|ipad|macbook|laptop|máy[\s-]{0,2}tính[\s-]{0,2}(?:xách[\s-]{0,2}tay|bảng)|tablet|tivi|smart[\s-]{0,2}tv|màn[\s-]{0,2}hình|man[\s-]{0,2}hinh|máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|camera|tai[\s-]{0,2}nghe|airpods|smartwatch|đồng[\s-]{0,2}hồ|tủ[\s-]{0,2}lạnh|máy[\s-]{0,2}giặt|điều[\s-]{0,2}hòa|điều[\s-]{0,2}hoà|máy[\s-]{0,2}lạnh|máy[\s-]{0,2}lọc|router|switch|cáp[\s-]{0,2}mạng|ổ[\s-]{0,2}cứng[\s-]{0,2}di[\s-]{0,2}động|box[\s-]{0,2}ssd|ốp[\s-]{0,2}lưng|túi[\s-]{0,2}đựng|sách|khóa[\s-]{0,2}học|khoa[\s-]{0,2}hoc)(?![\p{L}\d])/iu.test(
      t
    );
  if (
    !isNonVpsHostingItem &&
    /(?<![\p{L}\d])(?:cloud[\s-]{0,2}vps|vps[\s-]{0,2}(?:hosting|kvm|nvme|ssd|cloud|giá[\s-]{0,2}rẻ|gia[\s-]{0,2}re|việt[\s-]{0,2}nam|viet[\s-]{0,2}nam|vn|pro|tier|plan|gói|goi|vm\d{1,3}|linux|windows|cao[\s-]{0,2}cấp|cao[\s-]{0,2}cap|chuyên[\s-]{0,2}nghiệp|chuyen[\s-]{0,2}nghiep|starter|basic|standard|business|enterprise|gpu|storage|nhanhoa|nh[aâ]n[\s-]{0,2}h[oò]a|pavietnam|p\.?[\s-]{0,2}a\.?[\s-]{0,2}vi[eệ]t[\s-]{0,2}nam|hostvn|bkns|longvan|long[\s-]{0,2}v[aâ]n|vinahost|\d{1,3}(?:[\s-]{0,2}(?:vcpu|core|gb))?)|thuê[\s-]{0,2}vps|thue[\s-]{0,2}vps|gói[\s-]{0,2}vps|goi[\s-]{0,2}vps|máy[\s-]{0,2}chủ[\s-]{0,2}ảo|may[\s-]{0,2}chu[\s-]{0,2}ao|cloud[\s-]{0,2}server|thuê[\s-]{0,2}máy[\s-]{0,2}chủ|thue[\s-]{0,2}may[\s-]{0,2}chu|dedicated[\s-]{0,2}server|(?:web|wordpress|ssd|nvme|cloud|business|reseller|linux|windows|seo|email)[\s-]{0,2}hosting|thuê[\s-]{0,2}hosting|thue[\s-]{0,2}hosting|gói[\s-]{0,2}hosting|goi[\s-]{0,2}hosting|chỗ[\s-]{0,2}đặt[\s-]{0,2}máy[\s-]{0,2}chủ|cho[\s-]{0,2}dat[\s-]{0,2}may[\s-]{0,2}chu|colocation)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'vps-hosting';
  }
  if (
    /\b(?:airpods|galaxy\s*buds|redmi[\s-]{0,2}buds|nothing\s*(?:ear|headphone)|cmf\s*(?:by\s*nothing\s*)?buds|w[fh]1000xm|wf-\d+|wh-\d+|linkbuds|tai\s*nghe|earbuds?|freebuds|soundcore|sound\s{0,2}peats|bowie[\s-]{0,2}(?:m|e|wm|ma|ez)\d|live[\s-]{0,2}(?:beam|pro|buds)|tune[\s-]{0,2}(?:beam|buds|flex)|wave[\s-]{0,2}(?:beam|buds|flex)|tour[\s-]{0,2}pro|quietcomfort|momentum[\s-]{0,2}true|pixel[\s-]{0,2}buds|beats[\s-]{0,2}(?:fit|studio[\s-]{0,2}buds|solo[\s-]{0,2}buds)|powerbeats|enco[\s-]{0,2}(?:air|buds|free|w\d|x\d)|neobuds|openrun|openfit|openswim)/i.test(
      t
    )
  ) {
    return 'earbuds';
  }
  if (
    /apple\s*watch|galaxy\s*watch|huawei[\s-]{0,2}watch|(?:xiaomi|redmi|poco|\bmi)[\s-]{0,2}watch(?![a-z])|(?:smart|\bmi)[\s-]{0,2}band(?![a-z])|galaxy[\s-]{0,2}fit\d?(?![a-z\d])|pixel[\s-]{0,2}watch(?![a-z])|(?:huawei|honor|oppo|vivo|realme|poco|redmi|xiaomi)[\s-]{0,2}band(?![a-z])|(?:honor|oppo|vivo|realme)[\s-]{0,2}(?:(?:choice|magic)[\s-]{0,2})?watch(?![a-z])|\bfitbit(?![a-z])(?![\s-]{0,2}(?:aria|zip|one)(?![a-z]))|\bgear[\s-]{0,2}fit\d?(?![a-z\d])|(?:samsung|galaxy)[\s-]{0,2}gear[\s-]{0,2}(?:s\d|sport)(?![a-z\d])|galaxy[\s-]{0,2}gear(?![a-z]|[\s-]{0,2}(?:vr|360|icon|circle))|cmf\s*(?:by\s*nothing\s*)?watch|\bgarmin\b|forerunner|fenix|venu|vivo(?:active|smart|move|fit|sport|life)|watch\s*(?:ultra|series|gt|fit|se)|đồng\s*hồ\s*thông\s*minh|vòng\s*(?:đeo\s*)?tay\s*thông\s*minh|smartwatch|amazfit|coros/i.test(
      t
    )
  ) {
    return 'smartwatches';
  }
  // Wave E6 monitors run before laptops so TUF Gaming VG / ROG Strix XG / Predator XB /
  // Legion R monitor models do not collide with laptop series names (DOS/Rate#1976).
  // All repetitions are strictly bounded to prevent polynomial ReDoS (CodeQL).
  const isNonMonitorItem =
    /(?<![\p{L}\d])(?:điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|smartphone|iphone|ipad|macbook|máy[\s-]{0,2}tính[\s-]{0,2}(?:xách[\s-]{0,2}tay|bảng)|may[\s-]{0,2}tinh[\s-]{0,2}(?:xach[\s-]{0,2}tay|bang)|ultrabook|tablet|rog[\s-]{0,2}(?:zephyrus|flow|strix(?![\s-]{0,2}(?:(?:oled|qd[\s-]{0,2}oled)[\s-]{0,2})?xg))|tuf[\s-]{0,2}(?:gaming[\s-]{0,2}(?:a\d{2}|f\d{2}|dash)|dash[\s-]{0,2}f\d{2})|legion[\s-]{0,2}(?:[579]i?|pro|slim|go|s\d{1,2}i?|[ry][79]\d{3}[a-z]?)|predator[\s-]{0,2}(?:helios|triton)|nitro[\s-]{0,2}(?:5|16|17|v(?![a-z])(?:[\s-]{0,2}\d{1,2})?)|xps[\s-]{0,2}\d{2}|(?<!rog[\s-])swift[\s-]{0,2}(?:go|edge|x[\s-]{0,2}1[46]|(?:1|3|5|7|14|16)(?![\p{L}\d]|"|''))|proart[\s-]{0,2}(?:p\d{2}|px\d{2}|pz\d{2}|studiobook)|omen[\s-]{0,2}1[4-7][a-z]?|zenbook|vivo[\s-]{0,2}book|thinkpad|ideapad|inspiron|latitude|vostro|pavilion|envy|elitebook|probook|victus|katana|cyborg|stealth|raider|razer[\s-]{0,2}blade|lg[\s-]{0,2}gram(?![\s-]{0,2}\+view)|surface[\s-]{0,2}(?:laptop|pro|book|go)|ryzen[\s-]{0,2}ai|core[\s-]{0,2}i[3579]|core[\s-]{0,2}ultra|geforce[\s-]{0,2}rtx|rtx[\s-]{0,2}\d{4}|máy[\s-]{0,2}lọc[\s-]{0,2}(?:không[\s-]{0,2})?khí|may[\s-]{0,2}loc[\s-]{0,2}(?:khong[\s-]{0,2})?khi|air[\s-]{0,2}purifier|máy[\s-]{0,2}giặt|may[\s-]{0,2}giat|tủ[\s-]{0,2}lạnh|tu[\s-]{0,2}lanh|điều[\s-]{0,2}hòa|điều[\s-]{0,2}hoà|dieu[\s-]{0,2}hoa|máy[\s-]{0,2}lạnh|may[\s-]{0,2}lanh|tivi|smart[\s-]{0,2}tv|google[\s-]{0,2}tv|android[\s-]{0,2}tv|4k[\s-]{0,2}tv|8k[\s-]{0,2}tv|uhd[\s-]{0,2}tv|mini[\s-]{0,2}led[\s-]{0,2}tv|oled[\s-]{0,2}tv|qled[\s-]{0,2}tv|bravia|galaxy[\s-]{0,2}(?:s\d{1,3}|z[\s-]{0,2}fold|z[\s-]{0,2}flip|z[\s-]{0,2}\d|a\d{1,3}|m\d{1,3}|tab|watch|buds)|xiaomi[\s-]{0,2}1\d[a-z]?(?![\s-]{0,2}(?:inch|in(?![\p{L}\d])|"|''|″))|redmi|poco|oneplus|pixel[\s-]{0,2}\d|honor[\s-]{0,2}magic|honor[\s-]{0,2}(?:magic[\s-]{0,2})?pad|oppo|vivo(?![\s-]{0,2}(?:view|display))|realme|matepad|xiaomi[\s-]{0,2}pad|redmi[\s-]{0,2}pad|garmin|apple[\s-]{0,2}watch|galaxy[\s-]{0,2}watch|amazfit|jbl[\s-]{0,2}tour|smartwatch|đồng[\s-]{0,2}hồ|tai[\s-]{0,2}nghe|airpods|earbuds?|sạc[\s-]{0,2}dự[\s-]{0,2}phòng|sac[\s-]{0,2}du[\s-]{0,2}phong|pin[\s-]{0,2}dự[\s-]{0,2}phòng|pin[\s-]{0,2}du[\s-]{0,2}phong|power[\s-]{0,2}bank|màn[\s-]{0,2}hình[\s-]{0,2}android|man[\s-]{0,2}hinh[\s-]{0,2}android|dvd[\s-]{0,2}android|carplay|zestech|gotech|oledpro|bravigo|máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|ô[\s-]{0,2}tô|o[\s-]{0,2}to|xe[\s-]{0,2}hơi|xe[\s-]{0,2}hoi|android[\s-]{0,2}box|thay[\s-]{0,2}màn[\s-]{0,2}hình|thay[\s-]{0,2}man[\s-]{0,2}hinh|màn[\s-]{0,2}hình[\s-]{0,2}(?:thay[\s-]{0,2}thế|thay[\s-]{0,2}the|zin|bóc[\s-]{0,2}máy|boc[\s-]{0,2}may|linh[\s-]{0,2}kiện|linh[\s-]{0,2}kien|điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|laptop|iphone|ipad)|man[\s-]{0,2}hinh[\s-]{0,2}(?:thay[\s-]{0,2}the|zin|boc[\s-]{0,2}may|linh[\s-]{0,2}kien|dien[\s-]{0,2}thoai|laptop|iphone|ipad)|ép[\s-]{0,2}kính|ep[\s-]{0,2}kinh|giá[\s-]{0,2}treo|gia[\s-]{0,2}treo|tay[\s-]{0,2}(?:đỡ|do|nâng|nang)|arm[\s-]{0,2}màn[\s-]{0,2}hình|arm[\s-]{0,2}man[\s-]{0,2}hinh|chân[\s-]{0,2}đế[\s-]{0,2}rời|chan[\s-]{0,2}de[\s-]{0,2}roi|dán[\s-]{0,2}màn[\s-]{0,2}hình|dan[\s-]{0,2}man[\s-]{0,2}hinh|kính[\s-]{0,2}cường[\s-]{0,2}lực|kinh[\s-]{0,2}cuong[\s-]{0,2}luc|miếng[\s-]{0,2}dán|mieng[\s-]{0,2}dan|tấm[\s-]{0,2}bảo[\s-]{0,2}vệ|tam[\s-]{0,2}bao[\s-]{0,2}ve|đèn[\s-]{0,2}treo[\s-]{0,2}màn[\s-]{0,2}hình|den[\s-]{0,2}treo[\s-]{0,2}man[\s-]{0,2}hinh|monitor[\s-]{0,2}(?:arm|mount|stand|light[\s-]{0,2}bar|riser|hood|protector|cable)|screen[\s-]{0,2}protectors?|baby[\s-]{0,2}monitor|blood[\s-]{0,2}pressure[\s-]{0,2}monitor|heart[\s-]{0,2}rate[\s-]{0,2}monitor|máy[\s-]{0,2}đo[\s-]{0,2}huyết[\s-]{0,2}áp|may[\s-]{0,2}do[\s-]{0,2}huyet[\s-]{0,2}ap)(?![\p{L}\d])/iu.test(
      t
    ) ||
    hasNonMonitorCameraMention(t) ||
    hasStandaloneMonitorCable(t) ||
    hasNonMonitorLaptopMention(t);
  if (
    !isNonMonitorItem &&
    (/(?<![\p{L}\d])(?:màn[\s-]{0,2}hình[\s-]{0,2}(?:máy[\s-]{0,2}tính|pc|gaming|đồ[\s-]{0,2}họa|đồ[\s-]{0,2}hoạ|chuyên[\s-]{0,2}đồ[\s-]{0,2}họa|văn[\s-]{0,2}phòng|rời|di[\s-]{0,2}động|chơi[\s-]{0,2}game|ultrawide|tương[\s-]{0,2}tác)|man[\s-]{0,2}hinh[\s-]{0,2}(?:may[\s-]{0,2}tinh|pc|gaming|do[\s-]{0,2}hoa|chuyen[\s-]{0,2}do[\s-]{0,2}hoa|van[\s-]{0,2}phong|roi|di[\s-]{0,2}dong|choi[\s-]{0,2}game|ultrawide|tuong[\s-]{0,2}tac)|(?:gaming|ultrawide|computer|pc|curved|oled|4k|2k|fhd|full[\s-]{0,2}hd|qhd|wqhd|uhd|portable|ips|led|lcd|va|tn|\d{2,3}[\s-]{0,2}hz)[\s-]{0,2}monitors?|apple[\s-]{0,2}(?:studio[\s-]{0,2}display|pro[\s-]{0,2}display[\s-]{0,2}xdr)|ultrasharp|zenscreen|odyssey[\s-]{0,2}(?:g\d[a-z0-9-]{0,12}|neo|oled|ark)|proart(?:[\s-]{0,2}display|[\s-]{0,2}pa(?:2[2-9]|3[0-9])[a-z0-9-]{1,13})|tuf[\s-]{0,2}gaming[\s-]{0,2}vg\d[a-z0-9-]{0,12}|rog[\s-]{0,2}(?:strix|swift)[\s-]{0,2}(?:(?:oled|qd[\s-]{0,2}oled)[\s-]{0,2})?(?:xg|pg)\d[a-z0-9-]{0,12}|ultragear|benq[\s-]{0,2}(?:mobiuz|(?:pd|sw|gw|ex)\d[a-z0-9-]{0,12}|zowie[\s-]{0,2}xl\d[a-z0-9-]{0,12})|zowie[\s-]{0,2}xl\d[a-z0-9-]{0,12}|viewsonic[\s-]{0,2}(?:vx|vg|va|vp|xg|omni)\d[a-z0-9-]{0,12}|aoc[\s-]{0,2}(?:(?:24g|27g|q27g|cu34|c24g|c27g|ag|24b|27b)[a-z0-9-]{0,12}|agon)|msi[\s-]{0,2}(?:optix|modern[\s-]{0,2}md\d[a-z0-9-]{0,12}|pro[\s-]{0,2}mp\d[a-z0-9-]{0,12}|g(?:2[4-9]|3[0-9])\d{0,2}[a-z][a-z0-9-]{0,12}|(?:mpg|mag)[\s-]{0,2}(?:(?:2[4-9]|3[0-9]|4[0-9])\d[a-z0-9-]{0,12}|artymis|qd[\s-]{0,2}oled|qr[a-z0-9-]{0,10}|cq[a-z0-9-]{0,10}|curv[a-z0-9-]{0,10}))|gigabyte[\s-]{0,2}(?:m27|m28|m32|g24|g27|g32|gs27|gs32|fo\d|fi\d|aorus[\s-]{0,2}(?:fo|fi|fv|co))[a-z0-9-]{0,12}|dell[\s-]{0,2}(?:ultrasharp|u|p|s|e|g|se|aw)(?:19|2[0-9]|3[0-9]|4[0-9])\d{2}[a-z0-9-]{0,12}|alienware[\s-]{0,2}aw\d{4}[a-z0-9-]{0,12}|lg[\s-]{0,2}(?:(?:2[2-9]|3[0-8])(?:up|uk|ul|un|uq)[a-z0-9-]{0,12}|(?:2[2-9]|3[0-9]|4[0-9])(?:gp|gn|gr|gs|gq|gl|gx|mr|mp|mn|ba|bp|bq|wq|wn|wp|sr|bn)[a-z0-9-]{0,12}|dualup|ergo)|philips[\s-]{0,2}(?:evnia|(?:2[2-9]|3[0-9]|4[0-9])[a-z]\d[a-z0-9-]{0,12})|hkc[\s-]{0,2}(?:mg|mb|ant|gs|g\d)[a-z0-9-]{0,12}|ktc[\s-]{0,2}(?:h|m|g)\d{2}[a-z0-9-]{0,12}|acer[\s-]{0,2}(?:nitro[\s-]{0,2}(?:vg|xv|kg|ed|qg|xf)|predator[\s-]{0,2}(?:xb|x(?:2[4-9]|3[0-9]|4[0-9])|cg)|(?:aspire[\s-]{0,2})?s2[0-9]\d|(?:ka|ek|sa)\d{3})[a-z0-9-]{0,12}|lenovo[\s-]{0,2}(?:thinkvision|legion[\s-]{0,2}(?:r|y|g)(?:2[4-9]|3[0-9]|4[0-9])[a-z][a-z0-9-]{0,12}|loq[\s-]{0,2}(?:2[2-9]|3[0-9])[a-z0-9-]{0,12})|loq[\s-]{0,2}(?:2[2-9]|3[0-9])(?:g\d{1,2}[a-z]?|-\d{1,2})[a-z0-9-]{0,8}|hp[\s-]{0,2}(?:omen[\s-]{0,2}(?:2[4-9]|3[0-9])[a-z][a-z0-9-]{0,12}|(?:e|m|z)(?:2[2-9]|3[0-9])[a-z0-9-]{0,10})|xiaomi[\s-]{0,2}(?:mi[\s-]{0,2})?(?:desktop[\s-]{0,2}monitor|gaming[\s-]{0,2}monitor|curved[\s-]{0,2}gaming[\s-]{0,2}monitor|(?:g24|g27|a24|a27|p27)[a-z0-9-]{0,12}))(?![\p{L}\d])/iu.test(
      t
    ) ||
      /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)(?![\p{L}\d])/iu.test(
        t
      ))
  ) {
    return 'monitors';
  }
  if (
    /macbook|galaxy[\s-]{0,2}book(?![a-z])|thinkpad|ideapad|legion|\bthinkbook\b|vivo\s*book|zenbook|\bexpertbook\b|rog\s*(?:strix|zephyrus|flow)|tuf\s*(?:gaming|dash)|inspiron|\bxps\b|latitude|\bvostro\b|pavilion|envy|victus|omen|\bprobook\b|\belitebook\b|\bomnibook\b|\btravelmate\b|nitro\s*(?:v(?:\s*\d|\b)|\d)|swift|predator|\bkatana\b|\bcyborg\b|\bmatebook\b|\bmagicbook\b|surface\s*laptop|\blaptop\b|máy\s*tính\s*xách\s*tay|ultrabook/i.test(
      t
    ) ||
    hasLoqLaptopMention(t) ||
    hasAspireLaptopMention(t) ||
    hasMsiModernLaptopMention(t) ||
    hasMsiPrestigeLaptopMention(t) ||
    hasLenovoYogaLaptopMention(t)
  ) {
    return 'laptops';
  }
  if (
    /\bipad\b|galaxy\s*tab|samsung\s{1,2}tab(?:[sa]\d{1,2}(?![a-z\d])|(?![a-z]))|xiaomi\s*pad|redmi\s*pad|(?:oppo|vivo|oneplus|one\s*plus|poco|realme)[\s-]{0,2}pad(?![a-z])|\bmi\s*pad\b|(?<![a-z])(?:huawei)?mate(?:pad|\s{1,2}pad(?![a-z]))|lenovo\s*tab|yoga[\s-]{0,2}(?:smart[\s-]{0,2})?tab\d*|tab[\s-]{0,2}yoga|yoga[\s-]{0,2}pad|honor[\s-]{0,2}(?:magic[\s-]{0,2})?pad|magicpad|surface\s*pro|máy\s*tính\s*bảng|\btablet\b/i.test(
      t
    )
  ) {
    return 'tablets';
  }
  if (
    /(?<![\p{L}\d])(?:máy\s*lọc\s*(?:không\s*)?khí|air\s*purifier|lọc\s*không\s*khí)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'air-purifiers';
  }
  if (
    /(?<![\p{L}\d])(?:máy\s*giặt(?:\s*sấy)?|washing\s*machine|washer(?:\s*dryer)?)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'washing-machines';
  }
  if (/(?<![\p{L}\d])(?:tủ\s*lạnh|refrigerator|fridge)(?![\p{L}\d])/iu.test(t)) {
    return 'refrigerators';
  }
  if (
    /(?<![\p{L}\d])(?:điều\s*hòa|điều\s*hoà|máy\s*lạnh|air\s*conditioner|split\s*ac)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'air-conditioners';
  }
  const tTv = stripServiceMentions(t).toLowerCase();
  if (
    (/(?<![\p{L}\d])tivi(?![\p{L}\d])/iu.test(tTv) ||
      // A Samsung title that names only the model code ("Samsung AI Crystal 4K 55U8500H",
      // "Samsung UA55DU7700") is a TV too, not the phone default (DOS/Rate#2277).
      (/(?<![\p{L}\d])samsung(?![\p{L}\d])/iu.test(tTv) && SAMSUNG_TV_CODE_IN_TITLE_RE.test(tTv)) ||
      /(?<![\p{L}\d])(?:smart|google|android|qled|oled|mini\s*led|4k|8k)\s*tv(?![\p{L}\d])/iu.test(
        tTv
      )) &&
    !/(?<![\p{L}\d])(?:apple\s*tv|tv\s*box|android\s*tv\s*box|mi\s*tv\s*stick|chromecast)(?![\p{L}\d])/iu.test(
      tTv
    )
  ) {
    return 'tvs';
  }
  // Wave E6 cameras exclude smartphones, dashcams, security/IP/Wi-Fi cameras, webcams,
  // drones, Bravia TVs, and standalone lenses/flashes/gimbals/cages/tripods/bags/filters (DOS/Rate#1976).
  // All repetitions are strictly bounded to prevent polynomial ReDoS (CodeQL).
  const cameraOpenerText = stripCameraLeadingRetailPrefix(t);
  const opensWithCameraNoun = CAMERA_BODY_NOUN_OPENER_RE.test(cameraOpenerText);
  const opensWithCameraBody =
    opensWithCameraNoun || CAMERA_BODY_LINE_OPENER_RE.test(cameraOpenerText);
  const isNonCameraItem =
    /(?<![\p{L}\d])(?:điện[\s-]{0,2}thoại|dien[\s-]{0,2}thoai|smartphone|iphone|ipad|macbook|laptop|máy[\s-]{0,2}tính[\s-]{0,2}(?:xách[\s-]{0,2}tay|bảng)|tablet|galaxy[\s-]{0,2}(?:s\d{1,3}|z[\s-]{0,2}fold|z[\s-]{0,2}flip|z[\s-]{0,2}\d|a\d{1,3}|m\d{1,3}|tab|watch|buds)|redmi|poco|oppo|vivo|realme|smartwatch|đồng[\s-]{0,2}hồ|tai[\s-]{0,2}nghe|airpods|tivi|bravia|qd[\s-]{0,2}oled|smart[\s-]{0,2}tv|oled[\s-]{0,2}tv|qled[\s-]{0,2}tv|4k[\s-]{0,2}tv|8k[\s-]{0,2}tv|uhd[\s-]{0,2}tv|google[\s-]{0,2}tv|android[\s-]{0,2}tv|mini[\s-]{0,2}led[\s-]{0,2}tv|(?:4[0-9]|5[0-9]|6[0-9]|7[0-9]|8[0-9]|9[0-9])[\s-]{0,2}(?:inch|in(?![\p{L}\d])|"|'')|màn[\s-]{0,2}hình[\s-]{0,2}(?:máy[\s-]{0,2}tính|pc|gaming|cong)|man[\s-]{0,2}hinh[\s-]{0,2}(?:may[\s-]{0,2}tinh|pc|gaming|cong)|camera[\s-]{0,2}(?:hành[\s-]{0,2}trình|hanh[\s-]{0,2}trinh|an[\s-]{0,2}ninh|giám[\s-]{0,2}sát|giam[\s-]{0,2}sat|wifi|wi-fi|ip|quan[\s-]{0,2}sát|quan[\s-]{0,2}sat|ngoài[\s-]{0,2}trời|ngoai[\s-]{0,2}troi|trong[\s-]{0,2}nhà|trong[\s-]{0,2}nha|lùi|lui|ô[\s-]{0,2}tô|o[\s-]{0,2}to|xe[\s-]{0,2}hơi|xe[\s-]{0,2}hoi|xe[\s-]{0,2}máy|xe[\s-]{0,2}may|nội[\s-]{0,2}soi|noi[\s-]{0,2}soi|cửa|chuông[\s-]{0,2}cửa|360[\s-]{0,2}(?:wifi|trong[\s-]{0,2}nhà|trong[\s-]{0,2}nha|ngoài[\s-]{0,2}trời|ngoai[\s-]{0,2}troi|ezviz|imou|tapo|xiaomi|yoosee))|dash[\s-]{0,2}cam|dashcam|cctv|security[\s-]{0,2}camera|ip[\s-]{0,2}camera|ezviz|imou|tapo[\s-]{0,2}c\d|yoosee|hikvision|dahua|kbvision|webcam|web[\s-]{0,2}cam|flycam|drone|mavic|đồ[\s-]{0,2}chơi|do[\s-]{0,2}choi|trẻ[\s-]{0,2}em|tre[\s-]{0,2}em|cho[\s-]{0,2}bé|cho[\s-]{0,2}be)(?![\p{L}\d])/iu.test(
      t
    ) ||
    hasCameraAccessoryCompatibility(t) ||
    /^\s{0,4}(?:(?:\[[^\]]{0,40}\]|\([^)]{0,40}\)|【[^】]{0,40}】)\s{0,4}){0,3}(?:ống[\s-]{0,2}kính|ong[\s-]{0,2}kinh|lens|chân[\s-]{0,2}máy|chan[\s-]{0,2}may|tripods?|monopods?|gimbals?|túi[\s-]{0,2}(?:đựng[\s-]{0,2})?máy[\s-]{0,2}ảnh|tui[\s-]{0,2}(?:dung[\s-]{0,2})?may[\s-]{0,2}anh|ba[\s-]{0,2}lô[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}máy[\s-]{0,2}ảnh|balo[\s-]{0,2}may[\s-]{0,2}anh|thẻ[\s-]{0,2}nhớ|the[\s-]{0,2}nho|memory[\s-]{0,2}cards?|kính[\s-]{0,2}lọc|kinh[\s-]{0,2}loc|filters?|lens[\s-]{0,2}hoods?|hood|loa[\s-]{0,2}che[\s-]{0,2}nắng|ngàm[\s-]{0,2}chuyển|ngam[\s-]{0,2}chuyen|mount[\s-]{0,2}adapters?|pin[\s-]{0,2}(?:rời|roi|sạc|sac|dự[\s-]{0,2}phòng|du[\s-]{0,2}phong|máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh)|sạc[\s-]{0,2}rời|sac[\s-]{0,2}roi|đèn[\s-]{0,2}flash|den[\s-]{0,2}flash|tủ[\s-]{0,2}chống[\s-]{0,2}ẩm|tu[\s-]{0,2}chong[\s-]{0,2}am|nắp[\s-]{0,2}(?:ống[\s-]{0,2}kính|lens|body)|khung[\s-]{0,2}bảo[\s-]{0,2}vệ|khung[\s-]{0,2}bao[\s-]{0,2}ve|cage|ốp|miếng[\s-]{0,2}dán|dây[\s-]{0,2}đeo)(?![\p{L}\d])/iu.test(
      t
    ) ||
    (!opensWithCameraNoun && CAMERA_NON_LENS_ACCESSORY_RE.test(t)) ||
    (!opensWithCameraBody &&
      (CAMERA_LENS_WORD_RE.test(t) || isBareStandaloneLens(t, opensWithCameraBody)));
  if (
    !isNonCameraItem &&
    /(?<![\p{L}\d])(?:máy[\s-]{0,2}ảnh|may[\s-]{0,2}anh|mirrorless|dslr|action[\s-]{0,2}cam(?:era)?|camera[\s-]{0,2}(?:hành[\s-]{0,2}động|hanh[\s-]{0,2}dong|thể[\s-]{0,2}thao|the[\s-]{0,2}thao)|máy[\s-]{0,2}quay[\s-]{0,2}(?:phim|vlog|cầm[\s-]{0,2}tay|hành[\s-]{0,2}động|360)|gopro[\s-]{0,2}(?:hero(?:[\s-]{0,2}(?:\d[a-z0-9-]{0,8}|max|mini|black))?|max)|dji[\s-]{0,2}(?:osmo[\s-]{0,2}(?:action|pocket)|action[\s-]{0,2}\d[a-z0-9-]{0,8}|pocket[\s-]{0,2}\d[a-z0-9-]{0,8})|insta360[\s-]{0,2}(?:x\d[a-z0-9-]{0,8}|ace|go[\s-]{0,2}\d[a-z0-9-]{0,8}|one[\s-]{0,2}(?:rs|r|x))|sony[\s-]{0,2}(?:alpha|a(?!(?:80|90|95)[jklm](?![\p{L}\d]))\d[a-z0-9-]{0,10}|zv-[a-z0-9-]{1,12}|fx\d[a-z0-9-]{0,8}|rx\d[a-z0-9-]{0,8}|ilce-[a-z0-9-]{1,12}|dsc-[a-z0-9-]{1,12})|canon[\s-]{0,2}(?:eos|powershot|ixus)|fujifilm[\s-]{0,2}(?:x(?:-[a-z0-9-]{1,12}|(?![fc]\d{1,3}(?:[\s-]{0,2}-[\s-]{0,2}\d{1,3})?[\s-]{0,2}mm)[a-z]\d{1,3}[a-z0-9-]{0,8}|100[a-z0-9]{0,4})|gfx[\s-]{0,2}\d[a-z0-9-]{0,8}|instax)|nikon[\s-]{0,2}(?:z[\s-]{0,2}(?!(?:\d{1,3}[\s-]{0,2}-[\s-]{0,2})?\d{1,3}(?:[.,]\d)?[\s-]{0,2}mm(?![\p{L}\d]))\d[a-z0-9-]{0,8}|z[\s-]{0,2}fc?|d\d{3}[a-z0-9-]{0,8}|coolpix)|(?:panasonic[\s-]{0,2})?lumix[\s-]{0,2}(?:s|g|gh|gx|tz|lx)\d[a-z0-9-]{0,10}|om[\s-]{0,2}system[\s-]{0,2}om-\d[a-z0-9-]{0,8}|olympus[\s-]{0,2}(?:om-d|pen[\s-]{0,2}e-[a-z0-9-]{1,10}|tg-\d[a-z0-9-]{0,8})|leica[\s-]{0,2}(?:(?:q|m|sl)\d[a-z0-9-]{0,8}|d-lux|sofort)|ricoh[\s-]{0,2}gr[\s-]{0,2}(?:iii|ii|3|2)[a-z0-9-]{0,8})(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'cameras';
  }
  if (
    /(?<![\p{L}\d])(?:homestay|farmstay|nhà\s*nghỉ\s*dưỡng|căn\s*hộ\s*dịch\s*vụ|villa\s*nghỉ\s*dưỡng|lưu\s*trú)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'homestays';
  }
  if (/(?<![\p{L}\d])(?:khách\s*sạn|hotel|resort|khu\s*nghỉ\s*dưỡng)(?![\p{L}\d])/iu.test(t)) {
    return 'hotels';
  }
  if (
    /(?<![\p{L}\d])(?:nhà\s*hàng|quán\s*ăn|quán\s*(?:phở|bún|cơm|lẩu|nướng|ốc|nhậu|hải\s*sản|chay)|buffet|bistro|steakhouse|restaurant)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'restaurants';
  }
  if (
    /(?<![\p{L}\d])(?:quán\s*(?:cà\s*phê|cafe|coffee|trà\s*sữa|trà\s*chanh)|tiệm\s*(?:cà\s*phê|trà|bánh)|coffee\s*(?:house|shop|roastery)|highlands\s*coffee|the\s*coffee\s*house|phúc\s*long|starbucks|katinat|trung\s*nguyên\s*legend)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'cafes';
  }
  if (
    /(?<![\p{L}\d])(?:sữa\s*(?:bột|công\s*thức|non|cho\s*bé|tắm\s*gội\s*cho\s*bé)|tã\s*(?:dán|quần|giấy|bỉm|sơ\s*sinh|em\s*bé)|bỉm\s*(?:dán|quần|sơ\s*sinh|em\s*bé|\p{L}+)|bình\s*sữa|núm\s*ti|máy\s*hút\s*sữa|máy\s*tiệt\s*trùng\s*bình\s*sữa|máy\s*hâm\s*sữa|xe\s*đẩy\s*(?:cho\s*bé|em\s*bé|gấp\s*gọn)|ghế\s*ăn\s*dặm|địu\s*em\s*bé|cũi\s*(?:cho\s*bé|trẻ\s*em)|baby\s*formula|diapers?|mẹ\s*&\s*bé)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'mother-baby';
  }
  if (
    /(?<![\p{L}\d])(?:thực\s*phẩm\s*chức\s*năng|thực\s*phẩm\s*bảo\s*vệ\s*sức\s*khỏe|viên\s*uống|bột\s*uống|nước\s*uống\s*collagen|bổ\s*sung\s*(?:vitamin|canxi|sắt|kẽm|omega|collagen|d3|k2)|omega[\s-]*3|dầu\s*cá|fish\s*oil|probiotic|men\s*vi\s*sinh|collagen\s*(?:uống|viên|nước|bột|peptide)|glucosamine|multivitamin|d3\s*k2|whey\s*protein|creatine)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'supplements';
  }
  if (
    /(?<![\p{L}\d])(?:mỹ\s*phẩm|kem\s*(?:chống\s*nắng|dưỡng(?:\s*ẩm|\s*da|\s*trắng|\s*mắt)?|nền|trị\s*mụn|tay|body)|serum|sữa\s*rửa\s*mặt|nước\s*tẩy\s*trang|tẩy\s*trang|toner|nước\s*hoa\s*hồng|mặt\s*nạ(?:\s*dưỡng|\s*giấy|\s*ngủ)?|son\s*(?:môi|dưỡng|lì|kem|thỏi)|phấn\s*(?:nước|phủ|má)|bút\s*(?:kẻ\s*(?:mắt|mày)|chì\s*kẻ\s*(?:mày|mắt|môi))|miếng\s*dán\s*(?:mụn|lột\s*mụn|trắng\s*răng)|sunscreen|cleanser|moisturizer|retinol|niacinamide|hyaluronic\s*acid)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'cosmetics';
  }
  if (/(?<![\p{L}\d])vitamin\s*(?:c|d\d*|e|b\d*|tổng\s*hợp)(?![\p{L}\d])/iu.test(t)) {
    return 'supplements';
  }
  // Wave E5 places run after Wave E3 retail checks and reject retail product nouns
  // (e.g. gym bags/mats/gloves/shakers/supplements, oral-care devices/consumables,
  // exercise machines, spa skincare/beauty devices, English textbooks/flashcards/pens/toys)
  // while keeping Vietnamese district names like Tan Binh / Binh Thanh unblocked
  // (DOS/Rate#1937, DOS/Rate#1943, DOS/Rate#1968).
  const hasRetailEssentialOil =
    /(?<![\p{L}\d])(?:tinh\s*dầu|tinh\s*dau)(?![\p{L}\d])/iu.test(t) &&
    (/(?<![\p{L}\d])(?:chai|lọ|(?:\d+\s*)?(?:ml|lít|lit)|máy\s*xông|may\s*xong|đèn\s*xông|den\s*xong)(?![\p{L}\d])/iu.test(
      t
    ) ||
      !/(?<![\p{L}\d])(?:spa|massage|mát\s*xa|thẩm\s*mỹ|tham\s*my|clinic)(?![\p{L}\d])/iu.test(t));
  const isWaveE5RetailProduct =
    hasRetailEssentialOil ||
    /(?<![\p{L}\d])(?:túi|thảm|găng|bình\s*(?:lắc|nước|giữ\s*nhiệt|thể\s*thao|uống|xịt|đựng|tập)|shaker|dây|whey|creatine|protein|bcaa|bàn\s*chải|máy\s*tăm|tăm\s*nước|miếng\s*dán|kem|gel|nước\s*súc\s*miệng|chỉ\s*nha\s*khoa|tăm\s*chỉ|sáp\s*(?:nha\s*khoa|wax)|xịt\s*(?:thơm\s*miệng|khoáng)|xit\s*khoang|bột\s*(?:tẩy\s*trắng|trắng\s*răng|đánh\s*răng|protein|whey)|máng\s*(?:tẩy\s*trắng|chống\s*nghiến)|tạ\s*(?:tay|đơn|đòn|ấm|bánh|chân|tập)|đai\s*(?:lưng|tập|kháng\s*lực|quấn)|khăn\s*(?:tập|gym|lau)|(?:quần|áo|giày)\s*(?:tập|gym|yoga|thể\s*thao)|bóng\s*(?:tập|yoga)|gạch\s*yoga|xà\s*đơn|máy\s*(?:chạy\s*bộ|tập|massage|mát\s*xa|triệt\s*lông|rửa\s*mặt|xông\s*(?:mặt|hơi)|hút\s*mụn|nâng\s*cơ|đẩy\s*tinh\s*chất|làm\s*đẹp|chăm\s*sóc\s*da|cạo\s*râu|sấy\s*tóc|uốn\s*tóc|phiên\s*dịch|học\s*tiếng\s*anh|đọc\s*sách|nghe\s*tiếng\s*anh)|may\s*(?:chay\s*bo|tap|massage|mat\s*xa|triet\s*long|rua\s*mat|xong\s*(?:mat|hoi)|hut\s*mun|nang\s*co|lam\s*dep|phien\s*dich|hoc\s*tieng\s*anh)|giàn\s*(?:tạ|tập)|(?<!khong\s)(?<!thoi\s)(?<!không\s)(?<!thời\s)gian\s*(?:ta|tap)|xe\s*đạp\s*tập|xe\s*dap\s*tap|ghế\s*(?:tập|đẩy\s*tạ|massage)|ghe\s*(?:tap|day\s*ta|massage)|giường\s*(?:spa|massage|gội)|giuong\s*(?:spa|massage|goi)|serum|lotion|toner|essence|ampoule|dầu\s*(?:massage|gội|xả|dưỡng)|dau\s*(?:massage|goi|xa|duong)|mặt\s*nạ|mat\s*na|sữa\s*(?:dưỡng|tắm|rửa\s*mặt)|sua\s*(?:duong|tam|rua\s*mat)|tẩy\s*tế\s*bào\s*chết|tay\s*te\s*bao\s*chet|nước\s*hoa|nuoc\s*hoa|(?:kem|bột|bot|sữa|sua|set|hũ|hu|tuýp|tuyp|chai)\s*(?:ủ\s*trắng|u\s*trang)|tắm\s*trắng\s*(?:tại\s*nhà|body)|đèn\s*(?:led\s*spa|chiếu\s*sinh\s*học|xông\s*tinh\s*dầu)|bồn\s*(?:ngâm\s*chân|tắm\s*spa)|(?:cây|thanh)\s*lăn|miếng\s*lột|wax\s*lông|bộ\s*dụng\s*cụ\s*(?:nặn\s*mụn|spa|làm\s*đẹp)|nến\s*thơm|muối\s*tắm|đá\s*massage|facial\s*(?:steamer|device|roller|brush|mask)|(?:eye|sheet|face)\s*mask|massage\s*(?:gun|chair|oil|machine)|epilator|ipl\s*device|sách|sach|(?:sách|sach|bộ|bo|cuốn|cuon|tập|tap|combo)\s*(?:giáo\s*trình|giao\s*trinh)|^\s*(?:giáo\s*trình|giao\s*trinh)|tài\s*liệu\s*(?:luyện\s*thi|ôn\s*thi|học|tiếng\s*anh|ielts|toeic)|tai\s*lieu\s*(?:luyen\s*thi|on\s*thi|hoc|tieng\s*anh|ielts|toeic)|từ\s*điển|tu\s*dien|flash\s*cards?|thẻ\s*(?:học|từ\s*vựng|flashcard)|the\s*(?:hoc|tu\s*vung)|bút\s*(?:chấm\s*đọc|thông\s*minh|dịch|scan|từ\s*điển)|but\s*(?:cham\s*doc|thong\s*minh|dich|scan)|bảng\s*(?:chữ\s*cái|học\s*tiếng\s*anh)|đồ\s*chơi|do\s*choi|truyện\s*(?:song\s*ngữ|tiếng\s*anh|tranh)|truyen\s*(?:song\s*ngu|tieng\s*anh)|vở\s*(?:tập\s*viết|bài\s*tập|ghi\s*chép)|vo\s*(?:tap\s*viet|bai\s*tap)|bộ\s*(?:sách|đề\s*thi|thẻ\s*học|tài\s*liệu)|bo\s*(?:sach|de\s*thi|the\s*hoc)|textbooks?|workbooks?|dictionar(?:y|ies)|(?:talking|speaking)\s*pen|learning\s*toys?|toothbrush|flosser|mouthwash|toothpaste|gym\s*bag|yoga\s*mat)(?![\p{L}\d])/iu.test(
      t
    );
  if (
    !isWaveE5RetailProduct &&
    (/(?<![\p{L}\d])(?:phòng\s*khám\s*(?:nha|răng)|trung\s*tâm\s*nha\s*khoa|bệnh\s*viện\s*răng\s*hàm\s*mặt|hệ\s*thống\s*nha\s*khoa|he\s*thong\s*nha\s*khoa|nha\s*khoa\s*(?:quốc\s*tế|thẩm\s*mỹ)|dental\s*(?:clinic|center|centre|hospital))(?![\p{L}\d])/iu.test(
      t
    ) ||
      /^\s*nha\s*khoa(?![\p{L}\d])/iu.test(t))
  ) {
    return 'dental-clinics';
  }
  if (
    !isWaveE5RetailProduct &&
    /(?<![\p{L}\d])(?:phòng\s*(?:tập\s*)?(?:gym|thể\s*hình|fitness)|trung\s*tâm\s*(?:thể\s*hình|fitness|gym)|(?:fitness|gym)\s*(?:center|centre|club)|california\s*fitness|citi\s*gym|elite\s*fitness|get\s*fit\s*gym|the\s*new\s*gym|swequity)(?![\p{L}\d])/iu.test(
      t
    )
  ) {
    return 'gyms-fitness';
  }
  if (
    !isWaveE5RetailProduct &&
    (/(?<![\p{L}\d])(?:thẩm\s*mỹ\s*viện|tham\s*my\s*vien|viện\s*thẩm\s*mỹ|vien\s*tham\s*my|bệnh\s*viện\s*thẩm\s*mỹ|benh\s*vien\s*tham\s*my|trung\s*tâm\s*thẩm\s*mỹ|trung\s*tam\s*tham\s*my|hệ\s*thống\s*(?:thẩm\s*mỹ|spa)|he\s*thong\s*(?:tham\s*my|spa)|phòng\s*khám\s*(?:da\s*liễu\s*thẩm\s*mỹ|thẩm\s*mỹ)|tmv\s*(?:thu\s*c[uú]c|kangnam|ng[oọ]c\s*dung|mailisa)|spa\s*(?:chăm\s*sóc\s*da|làm\s*đẹp|trị\s*mụn|massage|thư\s*giãn|dưỡng\s*sinh|thẩm\s*mỹ|clinic)|(?:beauty|aesthetic|skincare|day)\s*(?:spa|clinic|salon)|thu\s*c[uú]c\s*(?:clinic|spa|thẩm\s*mỹ)|thẩm\s*mỹ\s*(?:thu\s*c[uú]c|kangnam|ng[oọ]c\s*dung|mailisa)|ng[oọ]c\s*dung\s*(?:clinic|spa|beauty)|seoul\s*center|g[aà]\s*spa|hasaki\s*clinic(?:\s*(?:&|and|và)\s*spa)?|hasaki\s*spa|shynh\s*house|menard\s*(?:facial\s*salon|spa|beauty)|(?:(?:thẩm\s*mỹ|tham\s*my|viện|vien|spa|clinic)\s*mailisa|mailisa\s*(?:thẩm\s*mỹ|tham\s*my|spa|clinic|viện|vien))|kangnam\s*(?:clinic|spa|hospital|thẩm\s*mỹ))(?![\p{L}\d])/iu.test(
      t
    ) ||
      /^\s*(?:spa|thẩm\s*mỹ\s*viện|viện\s*thẩm\s*mỹ)(?![\p{L}\d])/iu.test(t))
  ) {
    return 'spas-aesthetics';
  }
  const isNonEnglishLanguageCenter =
    /(?<![\p{L}\d])(?:tiếng\s*(?:nhật|hàn|trung|pháp|đức|nga)|tieng\s*(?:nhat|han|trung|phap|duc|nga)|nhật\s*ngữ|nhat\s*ngu|hàn\s*ngữ|han\s*ngu|hoa\s*ngữ|hoa\s*ngu|jlpt|topik|hsk|tin\s*học|tin\s*hoc|japanese|korean|chinese|french|german)(?![\p{L}\d])/iu.test(
      t
    ) &&
    !/(?<![\p{L}\d])(?:tiếng\s*anh|tieng\s*anh|anh\s*ngữ|anh\s*ngu|anh\s*văn|anh\s*van|english|ielts|toeic|toefl)(?![\p{L}\d])/iu.test(
      t
    );
  if (
    !isWaveE5RetailProduct &&
    !isNonEnglishLanguageCenter &&
    (/(?<![\p{L}\d])(?:trung\s*tâm\s*(?:tiếng\s*anh|anh\s*ngữ|luyện\s*thi\s*(?:ielts|toeic))|trung\s*tam\s*(?:tieng\s*anh|anh\s*ngu|luyen\s*thi\s*(?:ielts|toeic))|hệ\s*thống\s*(?:anh\s*ngữ|tiếng\s*anh)|he\s*thong\s*(?:anh\s*ngu|tieng\s*anh)|học\s*viện\s*(?:anh\s*ngữ|tiếng\s*anh|ielts)|anh\s*ngữ\s*(?:quốc\s*tế|hội\s*việt\s*mỹ|ila|vus|yola|zim|acet|ames|ms\.?\s*hoa|apollo|apax)|anh\s*văn\s*hội\s*việt\s*mỹ|english\s*(?:center|centre|academy|school|institute)|vus|apollo\s*english|british\s*council|wall\s*street\s*english|yola|ielts\s*fighter|dol\s*english|zim\s*(?:academy|english|ielts)|apax\s*(?:english|leaders?)|language\s*link|ames\s*english|(?:anh\s*ngữ|anh\s*ngu)\s*ms\.?\s*hoa|ms\.?\s*hoa\s*(?:toeic|giao\s*tiếp|giao\s*tiep|junior|english|ielts)|ila\s*(?:vietnam|việt\s*nam|english|anh\s*ngữ)|acet\s*(?:vietnam|việt\s*nam|english|ielts|anh\s*ngữ))(?![\p{L}\d])/iu.test(
      t
    ) ||
      /^\s*(?:anh\s*ngữ|ila|acet)(?![\p{L}\d])/iu.test(t) ||
      /^\s*zim\s*(?:academy|english|ielts|quận|q\.?\s*\d|tp\.?\s*hcm|hà\s*nội|ha\s*noi|đà\s*nẵng|da\s*nang|cơ\s*sở|chi\s*nhánh)(?![\p{L}\d])/iu.test(
        t
      ))
  ) {
    return 'english-centers';
  }
  return null;
}

const NON_LAPTOP_DESKTOP_OR_MONITOR_RE =
  /(?<![\p{L}\d])(?:tower|all[\s-]{0,2}in[\s-]{0,2}one|aio|máy[\s-]{0,2}tính[\s-]{0,2}(?:để[\s-]{0,2}bàn|bàn)|may[\s-]{0,2}tinh[\s-]{0,2}(?:de[\s-]{0,2}ban|ban)|máy[\s-]{0,2}bộ|may[\s-]{0,2}bo|monitors?)(?![\p{L}\d])/iu;

const EXPLICIT_LAPTOP_NOUN_RE =
  /\b(?:laptop|ultrabook)\b|máy\s*tính\s*xách\s*tay|may\s*tinh\s*xach\s*tay/iu;

function hasLoqLaptopMention(text: string): boolean {
  if (!/\bloq\b/i.test(text)) return false;
  if (
    /\bloq[\s-]{0,2}(?:(?:2[2-9]|3[0-9])(?:g\d{1,2}[a-z]?|-\d{1,2})|tower)\b/i.test(text) ||
    NON_LAPTOP_DESKTOP_OR_MONITOR_RE.test(text)
  ) {
    return false;
  }
  if (
    (/(?<![\p{L}\d])(?:pc|desktop)(?![\p{L}\d])/iu.test(text) ||
      /^\s*(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)\b/iu.test(text)) &&
    !EXPLICIT_LAPTOP_NOUN_RE.test(text)
  ) {
    return false;
  }
  return /\b(?:lenovo|laptop|ultrabook)\b|máy\s*tính\s*xách\s*tay|may\s*tinh\s*xach\s*tay|\bloq\s+(?:1[456][a-z]{2,4}\d{1,2}[a-z]?|1[56]\b|essential\b)/iu.test(
    text
  );
}

const NON_LAPTOP_ASPIRE_RE =
  /(?<![\p{L}\d])(?:pod(?:\s*(?:kit|system|mod|rỗng|rong|thay))?|vape|vaping|e-?cig(?:arette)?|coil|occ|tinh[\s-]{0,2}dầu|tinh[\s-]{0,2}dau|nicotine|saltnic|freebase|đầu[\s-]{0,2}pod|dau[\s-]{0,2}pod|gotek|favostix|pixo|minican|flexus|vilter|nautilus|cyber[\s-]{0,2}[gsx]|riil[\s-]{0,2}x|cloudflask|bp80|veyinom|raga|trung[\s-]{0,2}tâm|trung[\s-]{0,2}tam|tiếng[\s-]{0,2}anh|tieng[\s-]{0,2}anh|anh[\s-]{0,2}ngữ|anh[\s-]{0,2}ngu|english|ielts|toeic|toefl|academy|school|institute|khóa[\s-]{0,2}học|khoa[\s-]{0,2}hoc|học[\s-]{0,2}viện|hoc[\s-]{0,2}vien)(?![\p{L}\d])/iu;

function hasAspireLaptopMention(text: string): boolean {
  if (!/\baspire\b/i.test(text)) return false;
  if (
    /\baspire[\s-]{0,2}(?:xc|tc|gx|c2[0247]|s2[0-9]\d[a-z]{1,4})\b/i.test(text) ||
    NON_LAPTOP_DESKTOP_OR_MONITOR_RE.test(text) ||
    NON_LAPTOP_ASPIRE_RE.test(text)
  ) {
    return false;
  }
  if (
    (/(?<![\p{L}\d])(?:pc|desktop)(?![\p{L}\d])/iu.test(text) ||
      /^\s*(?:màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)\b/iu.test(text)) &&
    !EXPLICIT_LAPTOP_NOUN_RE.test(text)
  ) {
    return false;
  }
  return /\b(?:acer|laptop|ultrabook)\b|máy\s*tính\s*xách\s*tay|may\s*tinh\s*xach\s*tay|\baspire\s+(?:[1357](?!\s*(?:ml|ohm|w)\b)\b|1[456]\b|lite\b|go\b|vero\b|spin\b|es1\b|e[15]\b|f15\b|vx?\d{1,2}\b|a[1357]\d{2}(?:-\d{2}[a-z]{0,2})?\b|al1[456]\b|ag1[45]\b)/iu.test(
    text
  );
}

const NON_LAPTOP_MSI_MODERN_RE =
  /(?<![\p{L}\d])(?:monitors?|khách[\s-]{0,2}sạn|khach[\s-]{0,2}san|hotel|homestay|resort|spa|villa|phòng[\s-]{0,2}ngủ|phong[\s-]{0,2}ngu|căn[\s-]{0,2}hộ|can[\s-]{0,2}ho|tủ[\s-]{0,2}lạnh|tu[\s-]{0,2}lanh|máy[\s-]{0,2}giặt|may[\s-]{0,2}giat|máy[\s-]{0,2}lọc|may[\s-]{0,2}loc|điều[\s-]{0,2}hòa|điều[\s-]{0,2}hoà|dieu[\s-]{0,2}hoa|máy[\s-]{0,2}lạnh|may[\s-]{0,2}lanh|tivi|smart[\s-]{0,2}tv)(?![\p{L}\d])/iu;

function hasMsiModernLaptopMention(text: string): boolean {
  if (!/\bmodern\s+1[3-7](?![.,]\d)\b/i.test(text)) return false;
  if (/\bmodern[\s-]{0,2}md\d{2,3}\b/i.test(text) || NON_LAPTOP_MSI_MODERN_RE.test(text)) {
    return false;
  }
  if (
    /^\s*(?:loa|speaker|màn[\s-]{0,2}hình|man[\s-]{0,2}hinh)\b/iu.test(text) &&
    !EXPLICIT_LAPTOP_NOUN_RE.test(text)
  ) {
    return false;
  }
  return /\b(?:msi|laptop|ultrabook)\b|máy\s*tính\s*xách\s*tay|may\s*tinh\s*xach\s*tay|\bmodern\s+1[3-7](?:\s+h)?\s+[a-df-z]\d{1,2}[a-z]{1,4}(?:-[a-z0-9]{3,8})?\b/iu.test(
    text
  );
}

const NON_LAPTOP_PRESTIGE_RE =
  /(?<![\p{L}\d])(?:serum|kem|dưỡng|duong|cr[eè]me|creme|nước[\s-]{0,2}hoa|nuoc[\s-]{0,2}hoa|parfum|perfume|lotion|essence|toner|ampoule|cushion|son\s*(?:môi|dưỡng|lì|kem|thỏi)|mỹ[\s-]{0,2}phẩm|my[\s-]{0,2}pham|dior|chanel|lancome|lancôme|sữa[\s-]{0,2}(?:bột|công[\s-]{0,2}thức|non|cho[\s-]{0,2}bé|tắm|rửa|dưỡng)|sua[\s-]{0,2}(?:bot|cong[\s-]{0,2}thuc|non|cho[\s-]{0,2}be|tam|rua|duong)|baby[\s-]{0,2}formula|friso|enfamil|similac|aptamil|nan|abbott|meiji|bỉm|bim|tã\s*(?:dán|quần|bỉm|em\s*bé)|máy[\s-]{0,2}lọc|may[\s-]{0,2}loc|air[\s-]{0,2}purifier|máy[\s-]{0,2}giặt|may[\s-]{0,2}giat|tủ[\s-]{0,2}lạnh|tu[\s-]{0,2}lanh|điều[\s-]{0,2}hòa|điều[\s-]{0,2}hoà|dieu[\s-]{0,2}hoa|máy[\s-]{0,2}lạnh|may[\s-]{0,2}lanh|máy[\s-]{0,2}cạo|bàn[\s-]{0,2}chải|nồi|bếp|philips|tefal|electrolux|panasonic|braun|khách[\s-]{0,2}sạn|khach[\s-]{0,2}san|hotel|homestay|resort|spa|villa|cruise|du[\s-]{0,2}thuyền|nhà[\s-]{0,2}hàng|nha[\s-]{0,2}hang)(?![\p{L}\d])/iu;

function hasMsiPrestigeLaptopMention(text: string): boolean {
  if (!/\bprestige\b/i.test(text) || NON_LAPTOP_PRESTIGE_RE.test(text)) return false;
  return /\b(?:msi|laptop|ultrabook)\b|máy\s*tính\s*xách\s*tay|may\s*tinh\s*xach\s*tay|\bprestige\s+(?:1[346]\b|a1[46]\b)/iu.test(
    text
  );
}

const YOGA_TABLET_EXCLUSION_RE =
  /(?<![\p{L}\d])(?:máy[\s-]{0,2}tính[\s-]{0,2}bảng|may[\s-]{0,2}tinh[\s-]{0,2}bang|tablets?|yoga[\s-]{0,2}(?:smart[\s-]{0,2})?tab\d*|tab[\s-]{0,2}yoga|yoga[\s-]{0,2}pad)(?![\p{L}\d])/iu;

const NON_LAPTOP_YOGA_RE =
  /(?<![\p{L}\d])(?:california\s*fitness|fitness|gym|pilates|aerobics?|zumba|meditation|thiền|thien|retreat|homestay|khách[\s-]{0,2}sạn|khach[\s-]{0,2}san|hotel|resort|spa|villa|yoga[\s-]{0,2}(?:studio|center|centre|club|mats?|blocks?|wheels?|straps?)|studio[\s-]{0,2}yoga|clb[\s-]{0,2}yoga|phòng[\s-]{0,2}tập|phong[\s-]{0,2}tap|trung[\s-]{0,2}tâm[\s-]{0,2}(?:yoga|thể[\s-]{0,2}dục|thể[\s-]{0,2}hình|fitness|gym)|thảm|tham[\s-]{0,2}(?:yoga|tập|tap)|võng|vong[\s-]{0,2}(?:yoga|bay|tập|tap)|vòng[\s-]{0,2}(?:tập[\s-]{0,2})?yoga|đai|dai[\s-]{0,2}(?:yoga|tập|tap)|ghế|ghe[\s-]{0,2}(?:yoga|tập|tap)|(?<!chính\s)(?<!chinh\s)sách|sach[\s-]{0,2}(?:yoga|tập|tap|thiền|thien)|bóng[\s-]{0,2}(?:tập|yoga)|bong[\s-]{0,2}(?:tap|yoga)|gạch[\s-]{0,2}(?:tập|yoga)|gach[\s-]{0,2}(?:tap|yoga)|khối[\s-]{0,2}(?:tập[\s-]{0,2})?yoga|con[\s-]{0,2}lăn|quần|áo[\s-]{0,2}(?:tập|yoga|bra|thể[\s-]{0,2}thao)|đồ[\s-]{0,2}tập|do[\s-]{0,2}tap|khăn[\s-]{0,2}(?:tập|yoga|trải)|(?:vớ|tất)[\s-]{0,2}(?:tập|yoga|pilates|chống[\s-]{0,2}trượt)|gối[\s-]{0,2}(?:yoga|thiền|tập)|giày[\s-]{0,2}(?:tập|yoga)|leggings?|shorts?)(?![\p{L}\d])/iu;

function hasLenovoYogaLaptopMention(text: string): boolean {
  if (!/\byoga\b/i.test(text)) return false;
  if (YOGA_TABLET_EXCLUSION_RE.test(text) || NON_LAPTOP_YOGA_RE.test(text)) return false;
  return /\b(?:lenovo|thinkpad|laptop|ultrabook)\b|máy\s*tính\s*xách\s*tay|may\s*tinh\s*xach\s*tay|\byoga\s+(?:slim\s+\d|pro\s+[79]\b|book\s+9i?\b|[679]i?\s+(?:2-in-1\b|gen\s+\d|\d{2}[a-z]{2,4}\d))/iu.test(
    text
  );
}

const AIRPODS_4_VN_ANC_SYNONYM_RE =
  /(?<![\p{L}\d])(?:chủ\s{1,3}động\s{1,3}(?:khử|chống)(?:\s{1,3}tiếng)?\s{1,3}ồn|khử(?:\s{1,3}tiếng)?\s{1,3}ồn\s{1,3}chủ\s{1,3}động|chống\s{1,3}tiếng\s{1,3}ồn(?:\s{1,3}chủ\s{1,3}động)?|chu\s{1,3}dong\s{1,3}(?:khu|chong)(?:\s{1,3}tieng)?\s{1,3}on|khu(?:\s{1,3}tieng)?\s{1,3}on\s{1,3}chu\s{1,3}dong|chong\s{1,3}tieng\s{1,3}on(?:\s{1,3}chu\s{1,3}dong)?)(?![\p{L}\d])/giu;
const AIRPODS_4_LEADING_GIFT_PREFIX_RE =
  /^\s{0,4}(?:(?:qu[aà]\s{1,2})?(?:tặng|tang)(?:\s{1,2}(?:kèm|kem))?|kèm|kem|ưu\s{0,2}đãi|uu\s{0,2}dai|khuyến\s{0,2}mãi|khuyen\s{0,2}mai|km)\b[^-|:\n]{1,80}[-|:]{1,3}\s{0,4}/iu;
const AIRPODS_4_BRACKETED_COMPARISON_RE =
  /[([]\s{0,4}(?:(?:khác|khac|phân\s{1,3}biệt|phan\s{1,3}biet)(?:\s{1,3}(?:với|voi))?|so(?:\s{1,3}sánh|\s{1,3}sanh)?\s{1,3}(?:với|voi)|(?:nâng\s{1,3}cấp|nang\s{1,3}cap|tiết\s{1,3}kiệm|tiet\s{1,3}kiem|rẻ|re|cao|tốt|tot)\s{1,3}(?:hơn|hon))\s{1,3}(?:bản|ban|phiên\s{1,3}bản|phien\s{1,3}ban|loại|loai|dòng|dong|mẫu|mau|model|air\s{0,2}pods?\s{0,2}4)(?![\p{L}\d])[^()[\]]{0,120}[)\]]/giu;
const AIRPODS_4_INLINE_COMPARISON_RE =
  /(?<![\p{L}\d])(?:(?:khác|khac|phân\s{1,3}biệt|phan\s{1,3}biet)(?:\s{1,3}(?:với|voi))?|so(?:\s{1,3}sánh|\s{1,3}sanh)?\s{1,3}(?:với|voi)|(?:nâng\s{1,3}cấp|nang\s{1,3}cap|tiết\s{1,3}kiệm|tiet\s{1,3}kiem|rẻ|re|cao|tốt|tot)\s{1,3}(?:hơn|hon))\s{1,3}(?:(?:bản|ban|phiên\s{1,3}bản|phien\s{1,3}ban|loại|loai|dòng|dong|mẫu|mau|model)\s{1,3})?(?:air\s{0,2}pods?\s{0,2}4\s{1,3})?(?:(?:không|khong|no|non)[\s-]{1,3}(?:(?:có|co)\s{1,3})?)?(?:thường|thuong|tiêu\s{1,3}chuẩn|tieu\s{1,3}chuan|cơ\s{1,3}bản|co\s{1,3}ban|anc|active\s{1,3}noise\s{1,3}cancellation|chống(?:\s{1,3}tiếng)?\s{1,3}ồn(?:\s{1,3}chủ\s{1,3}động)?|chong(?:\s{1,3}tieng)?\s{1,3}on(?:\s{1,3}chu\s{1,3}dong)?|mxp(?:63|93)(?:[a-z]{1,2}(?:\/a)?)?)(?![\p{L}\d])/giu;
const AIRPODS_4_ANC_RE =
  /\b(?:anc|active\s{1,3}noise\s{1,3}cancell?(?:ation|ing)|mxp93[a-z0-9/]{0,6})\b|chống\s{1,3}ồn(?:\s{1,3}chủ\s{1,3}động)?|chong\s{1,3}on(?:\s{1,3}chu\s{1,3}dong)?/iu;
const AIRPODS_4_ANC_NEGATED_RE =
  /(?<![\p{L}\d])(?:không|khong|no|non|without|chưa|chua)[\s-]{1,3}(?:(?:có|co|phải|phai|hỗ\s{1,3}trợ|ho\s{1,3}tro|tích\s{1,3}hợp|tich\s{1,3}hop)\s{1,3})?(?:(?:tính\s{1,3}năng|tinh\s{1,3}nang|chế\s{1,3}độ|che\s{1,3}do|chức\s{1,3}năng|chuc\s{1,3}nang|bản|ban|phiên\s{1,3}bản|phien\s{1,3}ban)\s{1,3})?(?:anc|active\s{1,3}noise\s{1,3}cancell?(?:ation|ing)|chống(?:\s{1,3}tiếng)?\s{1,3}ồn(?:\s{1,3}chủ\s{1,3}động)?|chong(?:\s{1,3}tieng)?\s{1,3}on(?:\s{1,3}chu\s{1,3}dong)?|khử(?:\s{1,3}tiếng)?\s{1,3}ồn(?:\s{1,3}chủ\s{1,3}động)?|khu(?:\s{1,3}tieng)?\s{1,3}on(?:\s{1,3}chu\s{1,3}dong)?)(?![\p{L}\d])/iu;
const AIRPODS_4_CALL_NOISE_ONLY_RE =
  /(?:chống(?:\s{1,3}tiếng)?\s{1,3}ồn|chong(?:\s{1,3}tieng)?\s{1,3}on|khử(?:\s{1,3}tiếng)?\s{1,3}ồn|khu(?:\s{1,3}tieng)?\s{1,3}on|lọc(?:\s{1,3}tiếng)?\s{1,3}ồn|loc(?:\s{1,3}tieng)?\s{1,3}on|noise\s{1,3}(?:reduction|isolation|canceling|cancellation))[\s-]{1,3}(?:khi\s{1,3})?(?:đàm\s{1,3}thoại|dam\s{1,3}thoai|cuộc\s{1,3}gọi|cuoc\s{1,3}goi|gọi\s{1,3}điện|goi\s{1,3}dien|thoại|thoai|mic(?:ro(?:phone)?)?|for\s{1,3}calls?|on\s{1,3}calls?)\b/giu;

export function isAirpods4AncTitle(text: string): boolean {
  let own = ownProductPart(normalizeAirpods4Spelling(String(text ?? '').normalize('NFC')));
  const leadGift = AIRPODS_4_LEADING_GIFT_PREFIX_RE.exec(own);
  if (leadGift) {
    const rest = own.slice(leadGift[0].length).trim();
    if (/\b(?:air\s{0,2}pods?|mxp(?:63|93))\b/iu.test(rest)) {
      own = rest;
    }
  }
  const withoutComparisons = own
    .replace(AIRPODS_4_BRACKETED_COMPARISON_RE, ' ')
    .replace(AIRPODS_4_CALL_NOISE_ONLY_RE, ' ')
    .replace(AIRPODS_4_VN_ANC_SYNONYM_RE, 'chống ồn chủ động')
    .replace(AIRPODS_4_INLINE_COMPARISON_RE, ' ');
  if (/\bmxp63(?:[a-z]{1,2}(?:\/a)?)?\b/i.test(withoutComparisons)) return false;
  if (/\bmxp93(?:[a-z]{1,2}(?:\/a)?)?\b/i.test(withoutComparisons)) return true;
  return (
    AIRPODS_4_ANC_RE.test(withoutComparisons) && !AIRPODS_4_ANC_NEGATED_RE.test(withoutComparisons)
  );
}

function extractTrailingWindowsLaptopSku(text: string, brand: string): string | null {
  if (brand === 'Lenovo') {
    return (
      /(?<![a-z0-9-])(\d{2}(?=[a-z0-9]{0,2}[a-z])[a-z0-9]{2}\d{2}[a-z0-9]{2}vn)(?![a-z0-9-])/i.exec(
        text
      )?.[1] ?? null
    );
  }
  if (brand === 'Dell') {
    return /(?<![a-z0-9-])(n[357]i[357]\d{3,4}w\d?)(?![a-z0-9-])/i.exec(text)?.[1] ?? null;
  }
  if (brand === 'Asus') {
    return (
      /(?<![a-z0-9-])([a-z]{1,3}\d{3,4}[a-z]{0,3}-[a-z]{2}\d{3,4}[a-z]{0,2})(?![a-z0-9-])/i.exec(
        text
      )?.[1] ?? null
    );
  }
  if (brand === 'Acer') {
    return (
      /(?<![a-z0-9-])((?:a\d{3}|al\d{2}|anv\d{2}|an\d{3}|sfg?\d{2,3}|phn?\d{2})-\d{2}[a-z]{0,2}-[a-z0-9]{4})(?![a-z0-9-])/i.exec(
        text
      )?.[1] ?? null
    );
  }
  if (brand === 'HP') {
    return /(?<![a-z0-9-])(1[3-7]-[a-z]{2}\d{4}[a-z]{2})(?![a-z0-9-])/i.exec(text)?.[1] ?? null;
  }
  if (brand === 'MSI') {
    return (
      /(?<![a-z0-9-])([a-z]\d{1,2}[a-z]{1,4}-\d{3,4}[a-z]{0,3})(?![a-z0-9-])/i.exec(text)?.[1] ??
      null
    );
  }
  return null;
}

function normalizeWindowsLaptopCleanedTitle(
  text: string,
  brand: string,
  hasDellTrailingSku = false
): string {
  let out = text.replace(/(\d{1,3}\s?gb)\s?\+\s?(\d{1,4}\s?(?:gb|tb))\b/giu, '$1/$2');
  if (brand === 'Asus') {
    out = out.replace(
      /\b([A-Z]{1,3}\d{3,4}[A-Z]{0,3})\s+-\s+([A-Z]{2}\d{3,4}[A-Z]{0,2})\b/gi,
      '$1-$2'
    );
  } else if (brand === 'Acer') {
    out = out.replace(
      /\b(A\d{3}|AL\d{2}|ANV\d{2}|AN\d{3}|SFG?\d{2,3}|PHN?\d{2})(?:\s+-\s+|\s+|-)(\d{2}[A-Z]{0,2})(?:\s+-\s+|\s+|-)([A-Z0-9]{4})\b/gi,
      '$1-$2-$3'
    );
  } else if (brand === 'HP') {
    out = out.replace(/\b(1[3-7])(?:\s+-\s+|\s+)([a-z]{2}\d{4}[a-z]{2})\b/gi, '$1-$2');
  } else if (brand === 'MSI') {
    out = out.replace(/\b([A-Z]\d{1,2}[A-Z]{1,4})\s+-\s+(\d{3,4}[A-Z]{0,3})\b/gi, '$1-$2');
  }
  out = out
    // Non-line "Gaming" descriptor before a laptop line ("Acer Gaming Aspire 7 ...",
    // "Lenovo Gaming LOQ ...", "HP Gaming Victus ...", "MSI Gaming Thin ...") or after
    // "Aspire <N>" ("Acer Aspire 7 Gaming A715-59G-53RH"); preserves "TUF Gaming" and "ROG".
    .replace(
      /^Gaming\s+(?=(?:Aspire|Nitro|Predator|LOQ|IdeaPad|Legion|Victus|Omen|Pavilion|Thin|Cyborg|Katana|Stealth|Bravo|GF\d|Inspiron)\b)/i,
      ''
    )
    .replace(/\b(Aspire(?:\s+\d{1,2})?)\s+Gaming\b/gi, '$1')
    // Hyphenated Lenovo chassis + 10-character MTM ("15IRH11E-83Y9003VVN" -> "15IRH11E 83Y9003VVN").
    .replace(
      /\b(\d{2}[A-Z]{2,4}\d{1,2}[A-Z]?)-(\d{2}(?=[A-Z0-9]{0,2}[A-Z])[A-Z0-9]{2}\d{2}[A-Z0-9]{2}[A-Z]{2})\b/gi,
      '$1 $2'
    )
    // Unwrap parenthesized factory SKUs (Lenovo 10-char MTMs "(83Y9003VVN)", hyphenated SKUs
    // "(S3407VA-LY147W)", "(A715-59G-53RH)", Dell "(N5I5407W1)") while leaving HP 7-char
    // regional part codes "(C1MN2PA)" / "(B85LNPA)" parenthesized.
    .replace(
      /\(\s*([A-Z]{1,4}\d{2,4}[A-Z]{0,3}-[A-Z0-9-]{3,12}|\d{2}-[A-Z]{2}\d{4}[A-Z]{2}|N[357]I[357]\d{3,4}W\d?|\d{2}(?=[A-Z0-9]{0,2}[A-Z])[A-Z0-9]{2}\d{2}[A-Z0-9]{2}[A-Z]{2})\s*\)/gi,
      '$1'
    )
    // Drop a standalone hyphen separator right before a recognized factory SKU ("... - S3407VA-LY147W")
    // BEFORE collapsing "Vivobook S 14" or stripping "OLED" so "Zenbook 14 OLED - UX3405CA-PZ188WS"
    // and "Vivobook S 14 - S3407VA-LY147W" reach those lookaheads cleanly.
    .replace(
      /\s+-\s+(?=(?:[A-Z]{1,4}\d{2,4}[A-Z]{0,3}-[A-Z0-9-]{3,12}|\d{2}-[A-Z]{2}\d{4}[A-Z]{2}|N[357]I[357]\d{3,4}W\d?|\d{2}(?=[A-Z0-9]{0,2}[A-Z])[A-Z0-9]{2}\d{2}[A-Z0-9]{2}[A-Z]{2})\b)/gi,
      ' '
    )
    // Separate a slash spec chain glued directly onto a factory SKU ("S3407VA-LY147W/16GB/512GB").
    .replace(
      /\b([A-Z]{1,4}\d{2,4}[A-Z]{0,3}-[A-Z0-9-]{3,12}|\d{2}-[A-Z]{2}\d{4}[A-Z]{2}|N[357]I[357]\d{3,4}W\d?|\d{2}(?=[A-Z0-9]{0,2}[A-Z])[A-Z0-9]{2}\d{2}[A-Z0-9]{2}[A-Z]{2})\//gi,
      '$1 /'
    )
    // "Vivobook S 14" and "Vivobook S14" are the same ASUS line when followed by a factory SKU
    // ("S3407VA-LY147W"); bare family titles ("ASUS Vivobook S 14 OLED S5406SA") keep "s-14".
    .replace(
      /\b(Vivobook\s+S)\s+(1[3-6])(?=\s+(?:OLED\s+)?\(?\s*[A-Z]{1,4}\d{2,4}[A-Z]{0,3}-[A-Z0-9-]{3,12}\b)/gi,
      '$1$2'
    )
    // "OLED" right before a factory SKU ("Zenbook 14 OLED UX3405CA-PZ188WS",
    // "Vivobook S14 OLED S3407VA-LY147W") otherwise stops model token collection before the SKU.
    .replace(/\bOLED\s+(?=\(?\s*[A-Z]{1,4}\d{2,4}[A-Z]{0,3}-[A-Z0-9-]{3,12}\b)/gi, '');
  if (brand === 'Acer') {
    out = out.replace(/\bNitro(?:\s+V)?(?:\s+15)?(?:\s+ProPanel)?\s+(?=ANV15-)/gi, 'Nitro V 15 ');
  } else if (brand === 'HP') {
    out = out
      .replace(
        /\b(OmniBook\s+(?:[357X]|Ultra))\s+(?:1[3-6]\s+)?(?:Laptop\s+)?(?:AI\s+)?(?=\d{2}-[a-z]{2}\d{4}[a-z]{2}\b)/gi,
        '$1 '
      )
      .replace(
        /\b(Victus|Omen|Pavilion)\s+(?:1[4-7]\s+)?(?:Gaming\s+)?(?:Laptop\s+)?(?=1[3-7]-[a-z]{2}\d{4}[a-z]{2}\b)/gi,
        '$1 '
      );
  } else if (brand === 'Dell' && hasDellTrailingSku) {
    out = out.replace(/\bInspiron\s+(?=35[23]\d\b)/gi, 'Inspiron 15 ');
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Smartphone `item_key`s (`brand:model`) sold in both 4G and 5G variants under the same
 * model name. Titles indicating 5G keep a `-5g` suffix (`samsung:galaxy-a17-5g:...`) while
 * 4G/non-5G titles keep the base key (`samsung:galaxy-a17:...`). Models sold only as 5G
 * are excluded so their existing keys remain unchanged (DOS/Rate#2029).
 */
export const DUAL_4G_5G_PHONE_ITEM_KEYS: ReadonlySet<string> = new Set([
  'samsung:galaxy-a17',
  'samsung:galaxy-a07',
  'samsung:galaxy-a18',
  'xiaomi:redmi-note-17',
  'xiaomi:redmi-note-15',
  'xiaomi:redmi-note-15-pro',
  'xiaomi:redmi-note-14',
  'xiaomi:redmi-note-14-pro',
  'xiaomi:redmi-17',
  'honor:x7d',
]);

/**
 * Standard device specification registry for benchmark/flagship devices across 5 categories
 * Structured per PhoneArena 10-Field-Group taxonomy + GSMArena technical accuracy
 */

/**
 * Spec text the sourced iPhone 16e and 17e seeds (flagship-seed-sourced-2025.ts,
 * flagship-seed-sourced-iphone-17e.ts) state alike, for the registry fields whose generic
 * Apple default is wrong for them (DOS/Rate#1743). `null`: no source checked states one.
 */
const SOURCED_IPHONE_E_SPECS = {
  keys: 'Action button, side button, volume buttons',
  bluetooth: '5.3',
  sensors:
    'Face ID, barometer, high dynamic range gyro, high-g accelerometer, proximity sensor, dual ambient light sensors',
  audio_features:
    'Spatial Audio playback; AAC, MP3, Apple Lossless, FLAC, Dolby Digital, Dolby Digital Plus and Dolby Atmos playback; Audio Mix, wind noise reduction',
  loudspeaker: null,
  headphone_jack_35mm: null,
  sar_head: null,
  sar_body: null,
  usb: 'USB-C, USB 2 (up to 480Mb/s)',
} as const;

/**
 * The iPhone-only spec text an iPhone outside the registry gets, by generation, as Apple's
 * Tech Specs pages state it (DOS/Rate#1754). Checked pages: iPhone 11 (111865), 11 Pro
 * (111879), 12 (111876), 12 mini (111877), 13 (111872), 13 Pro (111871), 14 (111850),
 * 14 Plus (111854), 14 Pro (111849), 15 (111831), 15 Plus (111830), 15 Pro (111829),
 * 16 Plus (121030), 16 Pro (121031), 17 (125089), 17 Pro (125090), Air (125092), all at
 * https://support.apple.com/en-us/<id>. A model without a checked page of its own (the 13
 * mini, 12 Pro, 14 Pro Max, 17 Pro Max) takes its generation and tier's checked pages,
 * which agree on these fields. A field is undefined where no checked page states it: the
 * SE, an unnumbered or pre-iPhone 11 title, a generation after the 17. The 16e and 17e
 * ("iPhone 16e", no space) do not match and get {}: only their registry entries describe
 * them (no Camera Control, Dynamic Island or UWB).
 */
export function iphoneGenerationSpecs(model: string): {
  keys?: string;
  display_features?: string;
  charging?: string;
  connectivity_other?: string;
  nfc?: boolean;
} {
  const air = /^iPhone Air\b/i.test(model);
  const match = model.match(/^iPhone (\d{2})(?:\s+(Pro Max|Pro|Plus|mini))?\b/i);
  const generation = air ? 17 : match ? Number(match[1]) : null;
  const tier = air ? '' : (match?.[2] ?? '').toLowerCase();
  if (generation === null || generation < 11 || generation > 17) return {};
  const pro = tier === 'pro' || tier === 'pro max';
  return {
    // Every listed iPhone 16 and later lists the Action button and Camera Control; the
    // 15 Pro lists the Action button; the 11 to 15 Plus list a Ring/Silent switch.
    keys:
      generation >= 16
        ? 'Action Button, Camera Control, Volume, Power'
        : generation === 15 && pro
          ? 'Action button, side button, volume buttons'
          : 'Ring/Silent switch, side button, volume buttons',
    // Dynamic Island came with the 14 Pro; every listed page states True Tone, Wide color
    // (P3) and Haptic Touch.
    display_features:
      generation >= 15 || (generation === 14 && pro)
        ? 'Dynamic Island, True Tone, Wide color (P3), Haptic Touch'
        : 'True Tone, Wide color (P3), Haptic Touch',
    // MagSafe and Qi2 are both listed for the 13 and the 15 and later; the 12, 13 Pro and
    // 14 pages list MagSafe and Qi without Qi2, the 11 Qi only ("works with Qi chargers").
    charging:
      generation >= 15 || (generation === 13 && tier === '')
        ? 'Sạc nhanh PD, Sạc không dây MagSafe/Qi2'
        : generation >= 12
          ? 'Sạc không dây MagSafe/Qi'
          : 'Sạc không dây Qi',
    // Ultra Wideband from the 11, Emergency SOS via satellite from the 14.
    connectivity_other:
      generation >= 14 ? 'Ultra Wideband (UWB), SOS vệ tinh' : 'Ultra Wideband (UWB)',
    // NFC with reader mode, which Apple lists for every iPhone from the XS on. Added in
    // DOS/Rate#1790 from Apple's iPhone Tech Specs, not re-read page by page like the
    // fields above.
    nfc: true,
  };
}
/**
 * The pixel density a resolution text states ("1320 x 2868 pixels (~460 ppi)" -> 460), or
 * undefined. A plain scan, with no regex to backtrack on (DOS/Rate#1790).
 */
export function ppiFromResolution(resolution: string | undefined): number | undefined {
  if (!resolution) return undefined;
  const end = resolution.indexOf(' ppi');
  if (end <= 0) return undefined;
  let start = end;
  while (start > 0 && resolution[start - 1] >= '0' && resolution[start - 1] <= '9') start--;
  if (start === end || end - start > 4) return undefined;
  const ppi = Number(resolution.slice(start, end));
  return ppi > 0 ? ppi : undefined;
}

const CANONICAL_PHONE_REGISTRY: Record<
  string,
  {
    screen_size_inch?: number;
    battery_mah: number;
    ram_gb?: number;
    chipset: string;
    cpu: string;
    // The graphics processor, as a source states it. Earbuds have none, and an entry
    // whose source names no GPU has none: audio, LED or display controllers are not a
    // GPU (DOS/Rate#1793).
    gpu?: string;
    os: string;
    weight_g: number;
    dimensions: string;
    // The screen as a source states it. Earbuds have none: their drivers, ANC and status
    // LEDs are not a display (DOS/Rate#1792).
    resolution?: string;
    screen_type?: string;
    refresh_rate_hz?: number;
    // Cameras only, as a source states them. A watch or earbuds has none; a laptop has only
    // its webcam (front). Ports, sensors, microphones, controls and flashes are not cameras
    // (DOS/Rate#1787).
    rear_camera?: string;
    second_camera?: string;
    third_camera?: string;
    fourth_camera?: string;
    front_camera?: string;
    /** Wired charging wattage, when a source states it. */
    charging_w?: number;
    /** RAM of the storages that differ from `ram_gb` (the S26 Ultra 1TB has 16GB). */
    ram_by_storage_gb?: Readonly<Record<number, number>>;
    has_5g: boolean | null;
    release_date: string;
    // Water and dust resistance as a source states it. Body materials are not a rating: a
    // model whose entry stated only its enclosure has none (DOS/Rate#1790).
    ip_rating?: string;
    // Set only for a model that ships in a single storage size (a watch generation), so a
    // title that names no storage still knows it. A model sold in several sizes has none:
    // its storage-less title keys as ':unknown' (DOS/Rate#1094).
    only_storage_gb?: number;
    // The watch case (mm) the size-dependent specs (screen, battery, weight, dimensions)
    // describe. A title naming another case gets none of them and is not benchmark
    // enriched (DOS/Rate#1152).
    case_mm?: number;
    // The storages (GB) the model is sold in, when a source states them. A title naming
    // another storage ("iPhone 17e 128GB") keys as ':unknown', so it never creates a sized
    // phantom master for a size that does not exist (DOS/Rate#1739). Without it, any
    // storage in a title is keyed.
    storages_gb?: readonly number[];
    // Wi-Fi, rear flash and satellite positioning as a source states them (DOS/Rate#1739).
    // Without them a listing gets none (DOS/Rate#1761).
    wlan?: string;
    flash?: string;
    location?: string;
    // Body materials, biometrics and rear video as a source states them. Without them a
    // listing gets none, except an iPhone's Apple text (DOS/Rate#1787).
    materials?: string;
    biometrics?: string;
    video_recording?: string;
    // Spec text as the model's sourced seed states it, where the generic Apple default
    // below is wrong for the model (Camera Control, Dynamic Island, UWB and MagSafe on the
    // 16e/17e; two nano-SIMs, USB OTG and Ceramic Shield 1 are wrong too). `null` means the sources state none, so the listing gets no generic value.
    // Without them a listing gets the generic defaults below (DOS/Rate#1743), except the
    // loudspeaker and SAR (DOS/Rate#1748), and the jack, Bluetooth, audio and
    // certifications (DOS/Rate#1761): a registry model gets only the ones set here.
    keys?: string;
    display_features?: string;
    charging?: string;
    bluetooth?: string;
    sensors?: string;
    connectivity_other?: string;
    audio_features?: string;
    loudspeaker?: string | null;
    headphone_jack_35mm?: boolean | null;
    sar_head?: string | null;
    sar_body?: string | null;
    protection?: string;
    usb?: string;
    bands_5g?: string;
    bands_4g?: string;
    cellular_technology?: string;
    sim_type?: string;
    certifications?: string;
    // Memory card support, battery type, reverse charging and NFC as a source states them.
    // Without them a listing gets none: many Android phones and tablets take a microSD
    // card, several flagships charge other devices, and not every phone or watch has NFC
    // (DOS/Rate#1790).
    storage_expansion?: string;
    battery_type?: string;
    reverse_charging?: string;
    nfc?: boolean;
  }
> = {
  'apple:iphone-16-pro-max': {
    screen_size_inch: 6.9,
    battery_mah: 4685,
    ram_gb: 8,
    chipset: 'Apple A18 Pro (3 nm)',
    cpu: 'Hexa-core (2x4.05 GHz + 4x2.42 GHz)',
    gpu: 'Apple GPU (6-core graphics)',
    os: 'iOS 18 (upgradable)',
    weight_g: 227,
    dimensions: '163 x 77.6 x 8.3 mm',
    resolution: '1320 x 2868 pixels (~460 ppi)',
    screen_type: 'LTPO Super Retina XDR OLED, 120Hz, HDR10, Dolby Vision, 2000 nits (HBM)',
    refresh_rate_hz: 120,
    rear_camera: '48 MP, f/1.8, 24mm (wide), dual pixel PDAF, sensor-shift OIS',
    second_camera:
      '12 MP, f/2.8, 120mm (periscope telephoto), 5x optical zoom, 3D sensor-shift OIS',
    third_camera: '48 MP, f/2.2, 13mm (ultrawide), PDAF + TOF 3D LiDAR scanner',
    front_camera: '12 MP, f/1.9, 23mm (wide), PDAF, OIS + SL 3D',
    charging_w: 30,
    has_5g: true,
    release_date: 'September 2024',
    ip_rating: 'IP68 (6m up to 30 mins)',
  },
  'apple:iphone-16-pro': {
    screen_size_inch: 6.3,
    battery_mah: 3582,
    ram_gb: 8,
    chipset: 'Apple A18 Pro (3 nm)',
    cpu: 'Hexa-core (2x4.05 GHz + 4x2.42 GHz)',
    gpu: 'Apple GPU (6-core graphics)',
    os: 'iOS 18 (upgradable)',
    weight_g: 199,
    dimensions: '149.6 x 71.5 x 8.3 mm',
    resolution: '1206 x 2622 pixels (~460 ppi)',
    screen_type: 'LTPO Super Retina XDR OLED, 120Hz, HDR10, Dolby Vision, 2000 nits (HBM)',
    refresh_rate_hz: 120,
    rear_camera: '48 MP, f/1.8, 24mm (wide), dual pixel PDAF, sensor-shift OIS',
    second_camera:
      '12 MP, f/2.8, 120mm (periscope telephoto), 5x optical zoom, 3D sensor-shift OIS',
    third_camera: '48 MP, f/2.2, 13mm (ultrawide), PDAF + TOF 3D LiDAR scanner',
    front_camera: '12 MP, f/1.9, 23mm (wide), PDAF, OIS + SL 3D',
    charging_w: 30,
    has_5g: true,
    release_date: 'September 2024',
    ip_rating: 'IP68 (6m up to 30 mins)',
  },
  'apple:iphone-16': {
    screen_size_inch: 6.1,
    battery_mah: 3561,
    ram_gb: 8,
    chipset: 'Apple A18 (3 nm)',
    cpu: 'Hexa-core (2x4.04 GHz + 4x2.20 GHz)',
    gpu: 'Apple GPU (5-core graphics)',
    os: 'iOS 18 (upgradable)',
    weight_g: 170,
    dimensions: '147.6 x 71.6 x 7.8 mm',
    resolution: '1179 x 2556 pixels (~460 ppi)',
    screen_type: 'Super Retina XDR OLED, HDR10, Dolby Vision, 2000 nits (peak)',
    refresh_rate_hz: 60,
    rear_camera: '48 MP, f/1.6 (wide, sensor-shift OIS)',
    second_camera: '12 MP, f/2.2 (ultrawide, PDAF)',
    front_camera: '12 MP, f/1.9 (wide, PDAF) + SL 3D',
    charging_w: 25,
    has_5g: true,
    release_date: 'September 2024',
    ip_rating: 'IP68 (6m up to 30 mins)',
  },
  'apple:iphone-16e': {
    screen_size_inch: 6.1,
    battery_mah: 4005,
    ram_gb: 8,
    chipset: 'Apple A18 (3 nm)',
    cpu: 'Hexa-core (2x4.04 GHz + 4x2.20 GHz)',
    gpu: 'Apple GPU (4-core graphics)',
    os: 'iOS 18.3 (upgradable)',
    weight_g: 167,
    dimensions: '146.7 x 71.5 x 7.8 mm',
    resolution: '1170 x 2532 pixels (~460 ppi)',
    screen_type: 'Super Retina XDR OLED, HDR10, Dolby Vision, 1200 nits (peak)',
    refresh_rate_hz: 60,
    rear_camera: '48 MP, f/1.6, 26mm (wide), PDAF, OIS',
    front_camera: '12 MP, f/1.9, 23mm (wide), PDAF + SL 3D',
    charging_w: 20,
    has_5g: true,
    release_date: 'February 2025',
    ip_rating: 'IP68 (6m up to 30 mins)',
    // Storages from Apple's iPhone 16e specs (https://www.apple.com/iphone-16e/specs/);
    // Wi-Fi and flash as the sourced seed states them (flagship-seed-sourced-2025.ts)
    // (DOS/Rate#1739).
    storages_gb: [128, 256, 512],
    wlan: 'Wi-Fi 6 (802.11ax) with 2x2 MIMO',
    flash: 'True Tone flash',
    location: 'GPS, GLONASS, Galileo, QZSS, BeiDou, NavIC',
    // As the sourced seed states them: no Camera Control, a notch instead of the Dynamic
    // Island, no Ultra Wideband chip and no MagSafe (Qi 7.5W). Its sources state no
    // loudspeaker layout, headphone jack or SAR (DOS/Rate#1743).
    ...SOURCED_IPHONE_E_SPECS,
    display_features:
      'Notch (no Dynamic Island), True Tone, wide colour (P3), 2,000,000:1 contrast',
    charging:
      'USB-C: up to 50% in 30 min with a 20W adapter or higher; Qi wireless up to 7.5W (no MagSafe). Video playback up to 26 h',
    connectivity_other:
      'NFC with reader mode; Emergency SOS, Messages, Find My and Roadside Assistance via satellite; Crash Detection; no Ultra Wideband chip, no MagSafe',
    protection: 'Ceramic Shield front',
    bands_5g:
      'n1, n2, n3, n5, n7, n8, n12, n14, n20, n25, n26, n28, n29, n30, n38, n40, n41, n48, n53, n66, n70, n71, n75, n76, n77, n78, n79 (sub-6 GHz) - A3212',
    bands_4g:
      'FDD-LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 14, 17, 18, 19, 20, 25, 26, 28, 29, 30, 32, 66, 71; TD-LTE 34, 38, 39, 40, 41, 42, 48, 53 - A3212',
    cellular_technology: 'GSM/EDGE / UMTS/HSPA+ / LTE / 5G (Apple C1 modem)',
    sim_type: 'Dual eSIM; models sold outside the U.S. also have a nano-SIM tray',
    // As the sourced seed states them (DOS/Rate#1790).
    battery_type: 'Li-ion 4005 mAh (15.55 Wh)',
    nfc: true,
    // As the sourced seed states it (DOS/Rate#1787).
    video_recording:
      '4K Dolby Vision 24/25/30/60fps, 1080p Dolby Vision 25/30/60fps, 720p Dolby Vision 30fps, slo-mo 1080p 120/240fps, Cinematic video stabilization, Spatial Audio and stereo recording',
    certifications:
      'Model numbers A3212 (United States, Puerto Rico), A3408 (Canada, Mexico, Middle East and others), A3410 (China mainland), A3409 (other countries and regions, which covers Vietnam)',
  },
  'apple:iphone-17e': {
    // Sourced with the seed (flagship-seed-sourced-iphone-17e.ts, DOS/Rate#1737): one rear
    // camera, so a listing gets no invented ultrawide. Apple publishes no maximum wired
    // charging wattage or refresh rate, and the Vietnamese model (A3634) weighs 170 g.
    screen_size_inch: 6.1,
    battery_mah: 4005,
    ram_gb: 8,
    chipset: 'Apple A19 (3 nm)',
    cpu: '6-core CPU (2 performance + 4 efficiency cores)',
    gpu: 'Apple 4-core GPU with Neural Accelerators, hardware-accelerated ray tracing',
    os: 'iOS 26 (upgradable)',
    weight_g: 170,
    dimensions: '146.7 x 71.5 x 7.80 mm',
    resolution: '1170 x 2532 pixels (~460 ppi)',
    screen_type: 'Super Retina XDR OLED, HDR, 800 nits (typ), 1200 nits (HDR peak)',
    rear_camera: '48 MP Fusion Main, f/1.6, 26mm, OIS, Hybrid Focus Pixels',
    front_camera: '12 MP TrueDepth, f/1.9, autofocus with Focus Pixels',
    has_5g: true,
    release_date: 'March 2026',
    ip_rating: 'IP68 (up to 6 m for 30 min)',
    // The storages Apple Vietnam sells, and Wi-Fi and flash as the seed states them
    // (DOS/Rate#1739).
    storages_gb: [256, 512],
    wlan: 'Wi-Fi 6 (802.11ax) with 2x2 MIMO',
    flash: 'True Tone flash',
    location: 'GPS, GLONASS, Galileo, QZSS, BeiDou, NavIC; digital compass; iBeacon microlocation',
    // As the seed states them: no Camera Control, no Dynamic Island stated, no Ultra
    // Wideband or satellite features listed for Vietnam. Its sources state no loudspeaker
    // layout, headphone jack or SAR (DOS/Rate#1743).
    ...SOURCED_IPHONE_E_SPECS,
    display_features: 'True Tone, wide colour (P3), Haptic Touch, 2,000,000:1 contrast',
    charging:
      'USB-C: up to 50% in 30 min with a 20W adapter or higher; MagSafe and Qi2 wireless up to 15W. Video playback up to 26 h (streamed up to 21 h)',
    connectivity_other:
      'NFC with reader mode, Express Cards with power reserve; Emergency SOS; Crash Detection',
    protection: 'Ceramic Shield 2 front',
    bands_5g:
      'FDD n1, n2, n3, n5, n7, n8, n12, n20, n25, n26, n28, n30, n66, n70, n75; TDD n38, n40, n41, n48, n53, n77, n78, n79 (sub-6 GHz) - A3634',
    bands_4g:
      'FDD-LTE 1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 66; TD-LTE 34, 38, 39, 40, 41, 42, 48, 53 - A3634',
    cellular_technology: 'GSM/EDGE / UMTS/HSPA+ / LTE / 5G (Apple C1X modem)',
    sim_type: 'Nano-SIM and eSIM; dual eSIM supported (A3634)',
    // As the sourced seed states them (DOS/Rate#1790).
    battery_type: 'Li-ion 4005 mAh (15.556 Wh)',
    nfc: true,
    // As the sourced seed states it (DOS/Rate#1787).
    video_recording:
      '4K Dolby Vision 24/25/30/60fps, 1080p Dolby Vision 25/30/60fps, 720p Dolby Vision 30fps, slo-mo 1080p 120/240fps, Cinematic video stabilization, Spatial Audio and stereo recording',
    certifications:
      'Model numbers A3575 (United States, Puerto Rico, Canada, Japan, Mexico and others), A3635 (China mainland), A3634 (other countries and regions, which covers Vietnam)',
  },
  'apple:iphone-16-plus': {
    screen_size_inch: 6.7,
    battery_mah: 4674,
    ram_gb: 8,
    chipset: 'Apple A18 (3 nm)',
    cpu: 'Hexa-core (2x4.04 GHz + 4x2.20 GHz)',
    gpu: 'Apple GPU (5-core graphics)',
    os: 'iOS 18 (upgradable)',
    weight_g: 199,
    dimensions: '160.9 x 77.8 x 7.8 mm',
    resolution: '1290 x 2796 pixels (~460 ppi)',
    screen_type: 'Super Retina XDR OLED, HDR10, Dolby Vision, 2000 nits (peak)',
    refresh_rate_hz: 60,
    rear_camera: '48 MP, f/1.6 (wide, sensor-shift OIS)',
    second_camera: '12 MP, f/2.2 (ultrawide, PDAF)',
    front_camera: '12 MP, f/1.9 (wide, PDAF) + SL 3D',
    charging_w: 25,
    has_5g: true,
    release_date: 'September 2024',
    ip_rating: 'IP68 (6m up to 30 mins)',
  },
  'apple:iphone-15-pro-max': {
    screen_size_inch: 6.7,
    battery_mah: 4441,
    ram_gb: 8,
    chipset: 'Apple A17 Pro (3 nm)',
    cpu: 'Hexa-core (2x3.78 GHz + 4x2.11 GHz)',
    gpu: 'Apple GPU (6-core graphics)',
    os: 'iOS 17 (upgradable to iOS 18)',
    weight_g: 221,
    dimensions: '159.9 x 76.7 x 8.3 mm',
    resolution: '1290 x 2796 pixels (~460 ppi)',
    screen_type: 'LTPO Super Retina XDR OLED, 120Hz, HDR10, Dolby Vision, 2000 nits (HBM)',
    refresh_rate_hz: 120,
    rear_camera: '48 MP, f/1.8, 24mm (wide), dual pixel PDAF, sensor-shift OIS',
    second_camera:
      '12 MP, f/2.8, 120mm (periscope telephoto), 5x optical zoom, 3D sensor-shift OIS',
    third_camera: '12 MP, f/2.2, 13mm, 120˚ (ultrawide), dual pixel PDAF + TOF 3D LiDAR',
    front_camera: '12 MP, f/1.9, 23mm (wide), PDAF, OIS + SL 3D',
    charging_w: 27,
    has_5g: true,
    release_date: 'September 2023',
    ip_rating: 'IP68 (6m up to 30 mins)',
    // Apple's tech specs (https://support.apple.com/en-us/111828) list an Action button and
    // no Camera Control, which came with the iPhone 16 (DOS/Rate#1748).
    keys: 'Action button, side button, volume buttons',
  },
  'apple:iphone-15': {
    screen_size_inch: 6.1,
    battery_mah: 3349,
    ram_gb: 6,
    chipset: 'Apple A16 Bionic (4 nm)',
    cpu: 'Hexa-core (2x3.46 GHz + 4x2.02 GHz)',
    gpu: 'Apple GPU (5-core graphics)',
    os: 'iOS 17 (upgradable to iOS 18)',
    weight_g: 171,
    dimensions: '147.6 x 71.6 x 7.8 mm',
    resolution: '1179 x 2556 pixels (~460 ppi)',
    screen_type: 'Super Retina XDR OLED, HDR10, 2000 nits (peak)',
    refresh_rate_hz: 60,
    rear_camera: '48 MP, f/1.6 (wide, sensor-shift OIS)',
    second_camera: '12 MP, f/2.4 (ultrawide)',
    front_camera: '12 MP, f/1.9 (wide, PDAF) + SL 3D',
    charging_w: 20,
    has_5g: true,
    release_date: 'September 2023',
    ip_rating: 'IP68 (6m up to 30 mins)',
    // Apple's tech specs (https://support.apple.com/en-us/111831) list a Ring/Silent switch,
    // neither an Action button nor Camera Control (DOS/Rate#1748).
    keys: 'Ring/Silent switch, side button, volume buttons',
  },
  'samsung:galaxy-s24-ultra': {
    screen_size_inch: 6.8,
    battery_mah: 5000,
    ram_gb: 12,
    chipset: 'Qualcomm Snapdragon 8 Gen 3 for Galaxy (4 nm)',
    cpu: 'Octa-core (1x3.39GHz Cortex-X4 & 3x3.1GHz Cortex-A720 & 2x2.9GHz Cortex-A720 & 2x2.2GHz Cortex-A520)',
    gpu: 'Adreno 750 (1 GHz)',
    os: 'Android 14, One UI 6.1',
    weight_g: 232,
    dimensions: '162.3 x 79 x 8.6 mm',
    resolution: '1440 x 3120 pixels (~505 ppi)',
    screen_type: 'Dynamic LTPO AMOLED 2X, 120Hz, HDR10+, 2600 nits (peak)',
    refresh_rate_hz: 120,
    rear_camera: '200 MP, f/1.7, 24mm (wide), multi-directional PDAF, OIS',
    second_camera: '50 MP, f/3.4, 111mm (periscope telephoto), PDAF, OIS, 5x optical zoom',
    third_camera: '10 MP, f/2.4, 67mm (telephoto), Dual Pixel PDAF, OIS, 3x optical zoom',
    fourth_camera: '12 MP, f/2.2, 13mm, 120˚ (ultrawide), Dual Pixel PDAF',
    front_camera: '12 MP, f/2.2, 26mm (wide), Dual Pixel PDAF',
    charging_w: 45,
    has_5g: true,
    release_date: 'January 2024',
    ip_rating: 'IP68 (1.5m up to 30 mins)',
  },
  'samsung:galaxy-s25-ultra': {
    screen_size_inch: 6.9,
    battery_mah: 5000,
    ram_gb: 12,
    chipset: 'Qualcomm Snapdragon 8 Elite for Galaxy (3 nm)',
    cpu: 'Octa-core (2x4.47 GHz Oryon V2 Phoenix L + 6x3.53 GHz Oryon V2 Phoenix M)',
    gpu: 'Adreno 830',
    os: 'Android 15, One UI 7',
    weight_g: 218,
    dimensions: '162.8 x 77.6 x 8.2 mm',
    resolution: '1440 x 3120 pixels (~498 ppi)',
    screen_type: 'Dynamic LTPO AMOLED 2X, 120Hz, HDR10+, 2600 nits (peak)',
    refresh_rate_hz: 120,
    rear_camera: '200 MP, f/1.7, 24mm (wide), multi-directional PDAF, OIS',
    second_camera: '50 MP, f/3.4, 111mm (periscope telephoto), PDAF, OIS, 5x optical zoom',
    third_camera: '10 MP, f/2.4, 67mm (telephoto), Dual Pixel PDAF, OIS, 3x optical zoom',
    fourth_camera: '50 MP, f/1.9, 120˚ (ultrawide), Dual Pixel PDAF',
    front_camera: '12 MP, f/2.2, 26mm (wide), Dual Pixel PDAF',
    charging_w: 45,
    has_5g: true,
    release_date: 'January 2025',
    ip_rating: 'IP68 (1.5m up to 30 mins)',
  },
  'samsung:galaxy-a55': {
    screen_size_inch: 6.6,
    battery_mah: 5000,
    ram_gb: 8,
    chipset: 'Exynos 1480 (4 nm)',
    cpu: 'Octa-core (4x2.75 GHz Cortex-A78 & 4x2.0 GHz Cortex-A55)',
    gpu: 'Xclipse 530',
    os: 'Android 14, One UI 6.1',
    weight_g: 213,
    dimensions: '161.1 x 77.4 x 8.2 mm',
    resolution: '1080 x 2340 pixels (~390 ppi)',
    screen_type: 'Super AMOLED, 120Hz, HDR10+, 1000 nits (HBM)',
    refresh_rate_hz: 120,
    rear_camera: '50 MP, f/1.8 (wide), PDAF, OIS',
    second_camera: '12 MP, f/2.2, 123˚ (ultrawide)',
    third_camera: '5 MP, f/2.4 (macro)',
    front_camera: '32 MP, f/2.2, 26mm (wide)',
    charging_w: 25,
    has_5g: true,
    release_date: 'March 2024',
    ip_rating: 'IP67 (1m up to 30 mins)',
  },
  'xiaomi:14-ultra': {
    screen_size_inch: 6.73,
    battery_mah: 5000,
    ram_gb: 16,
    chipset: 'Qualcomm Snapdragon 8 Gen 3 (4 nm)',
    cpu: 'Octa-core (1x3.3 GHz Cortex-X4 & 3x3.2 GHz Cortex-A720 & 2x3.0 GHz Cortex-A720 & 2x2.3 GHz Cortex-A520)',
    gpu: 'Adreno 750',
    os: 'Android 14, HyperOS',
    weight_g: 219,
    dimensions: '161.4 x 75.3 x 9.2 mm',
    resolution: '1440 x 3200 pixels (~522 ppi)',
    screen_type: 'LTPO AMOLED, 68B colors, 120Hz, Dolby Vision, HDR10+, 3000 nits (peak)',
    refresh_rate_hz: 120,
    rear_camera: '50 MP, f/1.6-f/4.0, 23mm (wide), 1.0"-type sensor, multi-directional PDAF, OIS',
    second_camera: '50 MP, f/1.8, 75mm (telephoto), PDAF, OIS, 3.2x optical zoom',
    third_camera: '50 MP, f/2.5, 120mm (periscope telephoto), PDAF, OIS, 5x optical zoom',
    fourth_camera: '50 MP, f/1.8, 12mm, 122˚ (ultrawide), Dual-Pixel PDAF',
    front_camera: '32 MP, f/2.0, 22mm (wide)',
    charging_w: 90,
    has_5g: true,
    release_date: 'February 2024',
    ip_rating: 'IP68 (1.5m up to 30 mins)',
  },
  'google:pixel-9-pro-xl': {
    screen_size_inch: 6.8,
    battery_mah: 5060,
    ram_gb: 16,
    chipset: 'Google Tensor G4 (4 nm)',
    cpu: 'Octa-core (1x3.1 GHz Cortex-X4 & 3x2.6 GHz Cortex-A720 & 4x1.92 GHz Cortex-A520)',
    gpu: 'Mali-G715 MC7',
    os: 'Android 14 (7 major upgrades)',
    weight_g: 221,
    dimensions: '162.8 x 76.6 x 8.5 mm',
    resolution: '1344 x 2992 pixels (~486 ppi)',
    screen_type: 'LTPO OLED, 120Hz, HDR10+, 3000 nits (peak)',
    refresh_rate_hz: 120,
    rear_camera: '50 MP, f/1.7, 25mm (wide), multi-directional PDAF, OIS',
    second_camera:
      '48 MP, f/2.8, 113mm (periscope telephoto), Dual-Pixel PDAF, OIS, 5x optical zoom',
    third_camera: '48 MP, f/1.7, 123˚ (ultrawide), Dual-Pixel PDAF',
    front_camera: '42 MP, f/2.2, 17mm (ultrawide), PDAF',
    charging_w: 37,
    has_5g: true,
    release_date: 'August 2024',
    ip_rating: 'IP68 (1.5m up to 30 mins)',
  },
  'apple:ipad-pro-m4': {
    screen_size_inch: 11.0,
    battery_mah: 8160,
    ram_gb: 8,
    chipset: 'Apple M4 (3 nm)',
    cpu: '9-core / 10-core Apple Silicon M4',
    gpu: 'Apple 10-core GPU with hardware ray tracing',
    os: 'iPadOS 17.5 (upgradable to iPadOS 18)',
    weight_g: 444,
    dimensions: '249.7 x 177.5 x 5.3 mm',
    resolution: '1668 x 2420 pixels (~264 ppi)',
    screen_type: 'Ultra Retina XDR Tandem OLED, 120Hz ProMotion, HDR10, Dolby Vision, 1600 nits',
    refresh_rate_hz: 120,
    rear_camera: '12 MP, f/1.8 (wide), dual pixel PDAF + TOF 3D LiDAR scanner',
    front_camera: '12 MP, f/2.4, 122˚ (ultrawide, Center Stage) + Face ID',
    charging_w: 30,
    // The Wi-Fi + Cellular models support "5G (sub-6 GHz) with 4x4 MIMO": Apple's Tech Specs,
    // https://support.apple.com/en-us/119892 (11-inch) and
    // https://support.apple.com/en-us/119891 (13-inch). Like apple:watch-series-11, the flag
    // describes the model line (DOS/Rate#1793).
    has_5g: true,
    release_date: 'May 2024',
    // No ip_rating: its entry stated body materials, not a rating (DOS/Rate#1790).
  },
  'apple:macbook-air-m3': {
    screen_size_inch: 13.6,
    battery_mah: 4580,
    ram_gb: 16,
    chipset: 'Apple M3 (3 nm)',
    cpu: '8-core CPU (4 performance + 4 efficiency cores)',
    gpu: '10-core Apple M3 GPU',
    os: 'macOS Sequoia',
    weight_g: 1240,
    dimensions: '304.1 x 215 x 11.3 mm',
    resolution: '2560 x 1664 pixels (~224 ppi)',
    screen_type: 'Liquid Retina IPS, 500 nits, Wide color (P3), True Tone',
    refresh_rate_hz: 60,
    front_camera: '1080p FaceTime HD camera',
    charging_w: 70,
    has_5g: false,
    release_date: 'March 2024',
    // No ip_rating: its entry stated body materials, not a rating (DOS/Rate#1790).
    // Apple's Tech Specs (https://support.apple.com/en-us/118551) list a 3.5 mm headphone
    // jack (DOS/Rate#1754).
    headphone_jack_35mm: true,
  },
  'apple:watch-ultra-2': {
    screen_size_inch: 1.92,
    battery_mah: 564,
    ram_gb: 2,
    chipset: 'Apple S9 SiP (Dual-core 64-bit)',
    cpu: 'Dual-core + 4-core Neural Engine',
    gpu: 'PowerVR',
    os: 'watchOS 11',
    weight_g: 61.4,
    dimensions: '49 x 44 x 14.4 mm',
    resolution: '502 x 410 pixels (~338 ppi)',
    screen_type: 'Retina LTPO2 OLED, Sapphire crystal, 3000 nits (peak)',
    refresh_rate_hz: 60,
    charging_w: 15,
    // LTE and UMTS cellular, no 5G (DOS/Rate#1790).
    has_5g: false,
    release_date: 'September 2023',
    ip_rating: 'IP6X + 100m water resistant (EN13319, MIL-STD 810H)',
    only_storage_gb: 64,
  },
  'apple:airpods-pro-2': {
    battery_mah: 523,
    chipset: 'Apple H2 headphone chip + Apple U1 chip (MagSafe Case)',
    cpu: 'Apple H2 custom acoustic DSP',
    os: 'iOS / macOS / Spatial Audio firmware',
    weight_g: 50.8,
    dimensions: '45.2 x 60.6 x 21.7 mm (Case)',
    charging_w: 5,
    has_5g: false,
    release_date: 'September 2023',
    ip_rating: 'IP54 dust, sweat, and water resistant',
  },
  'sony:wf-1000xm5': {
    battery_mah: 500,
    chipset: 'Sony Integrated Processor V2 + HD Noise Cancelling Processor QN2e',
    cpu: 'Dual-processor 24-bit Audio DSP',
    os: 'Sony Sound Connect (LDAC / Multipoint)',
    weight_g: 49,
    dimensions: '64.6 x 40.0 x 26.5 mm (Case)',
    charging_w: 5,
    has_5g: false,
    release_date: 'July 2023',
    ip_rating: 'IPX4 water resistant',
  },
  'samsung:galaxy-tab-s10-ultra': {
    screen_size_inch: 14.6,
    battery_mah: 11200,
    ram_gb: 12,
    chipset: 'MediaTek Dimensity 9300+ (4 nm)',
    cpu: 'Octa-core (1x3.4 GHz Cortex-X4 & 3x2.8 GHz Cortex-X4 & 4x2.0 GHz Cortex-A720)',
    gpu: 'Immortalis-G720 MC12',
    os: 'Android 14, One UI 6.1.1 (Galaxy AI)',
    weight_g: 718,
    dimensions: '326.4 x 208.6 x 5.4 mm',
    resolution: '1848 x 2960 pixels (~239 ppi)',
    screen_type: 'Dynamic AMOLED 2X, 120Hz, HDR10+, Anti-Reflection coating',
    refresh_rate_hz: 120,
    rear_camera: '13 MP, f/2.0, 26mm (wide), AF',
    second_camera: '8 MP, f/2.2 (ultrawide)',
    front_camera: '12 MP, f/2.2 (wide) + 12 MP, f/2.4, 120˚ (ultrawide)',
    charging_w: 45,
    has_5g: true,
    release_date: 'September 2024',
    // Without the body materials or ear tips its entry also stated (DOS/Rate#1790).
    ip_rating: 'IP68 dust/water resistant (1.5m for 30 min)',
  },
  'xiaomi:pad-6s-pro': {
    screen_size_inch: 12.4,
    battery_mah: 10000,
    ram_gb: 8,
    chipset: 'Qualcomm SM8550-AB Snapdragon 8 Gen 2 (4 nm)',
    cpu: 'Octa-core (1x3.2 GHz Cortex-X3 & 4x2.8 GHz & 3x2.0 GHz)',
    gpu: 'Adreno 740',
    os: 'Android 14, HyperOS',
    weight_g: 590,
    dimensions: '278.7 x 191.6 x 6.3 mm',
    resolution: '2032 x 3048 pixels, 3:2 ratio (~295 ppi)',
    screen_type: 'IPS LCD, 68B colors, 144Hz, HDR10, Dolby Vision, 900 nits',
    refresh_rate_hz: 144,
    rear_camera: '50 MP, f/1.8 (wide), PDAF',
    second_camera: '2 MP, f/2.4 (depth)',
    front_camera: '32 MP, f/2.2 (wide, FocusFrame)',
    charging_w: 120,
    has_5g: false,
    release_date: 'February 2024',
    // No ip_rating: its entry stated body materials, not a rating (DOS/Rate#1790).
  },
  'asus:zenbook-s-14': {
    screen_size_inch: 14.0,
    battery_mah: 6200,
    ram_gb: 32,
    chipset: 'Intel Core Ultra 7 258V (Lunar Lake, 47 TOPS NPU)',
    cpu: '8-core (4 P-cores + 4 LPE-cores, up to 4.8 GHz)',
    gpu: 'Intel Arc 140V GPU',
    os: 'Windows 11 Home Copilot+ PC',
    weight_g: 1200,
    dimensions: '310.3 x 214.7 x 11.9 mm',
    resolution: '2880 x 1800 pixels, 16:10 (3K Lumina OLED)',
    screen_type: 'ASUS Lumina OLED, 120Hz, 100% DCI-P3, DisplayHDR True Black 500',
    refresh_rate_hz: 120,
    front_camera: '1080p FHD AiSense IR Webcam with privacy shutter',
    charging_w: 65,
    has_5g: false,
    release_date: 'September 2024',
    // No ip_rating: its entry stated body materials, not a rating (DOS/Rate#1790).
  },
  'lenovo:thinkpad-x1-carbon-gen-12': {
    screen_size_inch: 14.0,
    battery_mah: 4900,
    ram_gb: 32,
    chipset: 'Intel Core Ultra 7 155U / 165U (Intel AI Boost NPU)',
    cpu: '12-core (2 P-cores + 8 E-cores + 2 LPE-cores, up to 4.8 GHz)',
    gpu: 'Intel Graphics (Integrated)',
    os: 'Windows 11 Pro 64-bit',
    weight_g: 1090,
    dimensions: '312.8 x 214.75 x 14.96 mm',
    resolution: '2880 x 1800 pixels, 16:10 (2.8K OLED Anti-Glare)',
    screen_type: '2.8K OLED, 120Hz, 400 nits, 100% DCI-P3, Dolby Vision, Eyesafe',
    refresh_rate_hz: 120,
    front_camera: 'FHD 1080p MIPI + IR discrete camera with physical shutter',
    charging_w: 65,
    has_5g: false,
    release_date: 'March 2024',
    // No ip_rating: its entry stated body materials, not a rating (DOS/Rate#1790).
  },
  'samsung:galaxy-watch-ultra': {
    screen_size_inch: 1.5,
    battery_mah: 590,
    ram_gb: 2,
    chipset: 'Samsung Exynos W1000 (3 nm GAA)',
    cpu: 'Penta-core (1x1.6 GHz Cortex-A78 & 4x1.5 GHz Cortex-A55)',
    gpu: 'Mali-G68 MP2',
    os: 'Wear OS 5, One UI Watch 6',
    weight_g: 60.5,
    dimensions: '47.4 x 47.4 x 12.1 mm',
    resolution: '480 x 480 pixels (~327 ppi)',
    screen_type: 'Super AMOLED, Sapphire crystal glass, 3000 nits (peak)',
    refresh_rate_hz: 60,
    charging_w: 10,
    has_5g: false,
    release_date: 'July 2024',
    // Without the body materials or ear tips its entry also stated (DOS/Rate#1790).
    ip_rating: 'IP68 + 10ATM water resistant (100m, MIL-STD-810H)',
    only_storage_gb: 32,
  },
  'garmin:forerunner-265': {
    screen_size_inch: 1.3,
    battery_mah: 410,
    ram_gb: 1,
    chipset: 'Garmin Ultra-Low-Power Sports SoC + Multi-Band SatIQ GNSS',
    cpu: 'Garmin Dual-Core RTOS + Firstbeat Analytics Engine',
    os: 'Garmin OS (Connect IQ)',
    weight_g: 47,
    dimensions: '46.1 x 46.1 x 12.9 mm',
    resolution: '416 x 416 pixels',
    screen_type: 'AMOLED Touchscreen, Corning Gorilla Glass 3, Always-On Option',
    refresh_rate_hz: 60,
    charging_w: 5,
    has_5g: false,
    release_date: 'March 2023',
    // Without the body materials or ear tips its entry also stated (DOS/Rate#1790).
    ip_rating: '5 ATM water resistant (50m swim-ready)',
    only_storage_gb: 8,
  },
  'samsung:galaxy-buds3-pro': {
    battery_mah: 515,
    chipset: 'Samsung Proprietary Bluetooth 5.4 SoC + Dual Amplifier',
    cpu: 'Galaxy AI Adaptive ANC & Real-Time Interpreter DSP',
    os: 'Galaxy Wearable (SSC UHQ 24-bit/96kHz)',
    weight_g: 57.4,
    dimensions: '48.7 x 58.9 x 24.4 mm (Case)',
    charging_w: 5,
    has_5g: false,
    release_date: 'July 2024',
    ip_rating: 'IP57 dust and water resistant (1m up to 30 mins)',
  },
  // === 2026 Flagship Lineup (Smartphones, Tablets, Laptops, Smartwatches, Earbuds) ===
  'xiaomi:18-pro-max': {
    screen_size_inch: 6.9,
    battery_mah: 6500,
    ram_gb: 16,
    chipset: 'Qualcomm Snapdragon 8 Elite Gen 2 (2 nm)',
    cpu: 'Octa-core (2x4.60 GHz Oryon V2 Phoenix L + 6x3.80 GHz Oryon V2 Phoenix M)',
    gpu: 'Adreno 840',
    os: 'Android 16, HyperOS 3',
    weight_g: 226,
    dimensions: '162.8 x 77.2 x 8.4 mm',
    resolution: '1440 x 3200 pixels (~510 ppi) + 2.1" Rear LTPO AMOLED',
    screen_type: 'LTPO AMOLED, 68B colors, 120Hz, Dolby Vision, HDR10+, 3500 nits (peak)',
    refresh_rate_hz: 120,
    rear_camera: '50 MP, f/1.4-4.0, 23mm (wide), 1.0"-type LYT-900, variable aperture, OIS',
    second_camera:
      '200 MP, f/2.6, 100mm (periscope telephoto), multi-directional PDAF, OIS, 4.3x optical zoom',
    third_camera: '50 MP, f/1.8, 14mm, 115˚ (ultrawide), dual pixel PDAF',
    front_camera: '32 MP, f/2.0, 22mm (wide), HDR, 4K@60fps',
    charging_w: 120,
    has_5g: true,
    release_date: 'September 2026',
    ip_rating: 'IP68/IP69 dust/water resistant (high-pressure water jets; immersible up to 2m)',
  },
  'xiaomi:17-pro-max': {
    // Sourced with wave 6d (flagship-seed-sourced-wave6d-xiaomi.ts, DOS/Rate#2646) from
    // mi.com/prod/xiaomi-17-pro-max/specs and mi.com/shop/buy/detail?product_id=21936:
    // Xiaomi sells 12GB+512GB, 16GB+512GB and 16GB+1TB, so 512GB has no single default RAM.
    screen_size_inch: 6.9,
    battery_mah: 7500,
    ram_by_storage_gb: { 1024: 16 },
    storages_gb: [512, 1024],
    chipset: 'Snapdragon 8 Elite Gen 5 Mobile Platform (3 nm)',
    cpu: 'Qualcomm Oryon 3rd-gen, up to 4.60GHz',
    gpu: 'Adreno GPU',
    os: 'Xiaomi HyperOS 3',
    weight_g: 219,
    dimensions: '162.9 x 77.6 x 8.0 mm',
    resolution: '2608 x 1200 pixels',
    screen_type:
      'AMOLED, 120Hz, P3, HDR10+, HDR Vivid, Dolby Vision, 3500 nits (peak) + 2.9" AMOLED rear display',
    refresh_rate_hz: 120,
    rear_camera: '50 MP Leica, Light Hunter 950L, f/1.67, 23mm, OIS, QPD',
    second_camera:
      '50 MP Leica periscope telephoto, 1/2", f/2.6, 5x optical zoom, 30cm telemacro, OIS',
    third_camera: '50 MP Leica ultrawide, f/2.4, 17mm, 102° FOV, 5cm macro, AF',
    front_camera: '50 MP, f/2.2, 90° FOV, AF, 4K@30/60fps',
    charging_w: 100,
    has_5g: true,
    release_date: '',
    ip_rating: 'IP68 (IEC 60529: up to 6 m for 30 min)',
    bluetooth: '5.4',
    wlan: 'Wi-Fi 7, Wi-Fi 6 Enhanced, 2.4GHz + 5GHz, MLO, 2x2 MIMO',
    usb: 'USB Type-C, USB 3.2 Gen 1',
    nfc: true,
    headphone_jack_35mm: false,
    loudspeaker: 'Dual stereo speakers, 4-mic array',
    flash: 'Rear LED flash',
    sim_type: 'Dual Nano-SIM (5G + 5G)',
  },
  'apple:iphone-18-pro-max': {
    // Sourced with the seeds (flagship-seed-sourced-2026.ts); Apple and
    // GSMArena publish no charging wattage for this model.
    screen_size_inch: 6.9,
    battery_mah: 5391,
    ram_gb: 12,
    chipset: 'Apple A20 Pro (2 nm)',
    cpu: 'Hexa-core (2x4.93 GHz + 4x2.64 GHz)',
    gpu: 'Apple 7-core GPU with Neural Accelerators, hardware-accelerated ray tracing',
    os: 'iOS 27',
    weight_g: 249,
    dimensions: '163.4 x 78.0 x 8.75 mm',
    resolution: '1320 x 2868 pixels (~460 ppi)',
    screen_type:
      'LTPO Super Retina XDR OLED, ProMotion up to 120Hz, HDR, Dolby Vision, 3000 nits (outdoor peak)',
    refresh_rate_hz: 120,
    rear_camera:
      '48 MP Fusion Main, variable aperture f/1.48-f/4.0, 24mm, 1/1.28", dual pixel PDAF, sensor-shift OIS',
    second_camera: '48 MP Fusion Ultra Wide, f/2.2, 13mm, 120°, PDAF',
    third_camera:
      '48 MP Fusion Telephoto, f/2.8, 100mm (4x), tetraprism periscope, 3D sensor-shift OIS',
    front_camera: '18 MP Center Stage, f/1.9, 20mm, PDAF',
    has_5g: true,
    release_date: 'September 2026',
    ip_rating: 'IP68 (up to 6 m for 30 min)',
    // As the sourced seed states it (DOS/Rate#1748).
    loudspeaker: 'Yes, stereo speakers',
    // As the sourced seed states them (DOS/Rate#1761).
    flash: 'Adaptive True Tone flash',
    bluetooth: '6',
    wlan: 'Wi-Fi 7 (802.11be) 2x2 MIMO, tri-band, hotspot (Apple N1 wireless chip)',
    usb: 'USB-C, USB 3 (up to 10Gb/s), DisplayPort',
    location: 'Dual-frequency GPS (L1+L5), GLONASS, Galileo, QZSS, BeiDou, NavIC',
    headphone_jack_35mm: false,
    audio_features: 'Spatial Audio recording, Audio Mix, wind noise reduction',
    certifications: 'Vietnam model A3717 (apple.com/vn lists model versions A3714 and A3717)',
    // As the sourced seed states them (DOS/Rate#1787).
    video_recording:
      '4K Dolby Vision 24/25/30/60/100/120fps, 1080p 25/30/60/120/240fps, ProRes and ProRes RAW up to 4K120 (external recording), Apple Log 2, ACES, Genlock, spatial video, 4 studio-quality mics',
    bands_4g:
      '1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 34, 38, 39, 40, 41, 42, 48, 53, 66, 106 - A3717',
    sim_type: 'Nano-SIM + eSIM (dual eSIM supported)',
    // As the sourced seed states them (DOS/Rate#1790).
    keys: 'Action button, Camera Control, side button, volume up/down',
    materials:
      'Aluminium unibody (85% recycled aluminium enclosure), Ceramic Shield 2 front, Ceramic Shield back',
    biometrics: 'Face ID (TrueDepth in the Center Stage front camera)',
    protection: 'Ceramic Shield 2, anti-reflective coating',
    display_features:
      'Always-On display, Dynamic Island, True Tone, P3 wide colour, 2,000,000:1 contrast',
    sensors:
      'Face ID, LiDAR Scanner, barometer, high dynamic range gyro, high-g accelerometer, proximity sensor, dual ambient light sensors',
    connectivity_other:
      'Thread, 2nd-gen Ultra Wideband chip, Emergency SOS / Messages / Find My via satellite (availability varies by region), Crash Detection',
    storage_expansion: 'No',
    reverse_charging: '4.5W reverse wired',
    nfc: true,
    charging:
      'Wired USB-C PD3.2 with AVS: 50% in ~15 min with a 60W+ adapter; MagSafe and Qi2 wireless up to 25W (50% in 30 min with 35W+ adapter); 4.5W reverse wired. Video playback up to 43 h (VN)',
    battery_type:
      'Li-Ion 5391 mAh (Nano-SIM model; 5567 mAh is the eSIM-only US model), non-removable',
    bands_5g:
      '1, 2, 3, 5, 7, 8, 12, 20, 25, 26, 28, 30, 38, 40, 41, 48, 53, 66, 70, 75, 77, 78, 79 SA/NSA/Sub6 - A3717',
    cellular_technology: 'GSM / HSPA / LTE / 5G (Apple C2 modem)',
  },
  'apple:iphone-18-pro': {
    // Sourced with the seeds (flagship-seed-sourced-2026.ts); Apple and
    // GSMArena publish no charging wattage for this model.
    screen_size_inch: 6.3,
    battery_mah: 4056,
    ram_gb: 12,
    chipset: 'Apple A20 Pro (2 nm)',
    cpu: 'Hexa-core (2x4.93 GHz + 4x2.64 GHz)',
    gpu: 'Apple 7-core GPU with Neural Accelerators, hardware-accelerated ray tracing',
    os: 'iOS 27',
    weight_g: 211,
    dimensions: '150.0 x 71.9 x 8.75 mm',
    resolution: '1206 x 2622 pixels (~460 ppi)',
    screen_type:
      'LTPO Super Retina XDR OLED, ProMotion up to 120Hz, HDR, Dolby Vision, 3000 nits (outdoor peak)',
    refresh_rate_hz: 120,
    rear_camera:
      '48 MP Fusion Main, variable aperture f/1.48-f/4.0, 24mm, 1/1.28", dual pixel PDAF, sensor-shift OIS',
    second_camera: '48 MP Fusion Ultra Wide, f/2.2, 13mm, 120°, PDAF',
    third_camera:
      '48 MP Fusion Telephoto, f/2.8, 100mm (4x), tetraprism periscope, 3D sensor-shift OIS',
    front_camera: '18 MP Center Stage, f/1.9, 20mm, PDAF',
    has_5g: true,
    release_date: 'September 2026',
    ip_rating: 'IP68 (up to 6 m for 30 min)',
    // As the sourced seed states it (DOS/Rate#1748).
    loudspeaker: 'Yes, stereo speakers',
    // As the sourced seed states them (DOS/Rate#1761).
    flash: 'Adaptive True Tone flash',
    bluetooth: '6',
    wlan: 'Wi-Fi 7 (802.11be) 2x2 MIMO, tri-band, hotspot (Apple N1 wireless chip)',
    usb: 'USB-C, USB 3 (up to 10Gb/s), DisplayPort',
    location: 'Dual-frequency GPS (L1+L5), GLONASS, Galileo, QZSS, BeiDou, NavIC',
    headphone_jack_35mm: false,
    audio_features: 'Spatial Audio recording, Audio Mix, wind noise reduction',
    certifications: 'Vietnam model A3714 (apple.com/vn lists model versions A3714 and A3717)',
    // As the sourced seed states them (DOS/Rate#1787).
    video_recording:
      '4K Dolby Vision 24/25/30/60/100/120fps, 1080p 25/30/60/120/240fps, ProRes and ProRes RAW up to 4K120 (external recording), Apple Log 2, ACES, Genlock, spatial video, 4 studio-quality mics',
    bands_4g:
      '1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 30, 32, 34, 38, 39, 40, 41, 42, 48, 53, 66, 106 - A3714',
    sim_type: 'Nano-SIM + eSIM (dual eSIM supported)',
    // As the sourced seed states them (DOS/Rate#1790).
    keys: 'Action button, Camera Control, side button, volume up/down',
    materials:
      'Aluminium unibody (85% recycled aluminium enclosure), Ceramic Shield 2 front, Ceramic Shield back',
    biometrics: 'Face ID (TrueDepth in the Center Stage front camera)',
    protection: 'Ceramic Shield 2, anti-reflective coating',
    display_features:
      'Always-On display, Dynamic Island, True Tone, P3 wide colour, 2,000,000:1 contrast',
    sensors:
      'Face ID, LiDAR Scanner, barometer, high dynamic range gyro, high-g accelerometer, proximity sensor, dual ambient light sensors',
    connectivity_other:
      'Thread, 2nd-gen Ultra Wideband chip, Emergency SOS / Messages / Find My via satellite (availability varies by region), Crash Detection',
    storage_expansion: 'No',
    reverse_charging: '4.5W reverse wired',
    nfc: true,
    charging:
      'Wired USB-C PD3.2 with AVS: 50% in ~15 min with a 60W+ adapter; MagSafe and Qi2 wireless up to 25W (50% in 30 min with 35W+ adapter); 4.5W reverse wired. Video playback up to 34 h (VN)',
    battery_type:
      'Li-Ion 4056 mAh (Nano-SIM model; 4288 mAh is the eSIM-only model, unconfirmed), non-removable',
    bands_5g:
      '1, 2, 3, 5, 7, 8, 12, 20, 25, 26, 28, 30, 38, 40, 41, 48, 53, 66, 70, 75, 77, 78, 79 SA/NSA/Sub6 - A3714',
    cellular_technology: 'GSM / HSPA / LTE / 5G (Apple C2 modem)',
  },
  'samsung:galaxy-s26-ultra': {
    // Sourced with the seeds (flagship-seed-sourced-2026.ts).
    screen_size_inch: 6.9,
    battery_mah: 5000,
    ram_gb: 12,
    chipset: 'Qualcomm Snapdragon 8 Elite Gen 5 for Galaxy (3 nm)',
    cpu: 'Octa-core (2x4.74 GHz Oryon V3 Phoenix L + 6x3.62 GHz Oryon V3 Phoenix M)',
    gpu: 'Adreno 840 (1.3 GHz)',
    os: 'Android 16, One UI 8.5',
    weight_g: 214,
    dimensions: '163.6 x 78.1 x 7.9 mm',
    resolution: '1440 x 3120 pixels (~500 ppi)',
    screen_type: 'Dynamic LTPO AMOLED 2X, 120Hz, HDR10+, 2600 nits (peak)',
    refresh_rate_hz: 120,
    rear_camera: '200 MP, f/1.4, 23mm (wide), 1/1.3", multi-directional PDAF, OIS',
    second_camera: '50 MP, f/1.9, 120˚ (ultrawide), 1/2.5", dual pixel PDAF',
    third_camera: '50 MP, f/2.9, 111mm (periscope telephoto), PDAF, OIS, 5x optical zoom',
    fourth_camera: '10 MP, f/2.4, 67mm (telephoto), PDAF, OIS, 3x optical zoom',
    front_camera: '12 MP, f/2.2, 23mm (wide), dual pixel PDAF',
    charging_w: 60,
    ram_by_storage_gb: { 1024: 16 },
    has_5g: true,
    release_date: 'February 2026',
    ip_rating: 'IP68 dust/water resistant (up to 1.5m for 30 min)',
    // As the sourced seed states them (GSMArena) (DOS/Rate#1748).
    loudspeaker: 'Yes, with stereo speakers',
    sar_head: '1.09 W/kg',
    sar_body: '1.19 W/kg',
    // As the sourced seed states them (GSMArena); its sources state no certifications
    // (DOS/Rate#1761).
    flash: 'LED flash, laser AF, auto-HDR, panorama',
    bluetooth: '6.0',
    wlan: 'Wi-Fi 802.11 a/b/g/n/ac/6e/7, tri-band, Wi-Fi Direct',
    usb: 'USB Type-C 3.2, DisplayPort 1.2, OTG',
    location: 'GPS, GLONASS, BDS, GALILEO, QZSS',
    headphone_jack_35mm: false,
    audio_features: 'High-bitrate audio',
    // As the sourced seed states them (GSMArena) (DOS/Rate#1787).
    materials: 'Glass front (Gorilla Armor 2), glass back (Gorilla Glass Victus 2), aluminum frame',
    biometrics: 'Fingerprint (under display, ultrasonic)',
    display_features: 'Privacy display',
    sensors:
      'Fingerprint (under display, ultrasonic), accelerometer, gyro, proximity, compass, barometer',
    video_recording:
      '8K@24/30fps, 4K@30/60/120fps, 1080p@30/60/120/240fps, 10-bit HDR, HDR10+, stereo sound rec., gyro-EIS',
    bands_4g:
      '1, 2, 3, 4, 5, 7, 8, 12, 13, 17, 18, 19, 20, 25, 26, 28, 32, 38, 39, 40, 41, 66 (International)',
    sim_type: 'Nano-SIM + Nano-SIM + eSIM (max 2 at a time) (International)',
    // As the sourced seed states them (DOS/Rate#1790).
    protection: 'Corning Gorilla Armor 2, DX anti-reflective coating',
    charging: '60W wired, PD3.0, 75% in 30 min; 25W wireless (Qi2.2); 4.5W reverse wireless',
    connectivity_other: 'Samsung DeX, Samsung Wireless DeX, Ultra Wideband (UWB)',
    storage_expansion: 'No',
    battery_type: 'Li-Ion 5000 mAh',
    reverse_charging: '4.5W reverse wireless',
    nfc: true,
    bands_5g:
      '1, 2, 3, 5, 7, 8, 12, 20, 25, 26, 28, 38, 40, 41, 66, 75, 77, 78 SA/NSA/Sub6 (International)',
    cellular_technology: 'GSM / CDMA / HSPA / EVDO / LTE / 5G',
  },
  'oppo:find-x9-pro': {
    screen_size_inch: 6.82,
    battery_mah: 6100,
    ram_gb: 16,
    chipset: 'MediaTek Dimensity 9500 (3 nm)',
    cpu: 'Octa-core (1x4.10 GHz Cortex-X930 + 3x3.50 GHz Cortex-X4 + 4x2.40 GHz Cortex-A725)',
    gpu: 'Immortalis-G935 MC12',
    os: 'Android 16, ColorOS 16',
    weight_g: 215,
    dimensions: '162.2 x 75.8 x 8.2 mm',
    resolution: '1264 x 2780 pixels (~450 ppi)',
    screen_type: 'LTPO AMOLED, 1B colors, 120Hz, Dolby Vision, HDR10+, 4500 nits (peak)',
    refresh_rate_hz: 120,
    rear_camera: '50 MP, f/1.6, 23mm (wide), Sony LYT-900, multi-directional PDAF, OIS',
    second_camera:
      '200 MP, f/2.6, 85mm (periscope telephoto), Hasselblad Portrait, OIS, 3.7x optical zoom',
    third_camera: '50 MP, f/2.0, 15mm, 120˚ (ultrawide), PDAF',
    front_camera: '32 MP, f/2.4, 21mm (wide), PDAF, 4K@60fps',
    charging_w: 100,
    has_5g: true,
    release_date: 'October 2025',
    ip_rating: 'IP68/IP69 dust/water resistant (high-pressure water jets; immersible up to 1.5m)',
  },
  'apple:ipad-pro-m5': {
    screen_size_inch: 11.1,
    battery_mah: 8300,
    ram_gb: 16,
    chipset: 'Apple M5 (3 nm TSMC N3P)',
    cpu: '10-core CPU (4 performance + 6 efficiency cores) + 16-core Neural Engine',
    gpu: 'Apple M5 10-core GPU with Hardware Ray Tracing',
    os: 'iPadOS 19',
    weight_g: 442,
    dimensions: '249.7 x 177.5 x 5.3 mm',
    resolution: '2420 x 1668 pixels (~264 ppi)',
    screen_type:
      'Ultra Retina XDR Tandem OLED, 120Hz ProMotion, HDR10, Dolby Vision, 1600 nits (peak)',
    refresh_rate_hz: 120,
    rear_camera: '12 MP, f/1.8, (wide), dual pixel PDAF + TOF 3D LiDAR scanner',
    front_camera: '12 MP, f/2.0, 122˚ (Landscape Center Stage Ultra-Wide) + Face ID',
    charging_w: 35,
    has_5g: null,
    release_date: 'October 2025',
    // No ip_rating: its entry stated body materials, not a rating (DOS/Rate#1790).
  },
  'xiaomi:pad-7-pro': {
    screen_size_inch: 11.2,
    battery_mah: 8850,
    ram_gb: 12,
    chipset: 'Qualcomm Snapdragon 8s Gen 3 (4 nm)',
    cpu: 'Octa-core (1x3.0 GHz Cortex-X4 + 4x2.8 GHz Cortex-A720 + 3x2.0 GHz Cortex-A520)',
    gpu: 'Adreno 735',
    os: 'Android 15, HyperOS 2',
    weight_g: 500,
    dimensions: '251.2 x 173.4 x 6.2 mm',
    resolution: '3200 x 2136 pixels, 3:2 ratio (~345 ppi)',
    screen_type: '3.2K IPS LCD, 68B colors, 144Hz, HDR10, Dolby Vision, 800 nits (peak)',
    refresh_rate_hz: 144,
    rear_camera: '50 MP, f/1.8, (wide), 1/2.76", PDAF, 4K@60fps',
    second_camera: '2 MP, f/2.4, (depth)',
    front_camera: '32 MP, f/2.2, 19mm (ultrawide FocusFrame)',
    charging_w: 67,
    has_5g: false,
    release_date: 'October 2024',
    // No ip_rating: its entry stated body materials, not a rating (DOS/Rate#1790).
  },
  'apple:macbook-air-m4': {
    screen_size_inch: 13.6,
    battery_mah: 5260,
    ram_gb: 16,
    chipset: 'Apple M4 (3 nm)',
    cpu: '10-core CPU (4 performance + 6 efficiency cores) + 16-core Neural Engine',
    gpu: 'Apple M4 10-core GPU with Hardware Ray Tracing',
    os: 'macOS Sequoia',
    weight_g: 1240,
    dimensions: '304.1 x 215.0 x 11.3 mm',
    resolution: '2560 x 1664 pixels (~224 ppi)',
    screen_type: 'Liquid Retina IPS, 500 nits, Wide color (P3), True Tone',
    refresh_rate_hz: 60,
    front_camera: '12MP Center Stage camera with Desk View (1080p HD)',
    charging_w: 70,
    has_5g: false,
    release_date: 'March 2025',
    // No ip_rating: its entry stated body materials, not a rating (DOS/Rate#1790).
    // Apple's Tech Specs (https://support.apple.com/en-us/122209) list a 3.5 mm headphone
    // jack (DOS/Rate#1754).
    headphone_jack_35mm: true,
  },
  'apple:macbook-pro-m4-pro': {
    screen_size_inch: 14.2,
    battery_mah: 7240,
    ram_gb: 24,
    chipset: 'Apple M4 Pro (3 nm)',
    cpu: '12-core CPU (8 performance + 4 efficiency cores) + 16-core Neural Engine',
    gpu: 'Apple M4 Pro 16-core GPU (273GB/s unified memory bandwidth)',
    os: 'macOS Sequoia',
    weight_g: 1600,
    dimensions: '312.6 x 221.2 x 15.5 mm',
    resolution: '3024 x 1964 pixels (~254 ppi)',
    screen_type:
      'Liquid Retina XDR mini-LED, 120Hz ProMotion, 1600 nits (HDR peak), 1000 nits (SDR outdoor)',
    refresh_rate_hz: 120,
    front_camera: '12MP Center Stage camera with Desk View (1080p HD)',
    charging_w: 96,
    has_5g: false,
    release_date: 'November 2024',
    // No ip_rating: its entry stated body materials, not a rating (DOS/Rate#1790).
    // Apple's Tech Specs (https://support.apple.com/en-us/121553) list a 3.5 mm headphone
    // jack (DOS/Rate#1754).
    headphone_jack_35mm: true,
  },
  // One storage (64GB), so a title without it keys like the `:64gb` seed (M0 inventory,
  // DOS/Rate#1148, #1152). Size-dependent specs are the 42mm's (`case_mm`).
  'apple:watch-series-10': {
    case_mm: 42,
    screen_size_inch: 1.77,
    battery_mah: 327,
    ram_gb: 2,
    chipset: 'Apple S10 SiP (64-bit dual-core processor)',
    cpu: 'Dual-core S10 with 4-core Neural Engine',
    gpu: 'Apple Watch integrated GPU',
    os: 'watchOS 11',
    weight_g: 30,
    dimensions: '42.0 x 36.0 x 9.7 mm',
    resolution: '374 x 446 pixels (~326 ppi)',
    screen_type: 'Wide-angle LTPO3 OLED Always-On Retina display, 1-60Hz, 2000 nits (peak)',
    refresh_rate_hz: 60,
    charging_w: 15,
    has_5g: false,
    release_date: 'September 2024',
    ip_rating: 'WR50 water resistant (50m) + IP6X dust resistant',
    only_storage_gb: 64,
  },
  // Size-dependent specs are the 46mm's (`case_mm`, DOS/Rate#1211).
  'apple:watch-series-11': {
    case_mm: 46,
    screen_size_inch: 1.96,
    battery_mah: 345,
    ram_gb: 2,
    chipset: 'Apple S11 SiP (64-bit dual-core + 4-core Neural Engine)',
    cpu: 'Dual-core S11 SiP + 2nd-gen Ultra Wideband (UWB) chip',
    gpu: 'Apple Watch GPU',
    os: 'watchOS 12',
    weight_g: 35.8,
    dimensions: '46 x 39 x 9.5 mm',
    resolution: '496 x 416 pixels (~326 ppi)',
    screen_type: 'Wide-angle LTPO3 OLED Always-On Retina, 2200 nits (peak)',
    refresh_rate_hz: 60,
    charging_w: 15,
    // The GPS + Cellular models support 5G (RedCap) and LTE: Apple's Tech Specs,
    // https://support.apple.com/en-us/125093 (DOS/Rate#1792). Like every registry entry, the
    // flag describes the model line (it has a 5G model), not a GPS-only listing.
    has_5g: true,
    release_date: 'September 2025',
    ip_rating: 'IP6X dust resistant + WR50 water resistant (50m swimproof)',
    only_storage_gb: 64,
  },
  'apple:watch-ultra-3': {
    screen_size_inch: 1.98,
    battery_mah: 580,
    ram_gb: 2,
    chipset: 'Apple S11 SiP + Satellite Emergency SOS & 5G RedCap Modem',
    cpu: 'Dual-core S11 SiP + 4-core Neural Engine + Precision Dual-Frequency GPS (L1 + L5)',
    gpu: 'Apple Watch GPU',
    os: 'watchOS 12',
    weight_g: 61.2,
    dimensions: '49 x 44 x 14.2 mm',
    resolution: '502 x 410 pixels (~338 ppi)',
    screen_type: 'LTPO3 OLED Always-On Retina, Flat Sapphire Crystal, 3200 nits (peak)',
    refresh_rate_hz: 60,
    charging_w: 18,
    has_5g: true,
    release_date: 'September 2025',
    // Without the body materials or ear tips its entry also stated (DOS/Rate#1790).
    ip_rating: 'IP6X + WR100 (100m water resistant, MIL-STD 810H)',
    only_storage_gb: 64,
  },
  'apple:airpods-pro-3': {
    battery_mah: 540,
    chipset: 'Apple H3 Headphone Chip + U2 Ultra Wideband (MagSafe Case)',
    cpu: 'Apple H3 Ultra-Low-Latency Audio DSP (96kHz/24-bit Lossless)',
    os: 'Apple AudioOS (Hearing Health & Live Translation AI)',
    weight_g: 50.2,
    dimensions: '45.2 x 60.6 x 21.7 mm (USB-C MagSafe Case)',
    charging_w: 5,
    has_5g: false,
    release_date: 'September 2025',
    ip_rating: 'IP54 dust, sweat, and water resistant (earbuds and MagSafe charging case)',
  },
  'sony:wf-1000xm6': {
    battery_mah: 550,
    chipset: 'Sony Integrated Processor V3 + QN3e HD Noise Cancelling Processor',
    cpu: 'Dual-Processor 24-bit Audio Signal Processing + DSEE Ultimate AI',
    os: 'Sony Sound Connect (LDAC 990kbps / 360 Reality Audio)',
    weight_g: 46.8,
    dimensions: '64.0 x 40.0 x 25.8 mm (Qi Wireless Case)',
    charging_w: 5,
    has_5g: false,
    release_date: 'June 2025',
    // Without the body materials or ear tips its entry also stated (DOS/Rate#1790).
    ip_rating: 'IPX4 splash and sweat resistant',
  },
};

/**
 * A maker's product code ("15IAH8", "14AHP9", "X1407AA-LY360W"): an alphanumeric run of
 * five characters or more with at least two digits and two letters. Model names ("X1",
 * "E14", "T14s") are shorter, and "2-in-1" is three runs.
 */
function isProductCodeToken(token: string): boolean {
  return token
    .split(/[^a-z0-9]+/i)
    .some(
      run =>
        run.length >= 5 &&
        (run.match(/\d/g)?.length ?? 0) >= 2 &&
        (run.match(/[a-z]/gi)?.length ?? 0) >= 2
    );
}

/**
 * A generic product noun that opens a title naming no model yet ("Máy Tăm Nước Không Dây
 * Philips HX3806", "Quạt Không Dây ..."), not a phone, tablet or watch line (DOS/Rate#3656).
 */
const GENERIC_PRODUCT_NOUN_RE =
  /^(?:m[aá]y|bộ|quạt|nồi|bếp|tủ|bình|lò|đèn|loa|robot|ấm|chảo|bơm|vòi|bàn|ghế)$/iu;
/** Words a title of that kind may spend on its name before its model code (DOS/Rate#3656). */
const GENERIC_PRODUCT_MODEL_CAP = 8;

// Screen sizes an Apple line is sold in. A bare number counts only on its own: not in a
// part code ("Z15S"), after "RAM" or an OS name ("macOS 14"), or before a storage, a
// RAM/ROM pair or a core count ("16GB", "16G", "16/512", "16-core", "16 nhân CPU").
// Titles carry single spaces, so each gap is one optional space (CodeQL
// js/polynomial-redos). A unit ends where a letter does, Vietnamese ones included: "13
// tặng" or "13 hãng" is a bare 13, not "13 t(b)" or "13 h"; "15 tháng" (warranty), "10%"
// or "15 gói" is no size (DOS/Rate#1291).
// A number right before "năm" is a duration or a shop's age ("13 năm", "Shop 13 năm",
// "iStore 13+ năm"), never a size (DOS/Rate#1410). The one exception is the release-year
// form, the size right after the line (up to three chip, storage, network or generation
// words between) and a four-digit year after "năm" that is no count ("2000 đơn"): "iPad
// Pro 11 năm 2022", "MacBook Air chip M2 13 năm sản xuất 2022", "iPad Pro M4 13 năm-2024"
// (DOS/Rate#1317). A shop-age word after the year ("13 năm 2024 uy tín") keeps it a
// shop's age.
// "16 RAM 512" is the RAM; "13 RAM 8GB" (a RAM size follows) is the screen's 13
// (DOS/Rate#1317).
const UNIT_END = String.raw`(?![\p{L}\p{M}\d])`;
const NAM_AFTER_SIZE = String.raw`\d{1,2}(?:[.,]\d)?(?: ?\+)? ?năm(?![\p{L}\d])`;
const LINE_BEFORE_SIZE = String.raw`(?:ipad (?:pro|air)|macbook (?:pro|air))(?: (?:\(?(?:chip )?m\d{1,2}(?: pro| max)?\)?|\d{2,4} ?(?:gb|tb)|wi-?fi|5g|4g|lte|cellular|gen ?\d{1,2}|\d{1,2})){0,3} `;
const YEAR_AFTER_NAM = String.raw` ?(?:(?:sx|sản xuất|ra mắt|phát hành) ?)?(?:[.:/–-] ?)?(?:19|20)\d\d(?:\/(?:19|20)\d\d)?(?![\p{L}\d%/])(?! (?:đơn|khách|người|lượt|máy|sản phẩm|đánh giá|review|kinh nghiệm|uy tín|hoạt động|thành lập|bán hàng|chuyên|kinh doanh|phát triển)(?![\p{L}\d]))`;
const SIZE_NOT_PRECEDED_BY = String.raw`(?<![\d.,a-z])(?<!\d ?\/ ?)(?<!(?:ram|os|sonoma|sequoia|ventura|monterey|tahoe) )(?!(?<!${LINE_BEFORE_SIZE})${NAM_AFTER_SIZE})(?!${NAM_AFTER_SIZE}(?!${YEAR_AFTER_NAM}))`;
const SIZE_NOT_FOLLOWED_BY = String.raw`(?![.,]?\d|[a-z]| ?(?:gb?${UNIT_END}|tb?${UNIT_END}|th${UNIT_END}|gen|mm|w${UNIT_END}|h${UNIT_END}|\/|-? ?(?:core|nhân|lõi)|cpu|gpu|tiếng|giờ|%|(?:tháng|ngày|tuần|phút|gói|kỳ|nghìn|ngàn|triệu|vnd|months?|years?|days?|weeks?|hours?)${UNIT_END}|ram${UNIT_END}(?! ?\d{1,2}(?!\d))))`;
const SIZE_MARKER = String.raw` ?(?:-? ?inch|in${UNIT_END}|"|''|”|″)`;
const IPAD_SIZE = String.raw`(11|12[.,]9|13)(?:[.,]0)?`;
const MACBOOK_AIR_SIZE = String.raw`(13|15)(?:[.,]\d)?`;
const MACBOOK_PRO_SIZE = String.raw`(1[3-6])(?:[.,]\d)?`;
const sizePatterns = (size: string): [RegExp, RegExp] => [
  new RegExp(String.raw`(?<![\d.,])` + size + SIZE_MARKER, 'iu'),
  new RegExp(SIZE_NOT_PRECEDED_BY + size + SIZE_NOT_FOLLOWED_BY, 'iu'),
];
const WATCH_BAND_WORD =
  /(?<!kh[\p{L}\p{M}]{1,3}ng )(?:d(?:\u00e2|a\u0302)y|band|strap|loop|bracelet)(?![\p{L}\d])/iu;
const WATCH_SIZE = /(?<!\d)(38|4[0-2]|4[4-6]) ?mm\b/i;
const LIST_WATCH_SIZE = /^ ?(?:38|4[0-2]|4[4-6]) ?mm\b/i;
const LONE_WATCH_SIZE = /^ ?(?:38|4[0-2]|4[4-6]) ?mm ?$/i;
const LAST_WATCH_SIZE = /(?<!\d)(?:38|4[0-2]|4[4-6]) ?mm ?$/i;
const WATCH_RANGE_SEP = /^(?: - |\u2013)$/;
const WATCH_CASE_WORD = /(?<![\p{L}\d])(?:case|mặt|vỏ)(?![\p{L}\d])/iu;
// A size naming the case: "46mm Titanium Case", "46mm Viền Titanium", "Case 42mm"
// (DOS/Rate#1223). At most two words between the size and a case word that follows it.
const NAMED_CASE_SIZE =
  /(?<!\d)(38|4[0-2]|4[4-6]) ?mm(?: [\p{L}\d-]+){0,2} (?:case|vỏ|viền)(?![\p{L}\d])|(?<![\p{L}\d])(?:case|vỏ|viền|mặt) (38|4[0-2]|4[4-6]) ?mm\b/iu;
// A part about a box, a cover, a gift or a fit names no case of the watch itself
// ("tặng Silicone Case 46mm", "ốp TPU 46mm", DOS/Rate#1263).
const CASE_ACCESSORY_WORD =
  /(?<![\p{L}\d])(?:fits?|hộp|ốp|kèm|tặng|quà|gift|silicone|silicon|tpu|bao da|compatible|tương thích|cho|for)(?![\p{L}\d])/iu;
// "tặng/kèm" and up to four words, then a watch or screen size, or a list of them
// ("tặng ốp 42mm / 46mm", "tặng ốp 11 inch, 13 inch", DOS/Rate#1291).
const GIFT_BARE_END = String.raw`(?= ?(?:$|[,|;)+/]|(?:tặng|kèm|quà)(?![\p{L}\d])))`;
const GIFT_SIZE = String.raw`(?:(?:38|4[0-2]|4[4-6]) ?mm\b|\d{1,2}(?:[.,]\d)? ?(?:inch\b|in\b|")|(?:38|4[0-2]|4[4-6]|1[0-6](?:[.,]\d)?)${GIFT_BARE_END})`;
const GIFTED_ACCESSORY_SIZE = new RegExp(
  String.raw`(?<![\p{L}\d])(quà tặng|tặng|kèm)((?: [\p{L}-]+){1,4}?) ?${GIFT_SIZE}(?: ?(?:\/|,|hoặc|or) ?${GIFT_SIZE})*`,
  'giu'
);
// The sizes a gift names: a watch case ("46mm") or a screen ("11", "12.9").
const GIFT_SIZE_VALUE = new RegExp(
  String.raw`(?<!\d)((?:38|4[0-2]|4[4-6]) ?mm|\d{1,2}(?:[.,]\d)?(?= ?(?:inch|in|"))|(?:38|4[0-2]|4[4-6]|1[0-6](?:[.,]\d)?)${GIFT_BARE_END})`,
  'giu'
);
// A size the product's part names in a form no size reading takes, so a gift's size must
// not stand in for it (DOS/Rate#1291): for a watch a bare case number or "size 46"
// ("Series 10 size 46 tặng ốp 42mm"); for an iPad or a MacBook a bare screen number or
// one with a decimal ("iPad Air 10.9 tặng ốp 11 inch"), with the guards of a bare size
// above (no storage, RAM, OS version, warranty or percentage).
const WATCH_BARE_SIZE = new RegExp(
  SIZE_NOT_PRECEDED_BY + String.raw`(?:38|4[0-2]|4[4-6])` + SIZE_NOT_FOLLOWED_BY,
  'iu'
);
const SCREEN_BARE_SIZE = new RegExp(
  SIZE_NOT_PRECEDED_BY + String.raw`1[0-6](?:[.,]\d)?` + SIZE_NOT_FOLLOWED_BY,
  'iu'
);
// A lone size listed right after a gift's ("kèm hộp 46mm | 42mm"): a list of sizes.
const LISTED_AFTER_GIFT = /^ ?[,|/] ?(?:38|4[0-2]|4[4-6]) ?mm ?(?:[),|;]|$)/i;
// "size 46" names the watch's case when nothing else does.
// "size 42/46" lists two sizes.
const WATCH_SIZE_WORD = /(?<![\p{L}\d])size ?(38|4[0-2]|4[4-6])(?![.,]?\d|\p{L}| ?[/,-] ?\d)/giu;
// An accessory sold by the size it fits: a case, cover, film or box.
const GIFT_ACCESSORY_NOUN =
  /(?<![\p{L}\d])(?:ốp|case|bao da|silicone|silicon|tpu|cường lực|kính|miếng dán|vỏ|hộp|túi)(?![\p{L}\d])/iu;
// For a watch, "vỏ" with a material ("kèm vỏ nhôm 46mm") is the watch's own case, and a
// box ("hộp") is sold by no case size (DOS/Rate#1277).
const WATCH_GIFT_ACCESSORY_NOUN =
  /(?<![\p{L}\d])(?:ốp|case|bao da|silicone|silicon|tpu|cường lực|kính|miếng dán|vỏ(?! (?:nhôm|titan|titanium|thép|nhựa|aluminum|aluminium|stainless|steel)(?![\p{L}\d]))|túi)(?![\p{L}\d])/iu;
// The product's own part ends where "cho/for" or "+" starts another product; "GPS +
// Cellular" is the watch and "13+ năm" a shop's age (DOS/Rate#1389).
// A promo tag in front of the title is no part of the model: "[Mã giảm 50K]",
// "(Hàng mới)", "【Hot】" or "{ Kích T10 }" (DOS/Rate#1421).
// Garmin's watch and bike lines: a bare number before one of them is a case size, not
// a GPS model number (DOS/Rate#1467).
const GARMIN_LINES =
  /^(?:Venu|Fenix|Fēnix|Forerunner|Vivoactive|Vivomove|Vivosmart|Instinct|Epix|Enduro|Approach|Lily|Edge|Descent|Quatix|Tactix|Marq|Bounce)\b/i;

// Colour words a shop glues to the RAM/ROM run ("Đen/256GB", "Xanh/8GB/128GB"): never
// the model's last word (DOS/Rate#1481). The first word of a two-word colour ("Titan
// Gray/", "Xanh Dương/", "Silver Shadow/") goes with it.
const GLUED_COLOURS =
  /^(?:Đen|Trắng|Xanh|Bạc|Vàng|Hồng|Tím|Đỏ|Xám|Ghi|Cam|Nâu|Kem|Black|White|Blue|Navy|Silver|Gold|Pink|Purple|Lavender|Violet|Red|Gray|Grey|Green|Yellow|Graphite|Midnight|Starlight|Mint|Cream|Onyx|Cobalt|Icy|Amber|Titanium)$/iu;
// "Titan" alone is a model word (MSI GT77 Titan), but starts a colour before one.
const GLUED_COLOUR_FIRST_WORDS = new RegExp(`${GLUED_COLOURS.source.slice(0, -2)}|Titan)$`, 'iu');
// Samsung's "Jade Green", "Gem Green" and "Sky Blue": these first words go with their own
// second word only, as "Galaxy Sky" and "Liquid Jade" are models too (DOS/Rate#1495).
const GLUED_COLOUR_PAIRS = /^(?:jade green|gem green|sky blue)$/i;
// Samsung's and Asus's "Phantom Black", "Phantom Silver", "Phantom Đen": a colour name
// there, while Tecno's Phantom is a line (DOS/Rate#1495).
const PHANTOM_COLOUR_BRANDS = new Set(['Samsung', 'Asus']);
const isPhantomColour = (first: string, second: string, brand: string): boolean =>
  PHANTOM_COLOUR_BRANDS.has(brand) && /^phantom$/i.test(first) && isGluedColour(second);
// In some laptop lines "Titan" and "Titanium" name the model, not its colour: "ThinkPad X1
// Titanium/16GB/512GB", "X1 Yoga Titanium Bạc/…", "MSI GT77 Titan Đen/…" (DOS/Rate#1495).
const LAPTOP_TITAN_WORD = /^titan(?:ium)?$/i;
// English colour words: after "Titan" or "Titanium" they make a colour name ("Titan Gray").
const ENGLISH_GLUED_COLOURS =
  /^(?:Black|White|Blue|Navy|Silver|Gold|Pink|Purple|Lavender|Violet|Red|Gray|Grey|Green|Yellow|Graphite|Midnight|Starlight|Mint|Cream|Onyx|Cobalt|Icy|Amber|Shadow)$/i;
const GLUED_COLOUR_SECOND_WORDS = /^(?:Dương|Lá|Ngọc|Đậm|Nhạt|Shadow)$/iu;
const EARBUD_COLOUR_STOP_RE = new RegExp(
  `${GLUED_COLOURS.source.slice(0, -2)}|Beige|Bronze|Copper|Charcoal|Den|Trang|Xam|Nau|Vang|Hong)$`,
  'iu'
);
const WATCH_STRAP_STOP_RE =
  /^(?:dây|strap|loop|bracelet|fluoro(?:elastomer)?|silicone?|milanese)[,;]?$/iu;
const WATCH_UNACCENTED_STRAP_NEXT_RE =
  /^(?:fluoro(?:elastomer)?|cao|da|v[aả]i|th[eé]p|silicone?|d[eđ]o|nylon|milanese|sport|kim|titan(?:ium)?|nh[uự]a|l[uướ]i)$/iu;
const WATCH_CONNECTIVITY_STOP_RE = /^(?:bluetooth|bt|wi-?fi|esim|nfc|cellular)[,;]?$/iu;
const SAMSUNG_EARBUD_SKU_RE = /^(?:sm-)?r\d{3}[a-z0-9]{0,10}$/i;
const isSamsungEarbudSkuToken = (
  token: string,
  categorySlug: CanonicalCategorySlug,
  brand: string
): boolean =>
  categorySlug === 'earbuds' && brand === 'Samsung' && SAMSUNG_EARBUD_SKU_RE.test(token);
const isSpacedStoragePair = (tok: string, nextTok: string | undefined): boolean =>
  /^\d+(?:[.,]\d+)?$/.test(tok) && /^(?:GB|TB)\b/i.test(nextTok ?? '');
const isSpacedCaseMmPair = (tok: string, nextTok: string | undefined): boolean =>
  /^\d{2}(?:[.,]\d{1,2})?$/.test(tok) && /^mm(?![\p{L}\d])/iu.test(nextTok ?? '');
/**
 * The storage a retailer product URL names in its last path segment: "...-12gb-512gb" (RAM then
 * ROM) or "...-256gb" (a lone size of 32GB or more; a lone smaller size is a RAM). Null when the
 * URL names none, so a title with no size and a URL with none stays unsized (DOS/Rate#3495).
 */
export function storageFromProductUrl(url: unknown): number | null {
  if (typeof url !== 'string' || url.length === 0 || url.length > 2048) return null;
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const segment = path.split('/').filter(Boolean).pop()?.toLowerCase() ?? '';
  const toGb = (n: string, unit: string): number => parseInt(n, 10) * (unit === 'tb' ? 1024 : 1);
  // More than two sizes in the segment is a list of options, not one product's size.
  const sizes = [...segment.matchAll(/(?:^|-)(\d{1,4})(gb|tb)(?=-|\.|$)/g)];
  if (sizes.length === 2) {
    const ram = toGb(sizes[0]![1]!, sizes[0]![2]!);
    const rom = toGb(sizes[1]![1]!, sizes[1]![2]!);
    return sizes[0]![2] === 'gb' &&
      ram <= 32 &&
      rom >= 32 &&
      rom <= MAX_VALID_STORAGE_GB &&
      rom > ram
      ? rom
      : null;
  }
  if (sizes.length === 1) {
    const size = toGb(sizes[0]![1]!, sizes[0]![2]!);
    return size >= 32 && size <= MAX_VALID_STORAGE_GB ? size : null;
  }
  return null;
}
const SINGLE_STORAGE_GB_BY_ITEM_KEY: Readonly<Record<string, number>> = {
  // Apple sells the Watch SE 3 in 64GB only (DOS/Rate#3495).
  'apple:watch-se-3': 64,
  'samsung:galaxy-watch8': 32,
  'samsung:galaxy-watch9': 32,
  'garmin:forerunner-165-music': 4,
  // Factory-SKU Windows laptops whose exact part code fixes the SSD capacity (DOS/Rate-Services#1772).
  'asus:vivobook-s14-s3407va-ly147w': 512,
  'asus:vivobook-15-x1504va-nj070w': 512,
  'asus:zenbook-14-ux3405ca-pz188ws': 1024,
  'asus:tuf-gaming-a15-fa507nur-lp101w': 512,
  'asus:tuf-gaming-f16-fx607vu-rl045w': 512,
  'acer:aspire-7-a715-59g-53rh': 512,
  'acer:aspire-lite-16-al16-51p-55n7': 512,
  'acer:nitro-v-15-anv15-51-76b9': 512,
  'lenovo:loq-15irh11e-83y9003vvn': 512,
  'lenovo:ideapad-slim-3-15iah8-83er000evn': 512,
  'lenovo:thinkbook-14-g6-irl-21kg00bqvn': 512,
  'lenovo:loq-15arp9-83jc007hvn': 512,
  'hp:omnibook-7-14-fr0033tu': 512,
  'hp:victus-15-fa2731tx': 512,
  'dell:inspiron-15-3530-n5i5407w1': 512,
  'msi:modern-15-b12mo-628vn': 512,
};
const isSharedAccessoryOrRetailStop = (
  bareNormTok: string,
  bareNextNormTok: string,
  normTok: string,
  nextNormTok: string,
  brand: string
): boolean =>
  /^(?:freeship|ip(?:x\d|\d{2}))[,;]?$/iu.test(normTok) ||
  EARBUD_COLOUR_STOP_RE.test(bareNormTok) ||
  GLUED_COLOUR_PAIRS.test(`${bareNormTok} ${bareNextNormTok}`) ||
  isPhantomColour(bareNormTok, bareNextNormTok, brand) ||
  (/^màu$/iu.test(bareNormTok) && EARBUD_COLOUR_STOP_RE.test(bareNextNormTok)) ||
  (/^bảo$/iu.test(bareNormTok) && /^hành$/iu.test(bareNextNormTok)) ||
  (/^hàng$/iu.test(bareNormTok) &&
    /^(?:chính|nhập|công|xách|mới|trưng)$/iu.test(bareNextNormTok)) ||
  (/^chống$/iu.test(normTok) && /^(?:ồn|on|nước|nuoc|bụi|bui)[,;]?$/iu.test(nextNormTok)) ||
  (/^kháng$/iu.test(normTok) && /^(?:nước|nuoc|bụi|bui)[,;]?$/iu.test(nextNormTok)) ||
  (/^pin$/iu.test(normTok) && /^(?:\d|trâu|khủng)/iu.test(nextNormTok)) ||
  (/^sạc$/iu.test(normTok) && /^(?:nhanh|không|usb|type)/iu.test(nextNormTok));
const isGluedColour = (word: string | undefined): boolean =>
  word !== undefined && (GLUED_COLOURS.test(word) || GLUED_COLOUR_SECOND_WORDS.test(word));
// A word glued to a RAM/ROM run, a storage alone or a shop word: "Pro/12GB/512GB",
// "Plus/256GB", "Plus/Mới" (DOS/Rate#1457, #1467). Matched on NFC text.
const GLUED_HEAD =
  /^(\p{L}[\p{L}\d]*\+?)\/(?:(?:\d{1,2}(?:GB)?\/)?\d+(?:[.,]\d+)?(?:GB|TB)(?![a-z\d])|(?:Mới|Chính|Hàng|Fullbox|Likenew|Like|Cũ|New)(?![\p{L}\d]))/iu;

const LEADING_PROMO_GROUPS = /^(?:\s*(?:\[[^\]]*\]|\([^)]*\)|【[^】]*】|\{[^}]*\}))+\s*/;
// So is a promo word right before the brand or its line: "Live Samsung Galaxy S26
// Ultra", "Hot Sale Samsung …", "Flash Sale Điện thoại Samsung …", "Sale Galaxy S26
// Ultra" (DOS/Rate#1421). Only then: "JBL Live Pro 2" or "Live Beam 3 - JBL" keep
// their "Live", and "Hotwav" is no "Hot". One promo word is matched at a time, so a
// long run of them costs linear time (CodeQL js/polynomial-redos).
const LEADING_PROMO_WORD =
  /^(?:live(?:stream)?|(?:hot|flash|big|siêu|mega) sale|sale(?: (?:off|sốc|sock))?|hot|deal(?: hot)?|giảm giá|xả kho)(?![\p{L}\d])(?: ?\d{1,2} ?%)?[\s:!|-]*/iu;
const MAX_LEADING_PROMO_WORDS = 4;
// Nothing and its CMF line, named before one of their product lines (DOS/Rate#1446).
const NOTHING_BRAND =
  /(?<![\p{L}\d])(?:nothing ?(?:- ?)?(?:phone|ear|headphone|cmf)|cmf (?:by nothing|phone|watch|buds))(?![\p{L}\d-])/iu;
// A line name that stands for the brand at the start of a title.
const BRAND_LINES: Readonly<Record<string, readonly string[]>> = {
  Samsung: ['galaxy'],
  Xiaomi: ['redmi', 'poco'],
  Nothing: ['cmf'],
  Anker: ['soundcore'],
};
// Bounded one-token-at-a-time earbud category/descriptor prefixes stripped before brand
// detection and model cleanup so "Tai nghe Bluetooth True Wireless JBL Live Beam 4" keys
// identically to "JBL Live Beam 4" (DOS/Rate#2030).
const EARBUD_PREFIX_TOKEN_RE =
  /^(?:(?:hàng|hang)\s+chính\s+hãng|chính\s+hãng|chinh\s+hang|tai\s+nghe|earbuds?|headphones?|bluetooth|true\s+wireless|tws|không\s+dây|khong\s+day|chống\s+ồn(?:\s+chủ\s+động)?|chong\s+on(?:\s+chu\s+dong)?|anc|nhét\s+tai|nhet\s+tai|chụp\s+tai|chup\s+tai|in-?ear|over-?ear|on-?ear|open-?ear|gaming|thể\s+thao|the\s+thao)(?![\p{L}\d])(?:[\s:!|-]{1,4}|$)/iu;
const LEADING_WIRELESS_TECH_PREFIX_RE =
  /^(?:true\s+wireless|tws|bluetooth)(?![\p{L}\d])(?:[\s:!|-]{1,4}|$)/iu;
const MAX_EARBUD_PREFIX_TOKENS = 8;
const stripLeadingEarbudPrefixes = (text: string, includeCategoryWords: boolean): string => {
  let rest = text.normalize('NFC').trimStart();
  const pattern = includeCategoryWords ? EARBUD_PREFIX_TOKEN_RE : LEADING_WIRELESS_TECH_PREFIX_RE;
  for (let i = 0; i < MAX_EARBUD_PREFIX_TOKENS; i++) {
    const match = rest.match(pattern);
    if (!match) break;
    rest = rest.slice(match[0].length).trimStart();
  }
  return rest;
};
/** Audio and headset brands seen on Vietnam marketplaces (DOS/Rate#2030). */
const AUDIO_BRAND_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\banker\b|\bsoundcore\b/i, 'Anker'],
  [/\bsound\s{0,2}peats\b/i, 'Soundpeats'],
  [/\bbaseus\b/i, 'Baseus'],
  [/\bmarshall\b/i, 'Marshall'],
  [/\bedifier\b/i, 'Edifier'],
  [/\bshokz\b/i, 'Shokz'],
  [
    /\bbeats\s{0,2}(?:by\s{1,2}dr\.?\s{0,2}dre|fit|studio|solo|flex|buds)\b|\bpowerbeats\b/i,
    'Beats',
  ],
  [/\bjabra\b/i, 'Jabra'],
  [/\bqcy\b/i, 'QCY'],
  [/\bhavit\b/i, 'Havit'],
  [/\bugreen\b/i, 'Ugreen'],
  [/\bskullcandy\b/i, 'Skullcandy'],
  [/\baudio[-\s]{0,2}technica\b/i, 'Audio-Technica'],
  [/\bharman[\s/-]{0,2}kardon\b/i, 'Harman Kardon'],
  [
    /\bbang\s{0,2}(?:&|and)\s{0,2}olufsen\b|(?<![\p{L}\d])b\s{0,2}&\s{0,2}o(?![\p{L}\d])|\bbeoplay\b/iu,
    'Bang & Olufsen',
  ],
  [/\btechnics\b/i, 'Technics'],
  [/\bearfun\b/i, 'EarFun'],
  [/\b1more\b/i, '1MORE'],
  [/\bhaylou\b/i, 'Haylou'],
  [/\bbelkin\b/i, 'Belkin'],
  [/\bdevialet\b/i, 'Devialet'],
  [/\bbowers\s{0,2}(?:&|and)\s{0,2}wilkins\b/i, 'Bowers & Wilkins'],
  [/\blogitech\b/i, 'Logitech'],
  [/\brazer\b/i, 'Razer'],
  [/\bhyperx\b/i, 'HyperX'],
  [/\bsteelseries\b/i, 'SteelSeries'],
  [/\bcorsair\b/i, 'Corsair'],
];
const BRAND_STRIP_ALIASES: Readonly<Record<string, string>> = {
  Soundpeats: 'sound\\s{0,2}peats',
  'Audio-Technica': 'audio[-\\s]{0,2}technica',
  'Harman Kardon': 'harman[\\s/-]{0,2}kardon',
  'Bang & Olufsen':
    '(?:bang\\s{0,2}(?:&|and)\\s{0,2}olufsen|(?<![\\p{L}\\d])b\\s{0,2}&\\s{0,2}o(?![\\p{L}\\d]))',
  'Bowers & Wilkins': 'bowers\\s{0,2}(?:&|and)\\s{0,2}wilkins',
  Beats: 'beats(?:\\s{1,2}by\\s{1,2}dr\\.?\\s{0,2}dre)?',
};
const BRAND_HEAD_PREFIX_RE =
  /^(?:(?:điện thoại(?: thông minh| di động)?|smartphone|máy tính bảng|tablet|laptop|đồng hồ(?: thông minh)?|tai nghe) )?(?:(?:hàng )?chính hãng )?/iu;
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const brandStripPattern = (brand: string): string =>
  Object.hasOwn(BRAND_STRIP_ALIASES, brand) ? BRAND_STRIP_ALIASES[brand]! : escapeRegExp(brand);
const foldAccentsPreservingCase = (text: string): string =>
  String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[\u2018\u2019]/g, "'");
const foldAccentsLower = (text: string): string =>
  foldAccentsPreservingCase(text).toLowerCase().replace(/\s+/g, ' ').trim();
const isWordBoundaryChar = (ch: string | undefined): boolean =>
  ch !== undefined && /[\p{L}\d]/u.test(ch);
const startsWithWordBoundedAlias = (text: string, aliases: readonly string[]): boolean => {
  const foldedText = foldAccentsLower(text);
  for (const alias of aliases) {
    const foldedAlias = foldAccentsLower(alias);
    if (!foldedAlias) continue;
    if (foldedText.startsWith(foldedAlias) && !isWordBoundaryChar(foldedText[foldedAlias.length])) {
      return true;
    }
  }
  return false;
};
const brandHeadMatches = (rest: string, brand: string): boolean => {
  const nfcRest = rest.normalize('NFC');
  const prefixMatch = nfcRest.match(BRAND_HEAD_PREFIX_RE);
  const afterPrefix = stripLeadingEarbudPrefixes(
    prefixMatch ? nfcRest.slice(prefixMatch[0].length) : nfcRest,
    true
  );
  return startsWithWordBoundedAlias(afterPrefix, [brand, ...(BRAND_LINES[brand] ?? [])]);
};
const withoutLeadingPromoWords = (title: string, brand: string): string => {
  let rest = stripLeadingPromoSimPrefix(title);
  for (let i = 0; i < MAX_LEADING_PROMO_WORDS; i++) {
    const promo = rest.match(LEADING_PROMO_WORD);
    if (!promo) break;
    rest = stripLeadingPromoSimPrefix(rest.slice(promo[0].length));
  }
  return rest !== title && brandHeadMatches(rest, brand) ? rest : title;
};

const HOA_PHAT_BRAND_RE =
  /(?<![\p{L}\d])(?<!điều\s)(?<!dieu\s)h(?:òa|oà|oa)\s*ph[aá]t(?![\p{L}\d])/iu;
const BLUESTONE_BRAND_RE = /\bblue\s*stone\b/i;

const APPLIANCE_BRAND_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\blg\b/i, 'LG'],
  [/daikin/i, 'Daikin'],
  [/panasonic/i, 'Panasonic'],
  [/electrolux/i, 'Electrolux'],
  [/toshiba/i, 'Toshiba'],
  [/\bsharp\b/i, 'Sharp'],
  [/mitsubishi/i, 'Mitsubishi'],
  [/\btcl\b/i, 'TCL'],
  [/hisense/i, 'Hisense'],
  [/\bcasper\b/i, 'Casper'],
  [/\baqua\b/i, 'Aqua'],
  [/philips/i, 'Philips'],
  [/dyson/i, 'Dyson'],
  [/coway/i, 'Coway'],
  [/kangaroo/i, 'Kangaroo'],
  [/sunhouse/i, 'Sunhouse'],
  [/karofi/i, 'Karofi'],
  [/midea/i, 'Midea'],
  [/\bgree\b/i, 'Gree'],
  [/hitachi/i, 'Hitachi'],
  [/\bbosch\b/i, 'Bosch'],
  [/\bbeko\b/i, 'Beko'],
  [/coocaa/i, 'Coocaa'],
  [/\bfuniki\b/i, 'Funiki'],
  [/\bnagakawa\b/i, 'Nagakawa'],
  [/\bcoex\b/i, 'Coex'],
  [/\blivotec\b/i, 'Livotec'],
  [/\blenson\b/i, 'Lenson'],
  [/\bcomfee\b/i, 'Comfee'],
  [/\breetech\b/i, 'Reetech'],
  [/\bsumikura\b/i, 'Sumikura'],
  [/\bsanaky\b/i, 'Sanaky'],
  [/\balaska\b/i, 'Alaska'],
  [HOA_PHAT_BRAND_RE, 'Hoa Phat'],
  [/\blevoit\b/i, 'Levoit'],
  [/\bwinix\b/i, 'Winix'],
  [/\bcuckoo\b/i, 'Cuckoo'],
  [BLUESTONE_BRAND_RE, 'Bluestone'],
  [/\belmich\b/i, 'Elmich'],
  // Expanded Vietnam Wave E1 appliance allowlist (DOS/Rate#1953).
  [/\bwhirlpool\b/i, 'Whirlpool'],
  [/\becovacs\b/i, 'Ecovacs'],
  [/\broborock\b/i, 'Roborock'],
  [/\bkorihome\b/i, 'Korihome'],
  [/\btefal\b/i, 'Tefal'],
  [/\bhaier\b/i, 'Haier'],
  [/(?<![\p{L}\d])h[aä]fele(?![\p{L}\d])/iu, 'Hafele'],
  [/(?<![\p{L}\d])kool\s?man(?![\p{L}\d])/iu, 'KoolMan'],
  [/\bdreame\b/i, 'Dreame'],
  [/\btineco\b/i, 'Tineco'],
  [/(?<![\p{L}\d])k[aä]rcher(?![\p{L}\d])/iu, 'Karcher'],
  [/\bdeerma\b/i, 'Deerma'],
  [/\bsanyo\b/i, 'Sanyo'],
  [/\bsanden\b/i, 'Sanden'],
  [/\bariston\b/i, 'Ariston'],
  [/\bferroli\b/i, 'Ferroli'],
  [/\bhoneywell\b/i, 'Honeywell'],
  [/\bboneco\b/i, 'Boneco'],
  [/(?<![\p{L}\d])stadler\s?form(?![\p{L}\d])/iu, 'Stadler Form'],
  [/\bbeurer\b/i, 'Beurer'],
  [/(?<![\p{L}\d])lock[\s-]?(?:&|and|n|['’]n['’])[\s-]?lock(?![\p{L}\d])/iu, 'LocknLock'],
  [/\bmutosi\b/i, 'Mutosi'],
  [/\bskyworth\b/i, 'Skyworth'],
  [/\bi?ffalcon\b/i, 'FFalcon'],
  [/\basanzo\b/i, 'Asanzo'],
  [/\bnanoco\b/i, 'Nanoco'],
  [/\bblueair\b/i, 'Blueair'],
  [/(?<![\p{L}\d])a\.?\s?o\.?\s?smith(?![\p{L}\d])/iu, 'A.O. Smith'],
  [/\bfujie\b/i, 'FujiE'],
  [/\bfujihome\b/i, 'Fujihome'],
  [/\blumias\b/i, 'Lumias'],
  [/\bgalanz\b/i, 'Galanz'],
  [/\bteka\b/i, 'Teka'],
  [/\bmalloca\b/i, 'Malloca'],
  [/\bsmeg\b/i, 'Smeg'],
  [/\bsiemens\b/i, 'Siemens'],
  [/\bmiele\b/i, 'Miele'],
  [/\bdairry\b/i, 'Dairry'],
  // DOS/Rate#3493: Roler air purifiers (Mediamart) fell through to the 'Khác' fallback.
  [/\broler\b/i, 'Roler'],
];

/**
 * Wave E1 appliance brands whose tokens collide with common non-appliance words
 * (e.g. "Carrier Unlocked" phones, "Bear" earbud themes, "Darling Pink" colors,
 * or unaccented "dung chung ho gia dinh"). Never applied in the core-tech fallback
 * (DOS/Rate#1953).
 */
const WAVE_E1_ONLY_APPLIANCE_BRAND_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])doux(?![\p{L}\d])/iu, 'DOUX'],
  [/(?<![\p{L}\d])bear(?![\p{L}\d])/iu, 'Bear'],
  [/(?<![\p{L}\d])carrier(?![\p{L}\d])/iu, 'Carrier'],
  [/(?<![\p{L}\d])darling(?![\p{L}\d])/iu, 'Darling'],
  [/(?<![\p{L}\d])(?<!d[uùụ]ng\s)chung\s?ho(?!\s+gia\s+[dđ][iì]nh)(?![\p{L}\d])/iu, 'Chungho'],
];

const ALL_APPLIANCE_BRAND_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  ...APPLIANCE_BRAND_PATTERNS,
  ...WAVE_E1_ONLY_APPLIANCE_BRAND_PATTERNS,
];

/**
 * Global strip patterns keyed by canonical appliance brand name, derived directly from the
 * detection patterns so every spelling variant accepted by detection strips identically
 * during Wave E1 model cleanup (DOS/Rate#1953).
 */
const APPLIANCE_BRAND_STRIP_PATTERNS: ReadonlyMap<string, RegExp> = new Map(
  ALL_APPLIANCE_BRAND_PATTERNS.map(([pattern, name]) => [
    name,
    new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`),
  ])
);

export interface DetectApplianceBrandOptions {
  /**
   * Include Wave E1-only brands that can collide with non-appliance titles
   * (`DOUX`, `Bear`, `Carrier`, `Darling`, `Chungho`). Defaults to true.
   */
  readonly includeAmbiguousWaveE1Brands?: boolean;
}

/**
 * Shared appliance brand detector used for Wave E1 categories and as the appliance fallback
 * after tech/phone/laptop brands (DOS/Rate#1911, DOS/Rate#1953).
 */
export function detectApplianceBrand(
  identityTitle: string,
  options: DetectApplianceBrandOptions = {}
): string | null {
  if (typeof identityTitle !== 'string') return null;
  const normalized = stripControlChars(identityTitle).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  for (const [pattern, name] of APPLIANCE_BRAND_PATTERNS) {
    if (pattern.test(normalized)) return name;
  }
  if (options.includeAmbiguousWaveE1Brands !== false) {
    for (const [pattern, name] of WAVE_E1_ONLY_APPLIANCE_BRAND_PATTERNS) {
      if (pattern.test(normalized)) return name;
    }
  }
  return null;
}

/**
 * Canonical Wave E1 brand detector (Samsung/Sony/Xiaomi plus the full appliance allowlist)
 * used on Wave E1 titles so spelling and casing variants map deterministically.
 */
function detectWaveE1AllowlistBrand(text: string): string | null {
  if (typeof text !== 'string') return null;
  const normalized = stripControlChars(text).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (/\bsamsung\b/i.test(normalized)) return 'Samsung';
  if (/\bsony\b/i.test(normalized)) return 'Sony';
  // Mijia is Xiaomi's home-appliance line; retailers often drop the Xiaomi word (DOS/Rate#3493).
  if (/\bxiaomi\b|\bredmi\b|\bmijia\b/i.test(normalized)) return 'Xiaomi';
  return detectApplianceBrand(normalized, { includeAmbiguousWaveE1Brands: true });
}

const WAVE_E3_BRAND_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bla\s*roche[-\s]*posay\b/i, 'La Roche-Posay'],
  [/(?<![\p{L}\d])paula['’]?s\s*choice(?![\p{L}\d])/iu, "Paula's Choice"],
  [/\bbeauty\s*of\s*joseon\b/i, 'Beauty of Joseon'],
  [/(?<![\p{L}\d])l['’]?or[eé]al(?![\p{L}\d])/iu, "L'Oréal"],
  [/\bphilips\s*avent\b|\bavent\b/i, 'Philips Avent'],
  [/\brascal\s*(?:(?:\+|and)\s*)?friends\b/i, 'Rascal + Friends'],
  [/(?<![\p{L}\d])moaz\s*b[eé]b[eé](?![\p{L}\d])/iu, 'Moaz BéBé'],
  [/\boptimum\s*nutrition\b/i, 'Optimum Nutrition'],
  [/\bkirkland(?:\s*signature)?\b/i, 'Kirkland Signature'],
  [/(?<![\p{L}\d])nature['’]?s\s*way(?![\p{L}\d])/iu, "Nature's Way"],
  [/\bnature\s*made\b/i, 'Nature Made'],
  [/\bhealthy\s*care\b/i, 'Healthy Care'],
  [/\bbio\s*island\b/i, 'Bio Island'],
  [/(?<![\p{L}\d])puritan['’]?s\s*pride(?![\p{L}\d])/iu, "Puritan's Pride"],
  [/\bhada\s*labo\b/i, 'Hada Labo'],
  [/\bround\s*lab\b/i, 'Round Lab'],
  [/\bblack\s*rouge\b/i, 'Black Rouge'],
  [/\bshu\s*uemura\b/i, 'Shu Uemura'],
  [/(?<![\p{L}\d])est[eé]e\s*lauder(?![\p{L}\d])/iu, 'Estée Lauder'],
  [/\bthe\s*ordinary\b|\bordinary\b/i, 'The Ordinary'],
  [/(?<![\p{L}\d])kiehl['’]?s(?![\p{L}\d])/iu, "Kiehl's"],
  [/\bskin\s*aqua\b/i, 'Skin Aqua'],
  [/\bblackmores\b/i, 'Blackmores'],
  [/\bdhc\b/i, 'DHC'],
  [/\bswisse\b/i, 'Swisse'],
  [/\bsolgar\b/i, 'Solgar'],
  [/\bostelin\b/i, 'Ostelin'],
  [/\belevit\b/i, 'Elevit'],
  [/\bpregnacare\b/i, 'Pregnacare'],
  [/\bbiogaia\b/i, 'BioGaia'],
  [/\blineabon\b/i, 'LineaBon'],
  [/\bensure\b/i, 'Ensure'],
  [/\banlene\b/i, 'Anlene'],
  [/\bpediasure\b/i, 'PediaSure'],
  [/\bglucerna\b/i, 'Glucerna'],
  [/\bcentrum\b/i, 'Centrum'],
  [/\borihiro\b/i, 'Orihiro'],
  [/\bshiseido\b/i, 'Shiseido'],
  [/\bcerave\b/i, 'CeraVe'],
  [/\bbioderma\b/i, 'Bioderma'],
  [/\bcetaphil\b/i, 'Cetaphil'],
  [/\bsimple\b/i, 'Simple'],
  [/\bgarnier\b/i, 'Garnier'],
  [/\bnivea\b/i, 'Nivea'],
  [/\beucerin\b/i, 'Eucerin'],
  [/\bvichy\b/i, 'Vichy'],
  [/(?<![\p{L}\d])av[eè]ne(?![\p{L}\d])/iu, 'Avène'],
  [/\bsvr\b/i, 'SVR'],
  [/\bcocoon\b/i, 'Cocoon'],
  [/\binnisfree\b/i, 'Innisfree'],
  [/\blaneige\b/i, 'Laneige'],
  [/\bskin1004\b/i, 'Skin1004'],
  [/\btorriden\b/i, 'Torriden'],
  [/\bklairs\b/i, 'Klairs'],
  [/\bcosrx\b/i, 'COSRX'],
  [/\banua\b/i, 'Anua'],
  [/\bclinique\b/i, 'Clinique'],
  [/\bmaybelline\b/i, 'Maybelline'],
  [/\brom(?:&|and)?nd\b/i, 'Romand'],
  [/\b3ce\b/i, '3CE'],
  [/\bsenka\b/i, 'Senka'],
  [/\banessa\b/i, 'Anessa'],
  [/(?<![\p{L}\d])bior[eé](?![\p{L}\d])/iu, 'Bioré'],
  [/\bvaseline\b/i, 'Vaseline'],
  [/\bobagi\b/i, 'Obagi'],
  [/\bmartiderm\b/i, 'MartiDerm'],
  [/\bhuggies\b/i, 'Huggies'],
  [/\bpampers\b/i, 'Pampers'],
  [/\bmerries\b/i, 'Merries'],
  [/\bmoony\b/i, 'Moony'],
  [/\bbobby\b/i, 'Bobby'],
  [/\bgoo\.?n\b/i, 'Goo.N'],
  [/\bjoie\b/i, 'Joie'],
  [/\bchicco\b/i, 'Chicco'],
  [/\bcombi\b/i, 'Combi'],
  [/\baprica\b/i, 'Aprica'],
  [/\bpigeon\b/i, 'Pigeon'],
  [/\bmoyuum\b/i, 'Moyuum'],
  [/\bhegen\b/i, 'Hegen'],
  [/\bmedela\b/i, 'Medela'],
  [/\bfatzbaby\b/i, 'Fatzbaby'],
  [/\benfa(?:mil|grow)?\b/i, 'Enfamil'],
  [/\baptamil\b/i, 'Aptamil'],
  [/\bsimilac\b/i, 'Similac'],
  [/\bfriso\b/i, 'Friso'],
  [/\bmeiji\b/i, 'Meiji'],
  [/\bmorinaga\b/i, 'Morinaga'],
  [/\bnan\b/i, 'Nestlé NAN'],
  [/\bhikid\b/i, 'Hikid'],
  [/\bcolosbaby\b/i, 'ColosBaby'],
  [/\bvinamilk\b/i, 'Vinamilk'],
  [/\bmustela\b/i, 'Mustela'],
  [/\bbepanthen\b/i, 'Bepanthen'],
  [/\bsudocrem\b/i, 'Sudocrem'],
  [/(?<![\p{L}\d])dr\.?\s*brown['’]?s(?![\p{L}\d])/iu, "Dr. Brown's"],
  [/\bdoppelherz\b/i, 'Doppelherz'],
  [/\bpharmaton\b/i, 'Pharmaton'],
  [/\btraphaco\b/i, 'Traphaco'],
  [/\bsanofi\b/i, 'Sanofi'],
  // DOS/Rate#3493: Naruko skincare (Tiki) fell through to the 'Khác' fallback (Sakura: see
  // WAVE_E3_SAKURA_FALLBACK_RE).
  [/\bnaruko\b/i, 'Naruko'],
  // DOS/Rate#3607: brands that sit mid-title ("Viên uống Costar Omega 3") fell to 'Khác', so the
  // rekey audit proposed `khac:` for their masters. Acnes and Rejoice are common words in other
  // brands' titles ("giảm acnes"), so they stay out of this title-first list, like Sakura.
  [/\bfitobimbi\b/i, 'Fitobimbi'],
  [/\bostro\s*vit\b/i, 'OstroVit'],
  [/\bcostar\b/i, 'Costar'],
  [/\bgo\s*healthy\b/i, 'GO Healthy'],
  // "NOW" alone is an English word: only the supplements line "NOW Foods".
  [/\bnow\s*foods\b/i, 'NOW Foods'],
];

/**
 * Shared Wave E3 allowlist brand detector used on both titles and structured brand hints
 * so spelling and casing variants map to the canonical Wave E3 brand name.
 */
export function detectWaveE3AllowlistBrand(text: string): string | null {
  if (typeof text !== 'string') return null;
  const normalized = stripControlChars(text).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  for (const [pattern, canonical] of WAVE_E3_BRAND_PATTERNS) {
    if (pattern.test(normalized)) return canonical;
  }
  return null;
}

/**
 * Sakura skincare (DOS/Rate#3493). Sakura is also a scent/edition word ("hương Sakura", "Jeju
 * Sakura", "Lifebuoy Sakura 500ml"), so it is NOT in the title allowlist: a title match would
 * beat the structured brand hint and relabel another brand's product. It is only a last
 * resort after the structured hints found nothing, and never next to a scent or edition word.
 */
const WAVE_E3_SAKURA_FALLBACK_RE =
  /(?<![\p{L}\d])(?<!h[uư][oơ]ng\s)(?<!m[uùủ]i\s)(?<!scent\s)(?<!jeju\s)(?<!vị\s)(?<!hoa\s)(?<!blossom\s)(?<!cherry\s)sakura(?![\p{L}\d])(?!\s*(?:scent|fragrance|blossom|edition|flower|extract|h[uư][oơ]ng|m[uùủ]i|v[ịi]))/iu;

function detectWaveE3SakuraFallbackBrand(identityTitle: string): string | null {
  return WAVE_E3_SAKURA_FALLBACK_RE.test(identityTitle) ? 'Sakura' : null;
}

const WAVE_E3_BRAND_ATTR_NAME_RE =
  /^(?:thương\s*hiệu|nhãn\s*hiệu|brand|hãng(?:\s*sản\s*xuất)?):?$/iu;
const WAVE_E3_BRAND_URL_OR_DOMAIN_RE =
  /(?:https?:\/\/|www\.|\.(?:com|vn|net|org|co)(?![\p{L}\d]))/iu;
const WAVE_E3_BRAND_JUNK_CHARS_RE = /[%!₫[\]|/\\*=@#]/;
const WAVE_E3_SINGLE_TRAILING_SUFFIXES = new Set([
  'official',
  'store',
  'shop',
  'mall',
  'vietnam',
  'vn',
]);
const STRUCTURED_BRAND_DISALLOWED_SLUGS = new Set([
  // Generic placeholders and origin words
  'khac',
  'other',
  'others',
  'oem',
  'odm',
  'no-brand',
  'nobrand',
  'non-brand',
  'nonbrand',
  'generic',
  'unbranded',
  'khong-co',
  'khong-ro',
  'khong-thuong-hieu',
  'khong-nhan-hieu',
  'khong-co-thuong-hieu',
  'khong-ro-thuong-hieu',
  'thuong-hieu-khac',
  'hang-khac',
  'khong-xac-dinh',
  'dang-cap-nhat',
  'chua-cap-nhat',
  'chinh-hang',
  'hang-chinh-hang',
  'hang-nhap-khau',
  'hang-noi-dia',
  'hang-noi-dia-trung',
  'hang-noi-dia-trung-quoc',
  'hang-noi-dia-nhat',
  'hang-xach-tay',
  'xach-tay',
  'viet-nam',
  'vietnam',
  'noi-dia',
  'noi-dia-trung',
  'noi-dia-trung-quoc',
  'noi-dia-nhat',
  'han-quoc',
  'nhat-ban',
  'trung-quoc',
  'uc',
  'my',
  'phap',
  'duc',
  'combo',
  'gia-si',
  'null',
  'undefined',
  'n-a',
  'na',
  'none',
  'unknown',
  // Marketplaces and retail store/chain names (DOS/Rate#1921, DOS/Rate#1953)
  'tiki',
  'tiki-trading',
  'tikitrading',
  'shopee',
  'lazada',
  'tiktok',
  'tiktok-shop',
  'sendo',
  'dien-may-xanh',
  'dienmayxanh',
  'dmx',
  'dien-may-cho-lon',
  'dien-may-hc',
  'nguyen-kim',
  'nguyenkim',
  'pico',
  'mediamart',
  'media-mart',
  'fpt-shop',
  'fptshop',
  'f-studio',
  'fstudio',
  'the-gioi-di-dong',
  'thegioididong',
  'tgdd',
  'cellphones',
  'cellphone-s',
  'hoang-ha',
  'hoangha',
  'hoang-ha-mobile',
  'hoanghamobile',
  'di-dong-viet',
  'didongviet',
  'phong-vu',
  'phongvu',
  'an-phat',
  'anphat',
  'an-phat-pc',
  'anphatpc',
  'an-phat-computer',
  'hacom',
  'ha-noi-computer',
  'hanoi-computer',
  'gearvn',
  'gear-vn',
  'topzone',
  'top-zone',
  'shopdunk',
  'shop-dunk',
  'clickbuy',
  'click-buy',
  'viettel-store',
  'viettelstore',
  'memoryzone',
  'memory-zone',
  'avakids',
  'ava-kids',
  'pharmacity',
  'kidsplaza',
  'kids-plaza',
  'concung',
  'con-cung',
  'hasaki',
  'watsons',
  'guardian',
]);
/**
 * First-party retail chain catalogs (DOS/Rate#1923) and the category a listing falls back
 * to when its title names none: a chain that sells baby goods or supplements never lists
 * a phone without saying so, so the phone default would misfile it. These catalogs are
 * curated, so a structured brand hint is trusted even when the title omits it.
 */
const RETAIL_INGESTION_DEFAULT_CATEGORY: Readonly<Record<string, CanonicalCategorySlug>> = {
  avakids: 'mother-baby',
  kidsplaza: 'mother-baby',
  concung: 'mother-baby',
  pharmacity: 'supplements',
};

const BANK_SAVINGS_DEFAULT_PLATFORMS: ReadonlySet<string> = new Set([
  'vietcombank',
  'acb',
  'vietinbank',
  'agribank',
  'mbbank',
  'ocb',
  'msb',
  'bidv',
  'hdbank',
]);

/**
 * Bank service platforms added in Wave E5 Phase 2 (DOS/Rate#1968). When no explicit
 * category hint is passed and the title falls through to the phone default, fall back
 * to `credit-cards` while still allowing explicit titles (e.g. bank savings) to win.
 */
const CREDIT_CARD_BANK_PLATFORMS: ReadonlySet<string> = new Set([
  'vpbank',
  'vib',
  'techcombank',
  'sacombank',
  'tpbank',
  'hsbc',
  'shinhan',
]);
/**
 * VPS & hosting service platforms added in Wave E6 (DOS/Rate#1976).
 */
const VPS_HOSTING_PLATFORMS: ReadonlySet<string> = new Set([
  'nhanhoa',
  'pavietnam',
  'hostvn',
  'bkns',
  'longvan',
  'vinahost',
]);
/**
 * First-party Vietnamese electronics and appliance retail chain platforms whose catalog
 * brand attributes are curated (not third-party seller text) (DOS/Rate#1953).
 */
const CURATED_RETAIL_CHAIN_PLATFORMS: ReadonlySet<string> = new Set([
  'cellphones',
  'tgdd',
  'fptshop',
  'hoangha',
  'didongviet',
  'phongvu',
  'dienmayxanh',
  'topzone',
  'gearvn',
  'nguyenkim',
  'shopdunk',
  'hacom',
  'clickbuy',
  'viettelstore',
  'pico',
  'mediamart',
  'memoryzone',
  'anphatpc',
]);
const WAVE_E3_RETAIL_SHOP_PREFIX_RE =
  /^(?:shop|cua hang|nha thuoc|sieu thi|tong kho|dai ly|tiem|dien may|trung tam dien may)(?:\s|$)/;
const STRUCTURED_BRAND_COMPAT_SPAM_RE =
  /(?<![\p{L}\d])(?:tuong thich|dung cho|phu kien|thay the|compatible|replacement|(?:case|cover|filter|parts?|adapters?|cables?|chargers?|straps?|bands?|glass|film|mounts?|stands?|holders?|bags?|pouch|accessory|accessories|fits?|suitable|designed|used)[\s-]+for|for[\s-]+(?:iphone|ipad|ipod|macbook|airpods|apple|samsung|galaxy|xiaomi|redmi|poco|oppo|vivo|realme|huawei|honor|google|pixel|sony|lg|dyson|sharp|daikin|panasonic|toshiba|electrolux|philips|bosch|midea|gree|casper|hitachi|aqua|tcl|hisense|dell|asus|acer|lenovo|hp|msi|canon|nikon|fujifilm|gopro|dji|insta360|garmin|phone|smartphone|tablet|laptop|watch|smartwatch|earbuds|tv|monitor|camera))(?![\p{L}\d])/u;
const STRUCTURED_BRAND_CONTAINS_FOR_RE = /(?<![\p{L}\d])for(?![\p{L}\d])/u;

export interface WaveE3BrandSanitizeContext {
  identityTitle: string;
  platform?: string;
  shopName?: string;
  isMall?: boolean;
}

function containsWordBoundedSubstring(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx === -1) return false;
    const before = idx > 0 ? haystack[idx - 1] : undefined;
    const after = idx + needle.length < haystack.length ? haystack[idx + needle.length] : undefined;
    if (!isWordBoundaryChar(before) && !isWordBoundaryChar(after)) {
      return true;
    }
    fromIndex = idx + 1;
  }
  return false;
}

/** Trims any trailing characters belonging to `charSet` in linear time without regex backtracking. */
export function trimTrailingCharSet(value: string, charSet: string): string {
  if (!value || !charSet) return value;
  let end = value.length;
  while (end > 0 && charSet.includes(value[end - 1]!)) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function isSeparatorOnlyToken(token: string): boolean {
  if (!token) return false;
  for (let i = 0; i < token.length; i += 1) {
    if (!'-,:;|'.includes(token[i]!)) return false;
  }
  return true;
}

function isShortDisallowedTokenSequence(tokens: readonly string[]): boolean {
  if (tokens.length === 0 || tokens.length > 6) return false;
  let totalLen = 0;
  for (const tok of tokens) {
    totalLen += tok.length + 1;
    if (totalLen > 80) return false;
  }
  const joined = trimTrailingCharSet(tokens.join(' '), ' ,:;-');
  if (!joined) return false;
  return STRUCTURED_BRAND_DISALLOWED_SLUGS.has(slugify(joined));
}

function stripTrailingRetailShopSuffixes(text: string): string {
  const trimmedInput = trimTrailingCharSet(text, ' ,:;-');
  const tokens = trimmedInput.split(' ').filter(Boolean);
  let strippedAny = false;
  while (tokens.length > 0) {
    // Reject retail chains such as "FPT Shop Official" or "Viettel Store Official"
    // before stripping "Shop" / "Store" would expose a bare token ("FPT" / "Viettel").
    if (isShortDisallowedTokenSequence(tokens)) return '';
    const lastIdx = tokens.length - 1;
    const lastFolded = trimTrailingCharSet(foldAccentsLower(tokens[lastIdx]!), ',.:;-');
    if (tokens.length >= 3) {
      const prev2Folded = trimTrailingCharSet(foldAccentsLower(tokens[lastIdx - 2]!), ',.:;-');
      const prevFolded = trimTrailingCharSet(foldAccentsLower(tokens[lastIdx - 1]!), ',.:;-');
      const triple = `${prev2Folded} ${prevFolded} ${lastFolded}`;
      if (triple === 'hang chinh hang' || triple === 'hang nhap khau') {
        tokens.pop();
        tokens.pop();
        tokens.pop();
        strippedAny = true;
        continue;
      }
    }
    if (tokens.length >= 2) {
      const prevFolded = trimTrailingCharSet(foldAccentsLower(tokens[lastIdx - 1]!), ',.:;-');
      const pair = `${prevFolded} ${lastFolded}`;
      if (pair === 'chinh hang' || pair === 'viet nam') {
        tokens.pop();
        tokens.pop();
        strippedAny = true;
        continue;
      }
    }
    if (WAVE_E3_SINGLE_TRAILING_SUFFIXES.has(lastFolded)) {
      tokens.pop();
      strippedAny = true;
      continue;
    }
    if (strippedAny && isSeparatorOnlyToken(tokens[lastIdx]!)) {
      tokens.pop();
      continue;
    }
    break;
  }
  if (tokens.length === 0) return '';
  return trimTrailingCharSet(tokens.join(' '), ' ,:;-');
}

function titleCaseWaveE3Segment(segment: string): string {
  if (!segment) return segment;
  const chars = Array.from(segment);
  const firstIdx = chars.findIndex(ch => /\p{L}/u.test(ch));
  if (firstIdx === -1) return segment;
  return chars
    .map((ch, idx) =>
      idx === firstIdx ? ch.toLocaleUpperCase('vi-VN') : ch.toLocaleLowerCase('vi-VN')
    )
    .join('');
}

function titleCaseWaveE3Word(word: string): string {
  return word
    .split('-')
    .map(part => part.split('.').map(titleCaseWaveE3Segment).join('.'))
    .join('-');
}

function normalizeWaveE3BrandCasing(candidate: string): string {
  const hasLower = /\p{Ll}/u.test(candidate);
  const hasUpper = /\p{Lu}/u.test(candidate);
  if (!hasLower && hasUpper && candidate.length >= 2 && candidate.length <= 5) {
    return candidate;
  }
  if (!hasLower || !hasUpper) {
    return candidate.split(' ').map(titleCaseWaveE3Word).join(' ');
  }
  return candidate
    .split(' ')
    .map(word => {
      const wLower = /\p{Ll}/u.test(word);
      const wUpper = /\p{Lu}/u.test(word);
      if (!wLower && wUpper) {
        if (word.length >= 2 && word.length <= 5) return word;
        return titleCaseWaveE3Word(word);
      }
      if (wLower && !wUpper) {
        return titleCaseWaveE3Word(word);
      }
      return word;
    })
    .join(' ');
}

function isDisallowedStructuredBrandHintNoise(cleaned: string): boolean {
  if (WAVE_E3_BRAND_URL_OR_DOMAIN_RE.test(cleaned) || WAVE_E3_BRAND_JUNK_CHARS_RE.test(cleaned)) {
    return true;
  }
  const folded = foldAccentsLower(cleaned);
  if (
    WAVE_E3_RETAIL_SHOP_PREFIX_RE.test(folded) ||
    STRUCTURED_BRAND_COMPAT_SPAM_RE.test(folded) ||
    STRUCTURED_BRAND_DISALLOWED_SLUGS.has(slugify(cleaned))
  ) {
    return true;
  }
  const stripped = stripTrailingRetailShopSuffixes(cleaned);
  if (!stripped) return true;
  const foldedStripped = foldAccentsLower(stripped);
  return (
    WAVE_E3_RETAIL_SHOP_PREFIX_RE.test(foldedStripped) ||
    STRUCTURED_BRAND_COMPAT_SPAM_RE.test(foldedStripped) ||
    (stripped.length <= 80 && STRUCTURED_BRAND_DISALLOWED_SLUGS.has(slugify(stripped))) ||
    foldedStripped === 'trading' ||
    foldedStripped.endsWith(' trading')
  );
}

function matchesWholeNormalizedHint(pattern: RegExp, normalized: string): boolean {
  const match = pattern.exec(normalized);
  return match !== null && match.index === 0 && match[0].length === normalized.length;
}

/**
 * Strict whole-hint canonical allowlist matcher for Wave E1 structured hints.
 * Strips retail/official suffixes first and requires the allowlist brand to cover
 * the entire bounded hint so compatibility/accessory spam phrases cannot inject brands.
 */
function detectExactWaveE1StructuredAllowlistBrand(hint: string): string | null {
  if (typeof hint !== 'string') return null;
  const cleaned = stripControlChars(hint).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!cleaned || isDisallowedStructuredBrandHintNoise(cleaned)) return null;
  const stripped = stripTrailingRetailShopSuffixes(cleaned);
  if (stripped.length < 2 || stripped.length > 48) return null;
  const words = stripped.split(' ').filter(Boolean);
  if (words.length < 1 || words.length > 5) return null;
  if (matchesWholeNormalizedHint(/\bsamsung\b/i, stripped)) return 'Samsung';
  if (matchesWholeNormalizedHint(/\bsony\b/i, stripped)) return 'Sony';
  if (matchesWholeNormalizedHint(/\bxiaomi\b|\bredmi\b/i, stripped)) return 'Xiaomi';
  for (const [pattern, name] of ALL_APPLIANCE_BRAND_PATTERNS) {
    if (matchesWholeNormalizedHint(pattern, stripped)) return name;
  }
  return null;
}

/**
 * Strict anti-spam sanitizer for structured Wave E1 / Wave E3 brand hints outside the
 * canonical allowlists. Rejects retail chains, placeholders, shop names, URLs, promo junk,
 * and ungrounded hints.
 */
export function sanitizeWaveE3StructuredBrand(
  rawBrand: string,
  context: WaveE3BrandSanitizeContext
): string | null {
  if (typeof rawBrand !== 'string') return null;
  const cleaned = stripControlChars(rawBrand).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!cleaned || isDisallowedStructuredBrandHintNoise(cleaned)) return null;

  const candidate = stripTrailingRetailShopSuffixes(cleaned);
  if (candidate.length < 2 || candidate.length > 48) return null;

  const words = candidate.split(' ').filter(Boolean);
  if (words.length < 1 || words.length > 5) return null;
  if (!/\p{L}/u.test(candidate) || /^\d+$/.test(candidate)) return null;
  if (
    WAVE_E3_BRAND_URL_OR_DOMAIN_RE.test(candidate) ||
    WAVE_E3_BRAND_JUNK_CHARS_RE.test(candidate)
  ) {
    return null;
  }

  const candidateSlug = slugify(candidate);
  if (
    candidateSlug.length < 2 ||
    candidateSlug === 'khac' ||
    STRUCTURED_BRAND_DISALLOWED_SLUGS.has(candidateSlug)
  ) {
    return null;
  }

  const foldedCandidate = foldAccentsLower(candidate);
  if (
    WAVE_E3_RETAIL_SHOP_PREFIX_RE.test(foldedCandidate) ||
    foldedCandidate === 'trading' ||
    foldedCandidate.endsWith(' trading')
  ) {
    return null;
  }

  const foldedTitle = foldAccentsLower(context.identityTitle ?? '');
  const groundedInTitle = containsWordBoundedSubstring(foldedTitle, foldedCandidate);
  if (STRUCTURED_BRAND_CONTAINS_FOR_RE.test(foldedCandidate)) {
    // Reject compatibility hints targeting known Wave E3 allowlist brands (e.g. "For Medela")
    // and require title grounding for any other "for"-containing brand ("Just For Men", "For Baby")
    // so ungrounded compatibility phrases never leak through curated/mall catalogs (DOS/Rate#1959).
    if (detectWaveE3AllowlistBrand(candidate) || !groundedInTitle) {
      return null;
    }
  }
  if (!groundedInTitle) {
    const isCuratedCatalog =
      context.platform === 'tiki' ||
      (typeof context.platform === 'string' &&
        (Object.hasOwn(RETAIL_INGESTION_DEFAULT_CATEGORY, context.platform) ||
          CURATED_RETAIL_CHAIN_PLATFORMS.has(context.platform))) ||
      context.isMall === true;
    if (!isCuratedCatalog) return null;
    const foldedShopName = foldAccentsLower(
      stripControlChars(context.shopName ?? '').normalize('NFC')
    );
    const foldedCleaned = foldAccentsLower(cleaned);
    if (
      foldedShopName &&
      (foldedCandidate === foldedShopName || foldedCleaned === foldedShopName)
    ) {
      return null;
    }
  }

  return normalizeWaveE3BrandCasing(candidate);
}

function extractWaveE3StructuredBrandHints(
  safeRaw: ShopeeProduct,
  safeRawRecord: Record<string, unknown>
): string[] {
  const hints: string[] = [];
  const pushHint = (val: unknown): void => {
    if (typeof val !== 'string') return;
    const cleaned = stripControlChars(val.trim().slice(0, 500))
      .normalize('NFC')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    if (cleaned && !hints.includes(cleaned)) {
      hints.push(cleaned);
    }
  };

  pushHint(safeRaw.brand);

  if (Array.isArray(safeRaw.attributes)) {
    for (const attr of safeRaw.attributes) {
      if (!attr || typeof attr !== 'object') continue;
      if (typeof attr.name !== 'string' || typeof attr.value !== 'string') continue;
      const attrName = stripControlChars(attr.name.trim().slice(0, 120))
        .normalize('NFC')
        .replace(/\s+/g, ' ')
        .trim();
      if (WAVE_E3_BRAND_ATTR_NAME_RE.test(attrName)) {
        pushHint(attr.value);
      }
    }
  }

  pushHint(safeRawRecord.brand_name);
  if (
    safeRaw.metadata &&
    typeof safeRaw.metadata === 'object' &&
    !Array.isArray(safeRaw.metadata)
  ) {
    pushHint((safeRaw.metadata as Record<string, unknown>).brand);
  }

  return hints;
}

function stripWordBoundedAliases(text: string, aliases: readonly string[]): string {
  const nfcText = text.normalize('NFC');
  const foldedTargets = Array.from(
    new Set(aliases.map(alias => foldAccentsLower(alias)).filter(Boolean))
  ).sort((a, b) => b.length - a.length);
  if (foldedTargets.length === 0) return nfcText;

  const foldedChars: string[] = [];
  const origStarts: number[] = [];
  const origEnds: number[] = [];
  let i = 0;
  while (i < nfcText.length) {
    const cp = nfcText.codePointAt(i)!;
    const chLen = cp > 0xffff ? 2 : 1;
    const ch = nfcText.slice(i, i + chLen);
    const folded = foldAccentsPreservingCase(ch).toLowerCase();
    if (folded.length === 0) {
      if (origEnds.length > 0) {
        origEnds[origEnds.length - 1] = i + chLen;
      }
    } else {
      for (let j = 0; j < folded.length; j += 1) {
        foldedChars.push(folded[j]!);
        origStarts.push(i);
        origEnds.push(i + chLen);
      }
    }
    i += chLen;
  }

  const foldedText = foldedChars.join('');
  const claimed = new Uint8Array(foldedText.length);
  const removals: Array<{ start: number; end: number }> = [];

  for (const target of foldedTargets) {
    let from = 0;
    while (from <= foldedText.length - target.length) {
      const idx = foldedText.indexOf(target, from);
      if (idx === -1) break;
      const endIdx = idx + target.length;
      const before = idx > 0 ? foldedText[idx - 1] : undefined;
      const after = endIdx < foldedText.length ? foldedText[endIdx] : undefined;
      let overlaps = false;
      for (let k = idx; k < endIdx; k += 1) {
        if (claimed[k]) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps && !isWordBoundaryChar(before) && !isWordBoundaryChar(after)) {
        for (let k = idx; k < endIdx; k += 1) claimed[k] = 1;
        removals.push({
          start: origStarts[idx]!,
          end: origEnds[endIdx - 1]!,
        });
        from = endIdx;
      } else {
        from = idx + 1;
      }
    }
  }

  if (removals.length === 0) return nfcText;
  removals.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const r of removals) {
    if (r.start < cursor) continue;
    out += nfcText.slice(cursor, r.start) + ' ';
    cursor = r.end;
  }
  out += nfcText.slice(cursor);
  return out;
}

// Static literal patterns for Wave E1 spec and feature tokens (O(n), ast-grep clean) (DOS/Rate#1911).
const WAVE_E1_SPEC_ATOM_RE =
  /^\d+(?:[.,]\d+)?(?:-\d+(?:[.,]\d+)?)?(?:gb|tb|mb|kb|btu|hp|kwh|kw|wh|mah|w|v|a|khz|mhz|ghz|hz|dba|db|l[ií]t|ml|l|kg|g|mm|cm|min|ms|m[23²³]?|inch|in|rpm|cfm)$/i;
const WAVE_E1_SPEC_NUM_RE = /^\d+(?:[.,]\d+)?(?:-\d+(?:[.,]\d+)?)?$/;
const WAVE_E1_SPEC_SLASH_RHS_RE =
  /^(?:\d+(?:[.,]\d+)?(?:-\d+(?:[.,]\d+)?)?(?:hr|h|s)|hr|h|s|min|m[23²³]?|l[ií]t|l)$/i;
const WAVE_E1_DISPLAY_RES_RE = /^(?:[248]k|uhd|qhd|fhd|hd)$/i;
const WAVE_E1_FEATURE_TOKEN_RE =
  /^(?:[248]k|uhd|qhd|fhd|hd|hdr10\+?|\d{3,4}p|[2-6]g|wi-?fi(?:\d+(?:\.\d+)?[a-z]?)?|airplay\d*|bt\d.*|usb\d.*|hdmi(?:\d+(?:\.\d+)?[a-z]?)?|lan\d*|rj\d+|sata\d*|pcie\d*|m\.?2|r32|r410a|r290|r600a|pm1\.?0|pm2\.?5|hepa\d*|h\d{2}|ip\d{1,2}[xk]?|e\d|(?:19|20)\d{2}|\d+%)$/i;

/**
 * Samsung Vietnam sells one TV under a model code (`UA65M77H`) and a retail SKU that adds
 * the Vietnam region code: `AKXXV`, `KXXV`, `UXXV`, `AUXXV` or a slash (`UA65M77HAKXXV`,
 * `UA55DU7700UXXV`, `UA55DU7700/XXV`). Chains title the same set any of these ways, so the key
 * drops the region code and every spelling reaches one master (DOS/Rate#2190, #2277). The code
 * is dropped only when at least six characters stay, so a short token is never emptied.
 */
export function stripSamsungTvRegionSuffix(sku: string): string {
  const stripped = sku.replace(/(?:[-/]|A[KU]|[KU])XXV$/i, '');
  return stripped.length >= 6 ? stripped : sku;
}

// Size-first Samsung TV codes (`55M77H`, `65QN90D`): the letters after the size name the line,
// which decides the `UA` (LED, Crystal UHD, Mini LED) or `QA` (QLED, Neo QLED, OLED, The Frame)
// prefix Samsung Vietnam puts on the model code. An unknown line keeps the code as written.
const SAMSUNG_TV_BARE_CODE_RE = /^(\d{2,3})(QN|LS|Q|S|DU|CU|AU|BU|U|M|D|T)(\d{2,4}[A-Z0-9]{0,6})$/i;

/**
 * `55M77H` and `UA55M77H` are one Samsung TV: a code that starts with its screen size gets the
 * `UA` or `QA` prefix of its line (DOS/Rate#2277). A code that already has a prefix is unchanged.
 */
export function addSamsungTvCodePrefix(sku: string): string {
  const match = SAMSUNG_TV_BARE_CODE_RE.exec(sku);
  if (!match) return sku;
  const prefix = /^(?:QN|LS|Q|S)$/i.test(match[2]!) ? 'QA' : 'UA';
  return `${sku === sku.toLowerCase() ? prefix.toLowerCase() : prefix}${sku}`;
}

/**
 * Philips lists one air purifier as `AC2220/10` (ordering code with its version) and `AC2220`;
 * chains write either. The version suffix names a region or colour, not another product, so
 * the key drops a two-digit one (DOS/Rate#2277). The slash is already a hyphen here.
 */
export function stripPhilipsPurifierVersionSuffix(sku: string): string {
  return sku.replace(/^(AC\d{4})-\d{2}$/i, '$1');
}

/**
 * LG sells one appliance under its model code (`AS60GHWG0`, `FB1209S5W`) and a retail SKU that adds
 * a dot and the market code (`AS60GHWG0.ABAE`, `FB1209S5W.ABWPEVN`, `F50BG.APZPLVN`). Chains title
 * the same set either way, so the key drops the market code and both spellings reach one master
 * (DOS/Rate#2298). Only a dot followed by 3 to 8 letters, and only when at least 5 characters stay.
 */
export function stripLgMarketSuffix(sku: string): string {
  const stripped = sku.replace(/\.[A-Za-z]{3,8}$/u, '');
  return stripped.length >= 5 && /\d/u.test(stripped) ? stripped : sku;
}

/**
 * Sharp lists the colours of one model as `FP-J30E-A/B/P` (the slash is a hyphen by now). The
 * colour list names no other product, so the key is the first colour's code (`FP-J30E-A`), the
 * master the plain `FP-J30E-A` titles already reach (DOS/Rate#2298). A code with a single colour
 * letter (`FP-J30E-B`) is unchanged.
 */
export function foldSharpColourList(sku: string): string {
  const match = /^(.+?-[A-Z])(?:-[A-Z]){1,4}$/u.exec(sku);
  return match ? match[1]! : sku;
}

// A packaging label in front of a formula title ("Bao bì mới - Sữa Bột Anlene ...") says which tin
// is on sale, not which product it is.
const LEADING_PACKAGING_LABEL_RE =
  /^\s*bao\s{0,2}b[iì]\s{1,2}(?:mới|moi|cũ|cu)(?![\p{L}\d])\s{0,2}[-\u2013:|,]?\s{0,2}(?=\S)/iu;

/**
 * Drops a leading packaging label from a mother-baby title, so "Bao bì mới - Sữa Bột Anlene Gold
 * Hương Vanilla (Hộp Thiếc 800g)" keys by its product and pack, not as one "Bao bì mới" master
 * for three Anlene tins at 407k to 625k (DOS/Rate#3490). Other categories are untouched.
 */
export function stripLeadingPackagingLabel(title: string, categorySlug: string): string {
  if (categorySlug !== 'mother-baby') return title;
  const stripped = title.replace(LEADING_PACKAGING_LABEL_RE, '');
  return stripped.trim() ? stripped : title;
}

/** Sales copy and pack words that never name another product, variant, audience or quantity. */
const SUPPLEMENT_COPY_WORDS =
  'viên uống hộp lọ chai thực phẩm bảo vệ sức khỏe khoẻ tpbvsk hỗ trợ tăng cường bổ sung vitamin khoáng chất tổng hợp và cho cơ thể hàng chính hãng nhập khẩu';

/**
 * Supplement lines whose sellers wrap one product in different sales copy (DOS/Rate#4647). The
 * key takes the first ten title words, so each wording became its own master with one seller.
 * `model` is the wording of the master already published for the `tablets` pack, so a listing
 * joins that master instead of starting a new one.
 */
const SUPPLEMENT_LINES: ReadonlyArray<{
  readonly brand: string;
  readonly line: RegExp;
  readonly tablets: number;
  readonly words: ReadonlySet<string>;
  readonly model: string;
}> = [
  {
    brand: 'blackmores',
    line: /(?<![\p{L}\d])multi[\s-]?vitamins?\s{1,2}for\s{1,2}men(?![\p{L}\d])/iu,
    tablets: 50,
    words: new Set(
      `${SUPPLEMENT_COPY_WORDS} blackmores multi multivitamin multivitamins vitamins for men mens s nam giới dành nén úc`.split(
        ' '
      )
    ),
    model: 'Vitamin Tổng Hợp Hỗ Trợ Sức Khỏe Nam Giới Multivitamin 50 Viên',
  },
  {
    brand: 'kudos',
    line: /(?<![\p{L}\d])active\s{1,2}life(?![\p{L}\d])/iu,
    tablets: 30,
    words: new Set(`${SUPPLEMENT_COPY_WORDS} kudos active life nhân sâm nang đức`.split(' ')),
    model: 'Viên Uống Active Life Bổ Sung Vitamin và Khoáng Cho 30 viên',
  },
];

/**
 * The published model text of a known supplement line, or null to keep the title-based key.
 * Fails closed: every word of the title must be known copy and its only number must be the
 * published tablet count, so a bundle, a multi-pack, a sample or a sister line never joins
 * through this rule. The title-based fallback key still ignores words after the tenth.
 */
export function supplementLineModel(
  categorySlug: string,
  brand: string,
  title: string
): string | null {
  if (categorySlug !== 'supplements') return null;
  const text = String(title ?? '')
    .normalize('NFC')
    .toLowerCase();
  const known = SUPPLEMENT_LINES.find(l => l.brand === brand.toLowerCase() && l.line.test(text));
  if (!known || /[^\p{L}0-9\s\-–(),./|:'’[\]]/u.test(text)) return null;
  const numbers = text.match(/\d+/gu) ?? [];
  if (numbers.length !== 1 || Number(numbers[0]) !== known.tablets) return null;
  if (!/\d\s{0,2}viên(?!\p{L})/u.test(text)) return null;
  const words = text.match(/\p{L}+/gu) ?? [];
  return words.every(word => known.words.has(word)) ? known.model : null;
}

/**
 * A formula-milk listing whose title leaves out the pack takes it from the listing's own data:
 * avakids sells `Sữa bột Similac Total Protection 0+` as a 380 g and an 800 g tin under one
 * title and states the pack only in `metadata.custom_fields.weight_or_size` (and the badges), so
 * both reached one master with a 2.09x price spread and a page title that quoted 800 g beside
 * the 380 g price (DOS/Rate#2543). Returns the plain pack (`380g`) the key then ends with, as
 * the NAN keys already do, or '' when the title names a pack itself, the listing is not a
 * formula tin, or the stored value is a combo (`800g-combo2`: the title says combo already).
 */
export function formulaPackQualifier(
  categorySlug: string,
  ownTitle: string,
  metadata: unknown
): string {
  if (categorySlug !== 'mother-baby' || !formulaTitleNeedsPack(ownTitle)) return '';
  return storedFormulaPack(metadata);
}

/** True for a formula-milk title that names no pack: "400g", "400 gam", "1,2kg" count as one. */
export function formulaTitleNeedsPack(title: string): boolean {
  const text = String(title ?? '').normalize('NFC');
  if (
    !/(?<![\p{L}\d])(?:s[uữ]a\s{1,2}b[oộ]t|s[uữ]a\s{1,2}c[oô]ng\s{1,2}th[uứ]c|infant\s{1,2}formula|formula\s{1,2}milk)(?![\p{L}\d])/iu.test(
      text
    )
  ) {
    return false;
  }
  // The pack in the title is the key's own business ("5G" is a line name, not a pack).
  return !/(?<![\p{L}\d.])(?:\d{3,4}\s{0,2}(?:g|gr|gam|gram)|\d{1,2}(?:[.,]\d{1,2})?\s{0,2}kg)(?![\p{L}\d])/iu.test(
    text
  );
}

/** The plain pack (`380g`) a listing's `custom_fields.weight_or_size` states, or ''. */
export function storedFormulaPack(metadata: unknown): string {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return '';
  const custom = (metadata as Record<string, unknown>).custom_fields;
  const stored =
    custom && typeof custom === 'object' && !Array.isArray(custom)
      ? (custom as Record<string, unknown>).weight_or_size
      : undefined;
  const match = typeof stored === 'string' ? /^\s*(\d{3,4})\s*g\s*$/iu.exec(stored) : null;
  if (!match) return '';
  const grams = Number(match[1]);
  return grams >= 100 && grams <= 3000 ? `${grams}g` : '';
}

/**
 * A cellular watch and its titanium case are other products than the GPS aluminium one: the
 * price differs by 2x, and the pages quote the wrong variant when they share a master
 * (DOS/Rate#2535). The base keeps its key. A title that states cellular (cellular, LTE, 4G, 5G,
 * eSIM) adds `Cellular` to the model, and an Apple titanium case beside it adds
 * `Titanium`. A title that names GPS ("GPS + Cellular") offers both options and keeps the base
 * key, and a titanium case without cellular is left to the size rules that already read it.
 * Apple Watch Ultra is always titanium. A Samsung Galaxy Watch (Watch6 to Watch9) adds its case size
 * when the title names exactly one (`44mm`) and `LTE` when it names LTE without a Bluetooth word
 * (DOS/Rate#3026); Garmin has no such pair and is left alone. Only the product's own part of the title counts.
 */
export function watchVariantQualifier(brand: string, model: string, ownTitle: string): string {
  if (brand === 'Samsung') {
    // Only the numbered Galaxy Watch line (Watch6 to Watch9) comes in two sizes and two radios;
    // Ultra, Classic, FE and Pro are other models and keep their own keys (DOS/Rate#3026).
    if (!/^galaxy\s+watch\s?\d{1,2}$/i.test(model) || namesSamsungOtherWatchLine(ownTitle))
      return '';
    const variant = readSamsungWatchVariant(ownTitle);
    const parts: string[] = [];
    // The size counts only when the title names exactly one ("40/44mm" offers both).
    if (variant.sizes.size === 1) parts.push(`${[...variant.sizes][0]}mm`);
    if (variant.lte) parts.push('LTE');
    return parts.join(' ');
  }
  if (brand === 'Huawei') {
    // Huawei Watch 5 comes in 42 and 46 mm with a steel or titanium case under one key
    // (DOS/Rate#3498); GT, Fit and Ultimate are other lines and keep their keys. The seed is the
    // 46 mm watch, so only a configuration that differs from it is keyed apart: 42 mm, a steel
    // or titanium case.
    if (!/^watch\s?5$/i.test(model)) return '';
    const variant = readHuaweiWatchVariant(ownTitle);
    const parts: string[] = [];
    // The size counts only when the title names exactly one.
    const [size] = variant.sizes;
    if (variant.sizes.size === 1 && size !== HUAWEI_WATCH_5_BASE_SIZE) parts.push(`${size}mm`);
    if (variant.material) parts.push(variant.material === 'steel' ? 'Steel' : 'Titanium');
    return parts.join(' ');
  }
  if (brand !== 'Apple') return '';
  if (!/^watch(?![a-z])/i.test(model) || /\bultra\b/i.test(model)) return '';
  const text = ownTitle.normalize('NFC');
  // "GPS + Cellular" offers both options in one listing (DOS/Rate#1422): it is the base watch,
  // not a cellular-only one, so a title that names GPS keeps the base key. A case that only comes
  // with cellular is not a radio option, so a ceramic word, or a titanium word beside a cellular
  // word and no aluminium word, wins over the GPS word (DOS/Rate#3490).
  const gps = /(?<![\p{L}\d])gps(?![\p{L}\d])/iu.test(text);
  const cellularWord = /(?<![\p{L}\d])(?:cellular|lte|4g|5g|e-?sim)(?![\p{L}\d])/iu.test(text);
  // A ceramic case (Series 12 and later) is its own master (DOS/Rate#3100). "Ceramic Shield",
  // a ceramic back, a coating, an accessory, or a titanium or aluminium word is not one.
  const ceramic = namesCeramicCase(text);
  if (gps && !ceramic && !namesTitaniumCaseBesideGps(text)) return '';
  const cellular = cellularWord;
  if (!cellular && !ceramic) return '';
  const parts: string[] = [];
  if (cellular) parts.push('Cellular');
  // A lone "Titanium Case" is often a size phrase or an accessory; Apple sells titanium
  // with cellular, so the case counts only beside it.
  if (cellular && namesTitaniumCase(text)) parts.push('Titanium');
  if (ceramic) parts.push('Ceramic');
  return parts.join(' ');
}

/**
 * A MacBook Pro with a Pro or Max chip keys apart only a configuration that differs from the
 * line's base (`MACBOOK_PRO_BASE_CONFIGS`): `18CPU 20GPU 48GB`, or just `48GB`, because one chip
 * name covers configurations 67M to 102M apart (DOS/Rate#3498). A title that states the base, or
 * nothing, keeps the base key, which is what most shops write. Only the product's own part counts.
 */
export function macbookVariantQualifier(brand: string, model: string, ownTitle: string): string {
  if (brand !== 'Apple' || !isMacbookProWithProChip(model)) return '';
  const deviations = macbookProDeviations(ownTitle, macbookProLine(model));
  const parts: string[] = [];
  if (deviations.cpu !== undefined) parts.push(`${deviations.cpu}CPU`);
  if (deviations.gpu !== undefined) parts.push(`${deviations.gpu}GPU`);
  if (deviations.ram !== undefined) parts.push(`${deviations.ram}GB`);
  return parts.join(' ');
}

/**
 * A model code written with its colour or market code in parentheses (`AQR-T160FA(BS)`,
 * `AW-M1100PV(MK)`, `GR-RT236WE-PMV(68)`) is the one model the plain code names: the code in
 * parentheses picks a colour, not another product, so the key drops it and the colours of one
 * model reach one master (DOS/Rate#2532). Only a group of 1 to 6 letters or digits that ends the
 * token, and only when at least 5 characters with a digit stay.
 */
export function stripParenthesisedColourCode(sku: string): string {
  const match = /^(.+?)\([A-Za-z0-9]{1,6}\)$/u.exec(sku);
  if (!match) return sku;
  const stripped = match[1]!;
  return stripped.length >= 5 && /\d/u.test(stripped) ? stripped : sku;
}

/**
 * Trims the punctuation a title token carries around a model code. A closing parenthesis stays
 * when the code holds its own group (`AQR-M570XA(FS)`), so the name never ends inside an open
 * `(` (DOS/Rate#2532).
 */
export function trimModelCodeToken(raw: string): string {
  const head = raw.replace(/^[,;()[\]【】]+/u, '');
  const grouped = /^(.*\([^()\s]{1,6}\))[,;.]*$/u.exec(head);
  if (grouped) return grouped[1]!;
  return head.replace(/(?<![,;()[\]【】.])[,;()[\]【】.]+$/u, '');
}

/**
 * Cuts a name at a `(` that nothing closes: a plan title such as `Combo Lux500 (Internet + Truyền
 * hình)` reaches this point as `Combo Lux500 (Internet`, and a name must not end inside an open
 * parenthesis (DOS/Rate#2532). A closed group stays.
 */
export function dropUnclosedParenthesis(text: string): string {
  const open: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '(') open.push(i);
    else if (text[i] === ')') open.pop();
  }
  if (open.length === 0) return text;
  return text.slice(0, open[0]).trim();
}

/**
 * Returns true when a Wave E1 title token is a spec, slash-joined spec (such as
 * 9000Btu/1Hp, 220V/50Hz, 300m3/h), or tech feature tag rather than a model SKU.
 */
function isIgnoredWaveE1SkuToken(tok: string): boolean {
  if (!tok.includes('/')) {
    return WAVE_E1_SPEC_ATOM_RE.test(tok) || WAVE_E1_FEATURE_TOKEN_RE.test(tok);
  }
  const parts = tok.split('/');
  if (parts.length < 2 || parts.length > 3) return false;
  const [first, second, third] = parts;
  if (!first || !second) return false;

  const isRhsPart = (part: string): boolean =>
    WAVE_E1_SPEC_ATOM_RE.test(part) || WAVE_E1_SPEC_SLASH_RHS_RE.test(part);

  if (parts.length === 2) {
    if (WAVE_E1_DISPLAY_RES_RE.test(first) && WAVE_E1_SPEC_ATOM_RE.test(second)) {
      return true;
    }
    if (WAVE_E1_SPEC_NUM_RE.test(first) && WAVE_E1_SPEC_ATOM_RE.test(second)) {
      return true;
    }
    return WAVE_E1_SPEC_ATOM_RE.test(first) && isRhsPart(second);
  }

  if (!third) return false;
  if (WAVE_E1_SPEC_NUM_RE.test(first) && WAVE_E1_SPEC_ATOM_RE.test(second)) {
    return isRhsPart(third);
  }
  return WAVE_E1_SPEC_ATOM_RE.test(first) && isRhsPart(second) && isRhsPart(third);
}
const OWN_PART_END = / (?:cho|for) | ?\+ (?!cellular|lte|(?:\d+ ?)?năm(?![\p{L}\d]))/iu;
const APPLE_SIZE_PATTERNS: Record<string, [RegExp, RegExp]> = {
  ipad: sizePatterns(IPAD_SIZE),
  'macbook air': sizePatterns(MACBOOK_AIR_SIZE),
  'macbook pro': sizePatterns(MACBOOK_PRO_SIZE),
};

/**
 * Where an own size starts when it follows a gifted Apple product's bare name with no end
 * marker in between: "tặng AirPods 4 15 inch" is the 15 inch MacBook with an AirPods gift
 * (DOS/Rate#3098, #1441). Only a size written with its unit counts, and only when nothing
 * but the gifted product's name (AirPods or Watch, line words, generation, storage) sits
 * between, and a gifted iPhone, iPad or Mac never qualifies (its size is its own): "tặng ốp iPhone 15 inch" or "tặng AirPods 4 kèm ốp 13 inch" still lose it.
 * Returns -1 when there is none.
 */
const GIFTED_PRODUCT_NAME_ONLY =
  /^(?:[\s,-]|(?<![\p{L}\d])(?:apple|airpods|watch|air|pro|max|plus|ultra|se|series|gen|usb-c|lightning|[a-z]?\d{1,2}(?:[.,]\d)?(?:gb|tb)?)(?![\p{L}\d]))+$/iu;
const GIFT_MARKER_ONLY = /^(?:tặng|kèm|\+)(?:\s+(?:tặng|kèm|thêm))*$/iu;
function sizeAfterGiftedProduct(
  productPart: string,
  giftStart: number,
  otherAt: number,
  family: string
): number {
  // The gifted thing must be the Apple product itself, not an accessory for it ("tặng ốp iPhone").
  if (!GIFT_MARKER_ONLY.test(productPart.slice(giftStart, otherAt).trim())) return -1;
  const marked = APPLE_SIZE_PATTERNS[family]?.[0];
  if (!marked) return -1;
  const tail = productPart.slice(otherAt);
  const hit = new RegExp(marked.source, marked.flags.replace(/[gy]/g, '')).exec(tail);
  if (!hit) return -1;
  const sizeAt = hit.index + (hit[0].length - hit[0].trimStart().length);
  return GIFTED_PRODUCT_NAME_ONLY.test(tail.slice(0, sizeAt)) ? otherAt + sizeAt : -1;
}

/**
 * The size of an Apple line sold in more than one: "11", "12.9" or "13" for an iPad Pro
 * or Air, "13" or "15" for a MacBook Air, "13" to "16" for a MacBook Pro, "42mm" or
 * "46mm" for a Watch Series or SE. Read from the product's own part of the title, after
 * its family word and before a "cho/for" accessory phrase or a "+" bundle; a size with
 * "inch" wins over
 * a bare number (DOS/Rate#1113).
 */
function readAppleSize(model: string, rawTitle: string): string {
  // Composed form, so "tặng" is found in a decomposed (NFD) title too.
  const title = rawTitle.normalize('NFC');
  const family = /^ipad (?:pro|air)\b/i.test(model)
    ? 'ipad'
    : /^macbook air\b/i.test(model)
      ? 'macbook air'
      : /^macbook pro\b/i.test(model)
        ? 'macbook pro'
        : /^watch (?:series|se\d?)\b/i.test(model)
          ? 'watch'
          : '';
  if (!family) return '';
  const at = title.search(new RegExp(`\\b${family.split(' ')[0]}\\b`, 'i'));
  // A bundle's "+ bàn phím 11 inch" is another product; "GPS + Cellular" is the watch.
  // The size of a gifted or bundled accessory is not the product's: "tặng Silicone Case
  // 46mm", "kèm ốp 46mm" lose that size; "kèm sạc 46mm GPS" and "kèm bút 13 inch" name
  // no accessory with a size of its own and keep it (DOS/Rate#1263).
  let productPart = title.slice(Math.max(0, at));
  // A gifted or bundled Apple product is not this one, and nor is its size: "MacBook Air
  // M3 tặng ốp iPhone 15" has no 15 inch screen. Only that gift's phrase goes, from the
  // last marker before the other product to the phrase's end, so a size before or after
  // it stays: "Watch Series 10 GPS + Cellular 42mm | Tặng ốp iPhone", "MacBook Air M3
  // (Tặng AirPods) 15 inch" (DOS/Rate#1422).
  const familyName = family === 'ipad' ? 'iPad' : family === 'watch' ? 'Watch' : 'MacBook';
  // The gift phrase runs on past a comma or " - " that leads to another Apple product of
  // the same gift ("tặng AirPods, ốp iPhone 15"). Each pass drops one gift; a title with
  // more than eight loses everything from the last gift found on.
  const giftStart = () => {
    let otherAt = -1;
    for (const [pattern, name] of APPLE_FAMILIES) {
      if (name === familyName) continue;
      const found = productPart.search(pattern);
      if (found > 0 && (otherAt < 0 || found < otherAt)) otherAt = found;
    }
    if (otherAt < 0) return null;
    const markers = Array.from(productPart.slice(0, otherAt).matchAll(GIFT_CUT_ALL));
    const start = markers.length > 0 ? markers[markers.length - 1]!.index! : -1;
    return start > 0 ? { start, otherAt } : null;
  };
  for (let pass = 0; ; pass++) {
    const gift = giftStart();
    if (!gift) break;
    if (pass === 8) {
      productPart = productPart.slice(0, gift.start);
      break;
    }
    let end = gift.otherAt;
    for (;;) {
      const next = productPart.slice(end).search(GIFT_PHRASE_END);
      if (next < 0) {
        // No end marker: the rest is gift, except an own-line size right after the gifted
        // product's name ("MacBook Air M3 tặng AirPods 4 15 inch 16GB 512GB").
        end =
          family === 'watch' ? -1 : sizeAfterGiftedProduct(productPart, gift.start, end, family);
        break;
      }
      end += next;
      const after = productPart.slice(end).replace(/^[,|)\]】]| [-–] /u, '');
      const segmentEnd = after.search(GIFT_PHRASE_END);
      const segment = segmentEnd < 0 ? after : after.slice(0, segmentEnd);
      if (
        !/^[,]| [-–] /u.test(productPart.slice(end)) ||
        !namesAppleFamilyOtherThan(segment, familyName) ||
        // "bản 15 inch hỗ trợ iPhone Mirroring" states the product's own size.
        /\d+(?:[.,]\d+)? ?(?:inch|in(?![\p{L}\d])|"|''|mm(?![\p{L}\d]))/iu.test(segment)
      )
        break;
      end = productPart.length - after.length;
    }
    productPart = productPart.slice(0, gift.start) + (end < 0 ? '' : ' ' + productPart.slice(end));
  }
  const giftSizes = new Set<string>();
  const stripGift = (scope: string, noun: RegExp, sizes = new Set<string>()) =>
    scope.replace(GIFTED_ACCESSORY_SIZE, (m, word: string, words: string) => {
      if (!noun.test(words)) return m;
      for (const s of m.slice(word.length + words.length).matchAll(GIFT_SIZE_VALUE)) {
        sizes.add(
          s[1]!
            .replace(/ /g, '')
            .replace(',', '.')
            .replace(/\.0(?=mm|$)/, '')
            .replace(/mm$/, '')
            .toLowerCase()
        );
      }
      return `${word}${words}`;
    });
  const withoutGift = stripGift(
    productPart,
    family === 'watch' ? WATCH_GIFT_ACCESSORY_NOUN : GIFT_ACCESSORY_NOUN,
    giftSizes
  );
  // For a watch, "kèm vỏ nhôm 46mm" or "kèm hộp 46mm" names the watch's case only when the
  // rest of the title gives it no case of its own: "Series 10 kèm hộp 46mm, GPS 42mm" is
  // the 42mm (DOS/Rate#1291). A band size alone does not count as its own (DOS/Rate#1277).
  if (family === 'watch') {
    // A size listed right after the gift's ("kèm hộp 46mm | 42mm") is a list, not the case.
    const withoutBox = withoutGift.replace(
      GIFTED_ACCESSORY_SIZE,
      (m, word: string, words: string, offset: number, whole: string) =>
        GIFT_ACCESSORY_NOUN.test(words) && !LISTED_AFTER_GIFT.test(whole.slice(offset + m.length))
          ? `${word}${words}`
          : m
    );
    if (withoutBox !== withoutGift) {
      const own = readFamilySize(family, withoutBox, false) || readWordedWatchSize(withoutBox);
      if (own) return own;
    }
  }
  const read = readFamilySize(family, withoutGift);
  if (read) return read;
  // The same part the size is read from: not what follows "cho/for" or "+".
  const ownPart = withoutGift.split(OWN_PART_END)[0]!;
  if (family === 'watch') {
    const worded = readWordedWatchSize(withoutGift);
    if (worded) return worded;
  }
  // A size only the gift names is still the best evidence of the product's: an 11 inch
  // case fits an 11 inch iPad (DOS/Rate#1277). Only when the rest names no size at all (a
  // size it names but leaves unresolved, such as a band list or "mặt 46mm" inside a band
  // phrase, or one in a form no reading takes, such as "size 46" or "10.9", is never
  // replaced by the gift's), and only when the gift names one size ("tặng ốp 42mm /
  // 46mm" fits either).
  const giftSize = giftSizes.size === 1 ? [...giftSizes][0] : undefined;
  const namesOtherBare = (bare: RegExp) =>
    [...ownPart.matchAll(new RegExp(bare.source, 'giu'))].some(
      m => m[0].replace(',', '.') !== giftSize
    );
  const namesSize =
    family === 'watch'
      ? WATCH_SIZE.test(withoutGift) || namesOtherBare(WATCH_BARE_SIZE)
      : APPLE_SIZE_PATTERNS[family]!.some(re => re.test(ownPart)) ||
        namesOtherBare(SCREEN_BARE_SIZE);
  return namesSize || withoutGift === productPart || giftSizes.size !== 1
    ? ''
    : readFamilySize(family, productPart);
}

/**
 * A watch's "size 46" in the product's own part, outside a band phrase ("Sport Band size
 * 42 cho mặt 46mm" names the band's), when it names one size (DOS/Rate#1291).
 */
function readWordedWatchSize(scope: string): string {
  const own = scope.split(OWN_PART_END)[0]!;
  const sizes = new Set<string>();
  for (const part of own.split(/[),|;\u2013]| - /)) {
    for (const m of part.matchAll(WATCH_SIZE_WORD)) {
      const before = part.slice(0, m.index).normalize('NFC');
      if (WATCH_BAND_WORD.test(before) || CASE_ACCESSORY_WORD.test(before)) return '';
      sizes.add(m[1]!);
    }
  }
  return sizes.size === 1 ? `${[...sizes][0]}mm` : '';
}

/**
 * `readAppleSize` over one reading of the product's part of the title. `withBand` false
 * leaves out a watch size only a band names.
 */
function readFamilySize(family: string, scope: string, withBand = true): string {
  const own = scope.split(OWN_PART_END)[0]!;
  if (family === 'watch') {
    // A size outside a band phrase ("dây", "band", "strap", "loop" or "bracelet" up to the
    // next ")", ",", "|", ";", en dash or " - ") is the case's. A band is sold by the case
    // it fits ("Dây Cao Su 46mm"), so a band's size counts only when the title names no
    // other: "dây Sport Band 45mm cho mặt 42mm" does not tell the watch's (DOS/Rate#1124).
    // A band phrase with a size runs on over the parts after it that start with a size
    // and follow "," or "|": "Sport Loop 42mm | 46mm" or "Dây 42mm S/M, 46mm M/L" names
    // two band sizes, not a case (DOS/Rate#1137). A part that names the case ("46mm, 42mm
    // Aluminum Case") ends the list. An en dash or " - " between a band size and a bare
    // size is a range of band sizes ("Sport Loop 42mm - 46mm"), and two or more sizes
    // listed right before a band word are the band's ("GPS 40mm, 44mm Dây Sport Band"); a
    // size after the dash with more text ("Dây Vải 45mm - 46mm GPS") or a single size
    // before the band ("GPS 46mm, Dây Cao Su 46mm S/M") is still the case's (DOS/Rate#1162).
    const parts = own.split(/([),|;\u2013]| - )/);
    const outside: string[] = [];
    let bandList = false;
    let bandEnd = false;
    for (let i = 0; i < parts.length; i += 2) {
      const part = parts[i]!;
      const sep = parts[i - 1] ?? '';
      const listed = LIST_WATCH_SIZE.test(part) && !WATCH_CASE_WORD.test(part.normalize('NFC'));
      const ranged = bandEnd && WATCH_RANGE_SEP.test(sep) && LONE_WATCH_SIZE.test(part);
      if (bandList && ((/^[,|]$/.test(sep) && listed) || ranged)) {
        outside.push('');
        // "42mm S/M, 44mm - 46mm" ranges on from the listed size; "44mm M/L - 46mm" does not.
        bandEnd = LAST_WATCH_SIZE.test(part);
        continue;
      }
      const [before, ...band] = part.split(WATCH_BAND_WORD);
      // Walk back over the bare sizes listed before this band ("40mm, 44mm Dây"): k ends
      // at the first of them, and the part before it may end in one more ("GPS 40mm") if
      // it has no band of its own. A part before the list that names the case ("(Vỏ nhôm)
      // 46mm, 42mm Dây") keeps the list's first size as the case's, and a band that names
      // the case ("42mm Dây Sport Band mặt 46mm") starts no walk.
      const sizeBeforeBand =
        band.length > 0 &&
        LONE_WATCH_SIZE.test(before!) &&
        !WATCH_CASE_WORD.test(part.normalize('NFC'));
      const listSepAt = (n: number) =>
        /^[,|]$/.test(parts[2 * n - 1]!) || WATCH_RANGE_SEP.test(parts[2 * n - 1]!);
      let k = outside.length;
      while (sizeBeforeBand && k > 0 && listSepAt(k) && LONE_WATCH_SIZE.test(outside[k - 1]!)) k--;
      const head = k > 0 ? parts[2 * k - 2]! : '';
      const headCase = WATCH_CASE_WORD.test(head.normalize('NFC'));
      const headListed =
        sizeBeforeBand &&
        k > 0 &&
        listSepAt(k) &&
        LAST_WATCH_SIZE.test(head) &&
        !WATCH_BAND_WORD.test(head) &&
        !headCase;
      if ((k < outside.length && !headCase) || headListed) {
        for (let j = k; j < outside.length; j++) outside[j] = '';
        if (headListed) outside[k - 1] = outside[k - 1]!.replace(LAST_WATCH_SIZE, '');
        outside.push('');
      } else outside.push(before!);
      bandList = WATCH_SIZE.test(band.join(' '));
      bandEnd = LAST_WATCH_SIZE.test(band.join(' '));
    }
    // A part that names the case with one size ("46mm Titanium Case", "Case 42mm") says
    // the watch's size, whatever band size comes before it: "45mm Sport Band, 46mm
    // Titanium Case" is the 46mm (DOS/Rate#1223).
    // The size must sit next to the case word, and the part must not be about a box, a
    // cover or what something fits ("kèm vỏ hộp 42mm", "fits 42mm case").
    // A "| Case 46mm" after a part that already gives the watch a size outside any band
    // ("Series 10 42mm GPS | Case 46mm") is a bundled case, not the watch's (DOS/Rate#1263).
    // One pass: a part is after such a "|" once a sized part came before a "|" before it
    // (linear in the parts, DOS/Rate#1277).
    const afterSizedPipe: boolean[] = [];
    let sizedSeen = false;
    let armed = false;
    parts.forEach((p, k) => {
      if (k % 2 === 1) {
        if (p === '|' && sizedSeen) armed = true;
        return;
      }
      afterSizedPipe[k] = armed;
      if (
        WATCH_SIZE.test(p) &&
        !WATCH_BAND_WORD.test(p) &&
        !CASE_ACCESSORY_WORD.test(p.normalize('NFC'))
      ) {
        sizedSeen = true;
      }
    });
    const namedCase = parts
      .map((part, i) => ({ part: part.normalize('NFC'), i }))
      .filter(({ i }) => i % 2 === 0 && !afterSizedPipe[i])
      .map(({ part }) => part)
      .filter(
        part =>
          !WATCH_BAND_WORD.test(part) &&
          !CASE_ACCESSORY_WORD.test(part) &&
          [...part.matchAll(new RegExp(WATCH_SIZE, 'gi'))].length === 1
      )
      .map(part => {
        const m = part.match(NAMED_CASE_SIZE);
        return m?.[1] ?? m?.[2];
      })
      .filter(Boolean);
    if (namedCase.length === 1 && namedCase[0]) return `${namedCase[0]}mm`;
    const caseSize = outside.join(' ').match(WATCH_SIZE)?.[1];
    if (caseSize) return `${caseSize}mm`;
    const bandSize = own.match(WATCH_SIZE)?.[1];
    const sizes = new Set([...scope.matchAll(new RegExp(WATCH_SIZE, 'gi'))].map(m => m[1]));
    return withBand && bandSize && sizes.size === 1 ? `${bandSize}mm` : '';
  }
  const [marked, bare] = APPLE_SIZE_PATTERNS[family]!;
  const size = (own.match(marked) ?? own.match(bare))?.[1];
  return size ? size.replace(',', '.') : '';
}

/** Trims leading and trailing `-` characters in linear time without regex backtracking. */
export function trimOuterDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 45) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === 45) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/** Trims trailing `-` characters in linear time without regex backtracking. */
export function trimTrailingDashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 45) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/** Normalizes arbitrary text into a URL-safe slug capped at 200 characters. */
export function slugify(text: string): string {
  const normalized = trimOuterDashes(
    String(text ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/đ/g, 'd')
      // "Pro+" / "S24+" are Plus models: keep them apart from the base model's
      // key and slug, and give "S24+" the same key as "S24 Plus" (DOS/Rate#597).
      // Only a "+" that ends a model word counts; "A55 + Tặng" and "8+256GB" keep
      // their old keys.
      .replace(/(?<=[a-z0-9])\+(?![a-z0-9])/g, ' plus ')
      .trim()
      .replace(/\s+/g, '-')
      .replace(/[^\w-]+/g, '')
      .replace(/--+/g, '-')
  );
  return trimTrailingDashes(normalized.slice(0, 200));
}

/** Standard retail TV diagonal sizes (inches) used to validate TV model-code extraction. */
export const STANDARD_TV_SCREEN_SIZES: ReadonlySet<number> = new Set([
  24, 32, 40, 42, 43, 48, 50, 55, 58, 60, 65, 70, 75, 77, 83, 85, 86, 98, 100, 110, 115,
]);

const TV_MODEL_CODE_PATTERNS: ReadonlyArray<RegExp> = [
  // Leading digits + letters + digit (e.g. 55M77H, 55UT8050PSB, 32S3U, 70C9),
  // excluding area/volume tokens like 32m2 or 40m3.
  /^(\d{2,3})(?!m[23]$)[A-Z]{1,5}\d[A-Z0-9-]*$/i,
  // Leading digits + panel tech (e.g. 55OLED, 65QLED, 65QNED).
  /^(\d{2,3})(?:OLED|QLED|QNED)$/i,
  // Samsung TV prefixes: QA65QN70H, UA43DU7000, QE55Q60D, UE50..., UN65..., HG50..., LH55..., BE55...
  /^(?:Q[AE]|U[AE]|UN|HG|LH|BE)(\d{2,3})[A-Z][A-Z0-9-]*$/i,
  // Samsung QN* full model codes (require trailing digit so series codes like QN70H/QN85D do not match).
  /^QN(\d{2,3})[A-Z][A-Z-]*\d[A-Z0-9-]*$/i,
  // Sony TV prefixes: KD-75X85L, XR-65A80L, KDL-32W600D, K-55XR70, XRM-65X90L.
  /^(?:KDL|XRM|KD|XR|K)-?(\d{2,3})[A-Z][A-Z-]*\d[A-Z0-9-]*$/i,
  // Sharp Aquos TV prefixes: 2T-C32BD1X, 4T-C50DK1X, LC-32LE280X.
  /^(?:[24]T-C|LC-)(\d{2,3})[A-Z][A-Z0-9-]*$/i,
  // Panasonic TV prefixes: TH-55MX650V, TV-55W80AEZ.
  /^(?:TH|TV)-?(\d{2,3})[A-Z][A-Z0-9-]*$/i,
  // Aqua TV prefixes: AQT43K800UG, LE32AQT6600G.
  /^(?:AQT|LE)(\d{2,3})[A-Z][A-Z0-9-]*$/i,
  // LG / panel-prefixed codes: OLED55C4PSA, QLED65..., QNED55...
  /^(?:OLED|QLED|QNED)(\d{2,3})[A-Z][A-Z0-9-]*$/i,
  // Xiaomi TV codes: L32M8-P2SEA, L43M8-A2SEA, L55MA-SPL, L75M6-ESG.
  /^L(\d{2,3})(?:M\d|MA|S\d|P\d|E\d)[A-Z0-9-]*$/i,
];

const TV_PANEL_TECH_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])neo[\s-]*qled(?![\p{L}\d])/iu, 'Neo QLED'],
  [/(?<![\p{L}\d])(?:qd[\s-]*)?mini[\s-]*led(?![\p{L}\d])/iu, 'Mini LED'],
  [/(?<![\p{L}\d])qd[\s-]*oled(?![\p{L}\d])/iu, 'QD-OLED'],
  [/(?:(?<![\p{L}\d])|(?<=\b\d{2,3}))oled(?=(?:\d{2,3}[a-z])|(?![\p{L}\d]))/iu, 'OLED'],
  [/(?:(?<![\p{L}\d])|(?<=\b\d{2,3}))qled(?=(?:\d{2,3}[a-z])|(?![\p{L}\d]))/iu, 'QLED'],
  [/(?:(?<![\p{L}\d])|(?<=\b\d{2,3}))qned(?=(?:\d{2,3}[a-z])|(?![\p{L}\d]))/iu, 'QNED'],
  [/(?<![\p{L}\d])nano[\s-]*cell(?![\p{L}\d])/iu, 'NanoCell'],
  [/(?<![\p{L}\d])crystal[\s-]*uhd(?![\p{L}\d])/iu, 'Crystal UHD'],
  [/(?<![\p{L}\d])led(?![\p{L}\d])/iu, 'LED'],
];

const TV_RESOLUTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:8k|4320p)(?![\p{L}\d])/iu, '8K'],
  [/(?<![\p{L}\d])(?:4k|uhd|ultra[\s-]*hd|2160p)(?![\p{L}\d])/iu, '4K'],
  [/(?<![\p{L}\d])(?:full[\s-]*hd|fhd|1080p)(?![\p{L}\d])/iu, 'Full HD'],
  [/(?<![\p{L}\d])(?:hd|720p)(?![\p{L}\d])/iu, 'HD'],
];

const MAX_HARDWARE_EXTRACTION_TITLE_LEN = 256;

const MONITOR_PANEL_TECH_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])qd[\s-]{0,2}oled(?![\p{L}\d])/iu, 'QD-OLED'],
  [/(?<![\p{L}\d])w[\s-]{0,2}oled(?![\p{L}\d])/iu, 'WOLED'],
  [/(?<![\p{L}\d])(?:qd[\s-]{0,2})?mini[\s-]{0,2}led(?![\p{L}\d])/iu, 'Mini LED'],
  [/(?<![\p{L}\d])oled(?![\p{L}\d])/iu, 'OLED'],
  [/(?<![\p{L}\d])qled(?![\p{L}\d])/iu, 'QLED'],
  [/(?<![\p{L}\d])(?:ah[\s-]{0,2})?ips(?![\p{L}\d])/iu, 'IPS'],
  [/(?<![\p{L}\d])va(?![\p{L}\d])/iu, 'VA'],
  [/(?<![\p{L}\d])tn(?![\p{L}\d])/iu, 'TN'],
];

const MONITOR_RESOLUTION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:8k|4320p)(?![\p{L}\d])/iu, '8K'],
  [/(?<![\p{L}\d])(?:wuhd|5k2k|5120\s{0,2}[x×]\s{0,2}2160)(?![\p{L}\d])/iu, 'WUHD'],
  [/(?<![\p{L}\d])6k(?![\p{L}\d])/iu, '6K'],
  [/(?<![\p{L}\d])(?:5k|5120\s{0,2}[x×]\s{0,2}2880)(?![\p{L}\d])/iu, '5K'],
  [
    /(?<![\p{L}\d])(?:4k|uhd|ultra[\s-]{0,2}hd|2160p|3840\s{0,2}[x×]\s{0,2}2160)(?![\p{L}\d])/iu,
    '4K',
  ],
  [/(?<![\p{L}\d])(?:dqhd|dual[\s-]{0,2}qhd|5120\s{0,2}[x×]\s{0,2}1440)(?![\p{L}\d])/iu, 'DQHD'],
  [/(?<![\p{L}\d])(?:uwqhd|3440\s{0,2}[x×]\s{0,2}1440)(?![\p{L}\d])/iu, 'UWQHD'],
  [/(?<![\p{L}\d])wqhd(?![\p{L}\d])/iu, 'WQHD'],
  [/(?<![\p{L}\d])(?:qhd|1440p|2560\s{0,2}[x×]\s{0,2}1440)(?![\p{L}\d])/iu, 'QHD'],
  [/(?<![\p{L}\d])2k(?![\p{L}\d])/iu, '2K'],
  [
    /(?<![\p{L}\d])(?:full[\s-]{0,2}hd|fhd|1080p|1920\s{0,2}[x×]\s{0,2}1080)(?![\p{L}\d])/iu,
    'Full HD',
  ],
  [/(?<![\p{L}\d])(?:hd|720p)(?![\p{L}\d])/iu, 'HD'],
];

function normalizeHardwareTitle(title: string): string {
  return stripControlChars(title.slice(0, MAX_HARDWARE_EXTRACTION_TITLE_LEN * 4))
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_HARDWARE_EXTRACTION_TITLE_LEN);
}

function prepareMonitorOwnTitle(title: string): string {
  const normalized = normalizeHardwareTitle(title);
  if (!normalized) return '';
  return stripServiceMentions(ownProductPart(stripConsumableGiftClauses(normalized)));
}

function extractMonitorScreenSizeFromOwnTitle(ownTitle: string): number | null {
  const match = ownTitle.match(
    /\b(\d{2}(?:[.,]\d)?)(?:\s{0,2}-\s{0,2}inch(?:es)?(?![\p{L}\d])|\s{0,2}(?:inch(?:es)?(?![\p{L}\d])|in\b|"|''|″))/iu
  );
  if (!match?.[1]) return null;
  const parsed = Number.parseFloat(match[1].replace(',', '.'));
  return Number.isFinite(parsed) && parsed >= 13 && parsed <= 57 ? parsed : null;
}

function extractMonitorRefreshRateHz(ownTitle: string): number | undefined {
  const withoutAcMains = ownTitle.replace(
    /(?<![\p{L}\d])50\s{0,2}[/-]\s{0,2}60\s{0,2}hz(?![\p{L}\d])/giu,
    ' '
  );
  for (const match of withoutAcMains.matchAll(/(?<![\p{L}\d])(\d{2,4})\s{0,2}hz(?![\p{L}\d])/giu)) {
    const hz = Number.parseInt(match[1]!, 10);
    if (Number.isFinite(hz) && hz >= 60 && hz <= 1000) {
      return hz;
    }
  }
  return undefined;
}

function extractMonitorDisplaySpecs(
  title: string,
  screenSize: number | null
): {
  display?: NonNullable<ProductSpecifications['display']>;
  keySpecScreen?: string;
} {
  const ownTitle = prepareMonitorOwnTitle(title);
  const type = ownTitle ? matchFirstRule(ownTitle, MONITOR_PANEL_TECH_RULES) : undefined;
  const resolution = ownTitle ? matchFirstRule(ownTitle, MONITOR_RESOLUTION_RULES) : undefined;
  const refreshRateHz = ownTitle ? extractMonitorRefreshRateHz(ownTitle) : undefined;
  const display: NonNullable<ProductSpecifications['display']> = {
    ...(screenSize !== null ? { size_inch: screenSize } : {}),
    ...(type ? { type } : {}),
    ...(resolution ? { resolution } : {}),
    ...(refreshRateHz !== undefined ? { refresh_rate_hz: refreshRateHz } : {}),
  };
  const keySpecScreen =
    [
      screenSize !== null ? `${screenSize}"` : undefined,
      resolution,
      type,
      refreshRateHz !== undefined ? `${refreshRateHz}Hz` : undefined,
    ]
      .filter(Boolean)
      .join(' ') || undefined;
  return {
    ...(Object.keys(display).length > 0 ? { display } : {}),
    ...(keySpecScreen ? { keySpecScreen } : {}),
  };
}

/**
 * Rewrites camera kit-lens bundle separators ("+ Lens Kit 18-135mm", "+ 24-70mm",
 * "Kit Lens 18-45mm") to canonical "Kit ..." before `ownProductPart` so kit combos are
 * not truncated at `+` like free gifts while still keeping genuine gifts cut cleanly.
 */
function normalizeCameraKitPrefix(title: string): string {
  return title
    .normalize('NFC')
    .replace(
      /(?:\s*\+\s*|\s+kèm\s+)(?:(?:lens|ống\s*kính)\s+kit|kit\s+(?:lens|ống\s*kính)|lens|ống\s*kính|kit)(?=\s|$)/giu,
      ' Kit'
    )
    .replace(
      /\s*\+\s*(?=(?:[a-z]{1,4}(?:-[a-z0-9]{1,3})?\s+)?\d{1,3}(?:-\d{1,3})?\s*mm(?![\p{L}\d]))/giu,
      ' Kit '
    )
    .replace(
      /(?<![\p{L}\d])(?:(?:lens|ống\s*kính)\s+kit|kit\s+(?:lens|ống\s*kính))(?![\p{L}\d])/giu,
      'Kit'
    )
    .replace(/ {2,}/g, ' ')
    .trim();
}

const FRIDGE_STYLE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])side[\s-]*by[\s-]*side(?![\p{L}\d])/iu, 'side_by_side'],
  [/(?<![\p{L}\d])french[\s-]*door(?![\p{L}\d])/iu, 'french_door'],
  [/(?<![\p{L}\d])(?:multi[\s-]*door|multidoor|nhi[eề]u\s*c[uử]a)(?![\p{L}\d])/iu, 'multi_door'],
  [
    /(?<![\p{L}\d])(?:bottom[\s-]*freezer|ng[aă]n\s*[đd][aá]\s*d[uư][oớ]i)(?![\p{L}\d])/iu,
    'bottom_freezer',
  ],
  [/(?<![\p{L}\d])(?:top[\s-]*freezer|ng[aă]n\s*[đd][aá]\s*tr[eê]n)(?![\p{L}\d])/iu, 'top_freezer'],
  [/(?<![\p{L}\d])mini(?![\p{L}\d])/iu, 'mini'],
];

const WASHER_DRUM_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:m[aá]y\s*gi[aặ]t\s*s[aấ]y|gi[aặ]t\s*s[aấ]y|washer[\s-]*dryer)(?![\p{L}\d])/iu,
    'washer_dryer',
  ],
  [/(?<![\p{L}\d])mini(?![\p{L}\d])/iu, 'mini'],
  [
    /(?<![\p{L}\d])(?:c[uử]a\s*(?:tr[uư][oớ]c|ngang)|l[oồ]ng\s*ngang|front[\s-]*load)(?![\p{L}\d])/iu,
    'front_load',
  ],
  [
    /(?<![\p{L}\d])(?:c[uử]a\s*tr[eê]n|l[oồ]ng\s*[đd][uứ]ng|top[\s-]*load)(?![\p{L}\d])/iu,
    'top_load',
  ],
];

function matchFirstRule(
  text: string,
  rules: ReadonlyArray<readonly [RegExp, string]>
): string | undefined {
  for (const [pattern, value] of rules) {
    if (pattern.test(text)) return value;
  }
  return undefined;
}

function parseBoundedNumber(raw: string | undefined, min: number, max: number): number | undefined {
  if (!raw) return undefined;
  const val = Number.parseFloat(raw.replace(',', '.'));
  return Number.isFinite(val) && val >= min && val <= max ? val : undefined;
}

function extractInverterFlag(ownTitle: string): boolean | undefined {
  if (
    /(?<![\p{L}\d])(?:non[\s-]*(?:inverter|bi[eế]n\s*t[aầ]n)|kh[oô]ng\s+(?:c[oó]\s+|d[uù]ng\s+|trang\s+b[iị]\s+)?(?:inverter|bi[eế]n\s*t[aầ]n))(?![\p{L}\d])/iu.test(
      ownTitle
    )
  ) {
    return false;
  }
  if (/(?<![\p{L}\d])(?:inverter|bi[eế]n\s*t[aầ]n)(?![\p{L}\d])/iu.test(ownTitle)) {
    return true;
  }
  return undefined;
}

const LEADING_TOKEN_PUNCTUATION = new Set([',', ';', '(', ')', '[', ']', '【', '】']);
const TRAILING_TOKEN_PUNCTUATION = new Set([',', ';', '(', ')', '[', ']', '【', '】', '.']);

function trimModelTokenPunctuation(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && LEADING_TOKEN_PUNCTUATION.has(token[start]!)) {
    start += 1;
  }
  while (end > start && TRAILING_TOKEN_PUNCTUATION.has(token[end - 1]!)) {
    end -= 1;
  }
  return token.slice(start, end);
}

/**
 * Extracts TV diagonal size (inches) from a model code token, strictly validated
 * against `STANDARD_TV_SCREEN_SIZES` to prevent false positives on series numbers.
 */
export function extractTvScreenSizeFromModelCode(title: string): number | null {
  const own = ownProductPart(title).normalize('NFC');
  for (const rawTok of own.split(/\s+/)) {
    const cleanTok = trimModelTokenPunctuation(rawTok);
    if (!cleanTok) continue;
    for (const part of cleanTok.split('/')) {
      if (part.length < 4) continue;
      for (const pattern of TV_MODEL_CODE_PATTERNS) {
        const m = part.match(pattern);
        if (!m?.[1]) continue;
        const candidate = Number.parseInt(m[1], 10);
        if (STANDARD_TV_SCREEN_SIZES.has(candidate)) {
          return candidate;
        }
      }
    }
  }
  return null;
}

/**
 * Extracts structured Wave E1 `custom_fields` from a product's own title segment
 * across `tvs`, `air-conditioners`, `refrigerators`, `washing-machines`, and `air-purifiers`.
 */
export function extractWaveE1CustomFields(
  categorySlug: CanonicalCategorySlug,
  title: string,
  tvScreenSize: number | null = null
): CustomFields | undefined {
  if (!WAVE_E1_CATEGORY_SLUGS.has(categorySlug)) return undefined;
  const ownTitle = stripServiceMentions(ownProductPart(title).normalize('NFC'));
  const fields: CustomFields = {};

  if (categorySlug === 'tvs') {
    const panelTech = matchFirstRule(ownTitle, TV_PANEL_TECH_RULES);
    if (panelTech) fields.panel_tech = panelTech;
    const resolution = matchFirstRule(ownTitle, TV_RESOLUTION_RULES);
    if (resolution) fields.resolution = resolution;
    if (tvScreenSize !== null && Number.isFinite(tvScreenSize)) {
      fields.screen_size_inch = tvScreenSize;
    }
  } else if (categorySlug === 'air-conditioners') {
    const inverter = extractInverterFlag(ownTitle);
    if (inverter !== undefined) fields.inverter = inverter;
    if (/(?<![\p{L}\d])(?:2|hai)[\s-]*(?:chi[eề]u|way)(?![\p{L}\d])/iu.test(ownTitle)) {
      fields.cooling_ways = 2;
    } else if (/(?<![\p{L}\d])(?:1|m[oộ]t)[\s-]*(?:chi[eề]u|way)(?![\p{L}\d])/iu.test(ownTitle)) {
      fields.cooling_ways = 1;
    }
    const hpMatch = ownTitle.match(
      /(?<![\p{L}\d])(\d+(?:[.,]\d+)?)\s*(?:hp|ng[uự]a)(?![\p{L}\d])/iu
    );
    const hpRating = parseBoundedNumber(hpMatch?.[1], 0.5, 10);
    if (hpRating !== undefined) fields.hp_rating = hpRating;
    const btuMatch = ownTitle.match(
      /(?<![\p{L}\d])(\d{1,3}(?:[.,]\d{3})+|\d{4,6})\s*btu(?:\/h)?(?![\p{L}\d])/iu
    );
    if (btuMatch?.[1]) {
      const btu = Number.parseInt(btuMatch[1].replace(/[.,]/g, ''), 10);
      if (Number.isFinite(btu) && btu >= 3000 && btu <= 100000) {
        fields.btu = btu;
      }
    }
  } else if (categorySlug === 'refrigerators') {
    const inverter = extractInverterFlag(ownTitle);
    if (inverter !== undefined) fields.inverter = inverter;
    const capMatch = ownTitle.match(
      /(?<![\p{L}\d])(\d{2,4}(?:[.,]\d+)?)\s*(?:l[ií]t|liters?|litres?|l)(?![\p{L}\d])/iu
    );
    const capacityLiters = parseBoundedNumber(capMatch?.[1], 20, 1500);
    if (capacityLiters !== undefined) fields.capacity_liters = capacityLiters;
    const fridgeStyle = matchFirstRule(ownTitle, FRIDGE_STYLE_RULES);
    if (fridgeStyle) fields.fridge_style = fridgeStyle;
  } else if (categorySlug === 'washing-machines') {
    const inverter = extractInverterFlag(ownTitle);
    if (inverter !== undefined) fields.inverter = inverter;
    const drumType = matchFirstRule(ownTitle, WASHER_DRUM_TYPE_RULES);
    if (drumType) fields.drum_type = drumType;
    const kgMatch = ownTitle.match(
      /(?<![\p{L}\d])(\d{1,2}(?:[.,]\d+)?)\s*(?:\/\s*\d{1,2}(?:[.,]\d+)?\s*)?kg(?![\p{L}\d])/iu
    );
    const capacityKg = parseBoundedNumber(kgMatch?.[1], 1, 30);
    if (capacityKg !== undefined) fields.capacity_kg = capacityKg;
  } else if (categorySlug === 'air-purifiers') {
    const coverageMatch = ownTitle.match(
      /(?<![\p{L}\d])(?:\d+(?:[.,]\d+)?\s*[-\u2013~]\s*)?(\d{1,3}(?:[.,]\d+)?)\s*m\s*[2²](?![\p{L}\d])/iu
    );
    const coverageM2 = parseBoundedNumber(coverageMatch?.[1], 5, 300);
    if (coverageM2 !== undefined) fields.coverage_m2 = coverageM2;
    const explicitCadrMatch = ownTitle.match(
      /(?<![\p{L}\d])(\d{2,4}(?:[.,]\d+)?)\s*m\s*[3³]\s*\/\s*(?:h|hr|hrs|gi[oờ])(?![\p{L}\d])/iu
    );
    let cadrRaw = explicitCadrMatch?.[1];
    if (!cadrRaw) {
      const bareCadrMatch = ownTitle.match(
        /(?<![\p{L}\d])cadr\s*[:-]?\s*(\d{2,4}(?:[.,]\d+)?)(?![\p{L}\d])/iu
      );
      if (bareCadrMatch?.[1]) {
        const trailing = ownTitle.slice((bareCadrMatch.index ?? 0) + bareCadrMatch[0].length);
        const hasIncompatibleUnit =
          /^\s*(?:cfm|ft\s*[3³]\s*\/\s*m(?:in)?|m\s*[3³]\s*\/\s*(?:min|ph[uú]t|m|s|sec)|l\s*\/\s*(?:min|ph[uú]t|s|h)|[\p{L}\d²³]+\s*\/\s*[\p{L}\d]+|(?:w|db|dba|hz|v|kg|g|ml|l|mm|cm|m[2²3³]?)(?![\p{L}\d]))/iu.test(
            trailing
          );
        if (!hasIncompatibleUnit) {
          cadrRaw = bareCadrMatch[1];
        }
      }
    }
    const cadrM3h = parseBoundedNumber(cadrRaw, 20, 3000);
    if (cadrM3h !== undefined) fields.cadr_m3h = cadrM3h;
    const hepaGradeMatch = ownTitle.match(
      /(?<![\p{L}\d])(?:true[\s-]*)?hepa[\s-]*([HEU]\d{2})(?![\p{L}\d])/iu
    );
    const hepaNumericMatch = !hepaGradeMatch
      ? ownTitle.match(/(?<![\p{L}\d])(?:true[\s-]*)?hepa[\s-]*(1[0-4])(?![\p{L}\d])/iu)
      : null;
    const standaloneGradeMatch =
      !hepaGradeMatch && !hepaNumericMatch
        ? ownTitle.match(/(?<![\p{L}\d])(H1[0-4])(?![\p{L}\d])/iu)
        : null;
    if (hepaGradeMatch?.[1]) {
      fields.hepa_grade = hepaGradeMatch[1].toUpperCase();
    } else if (hepaNumericMatch?.[1]) {
      fields.hepa_grade = `H${hepaNumericMatch[1]}`;
    } else if (standaloneGradeMatch?.[1]) {
      fields.hepa_grade = standaloneGradeMatch[1].toUpperCase();
    } else if (/(?<![\p{L}\d])true[\s-]*hepa(?![\p{L}\d])/iu.test(ownTitle)) {
      fields.hepa_grade = 'True HEPA';
    } else if (/(?<![\p{L}\d])hepa(?![\p{L}\d])/iu.test(ownTitle)) {
      fields.hepa_grade = 'HEPA';
    }
  }

  return Object.keys(fields).length > 0 ? fields : undefined;
}

export type ServiceCustomFieldValue = string | number | boolean;
export type ServiceCustomFields = Record<string, ServiceCustomFieldValue>;

const CREDIT_CARD_NETWORK_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])visa(?![\p{L}\d])/iu, 'Visa'],
  [/(?<![\p{L}\d])master\s{0,2}card(?![\p{L}\d])/iu, 'Mastercard'],
  [/(?<![\p{L}\d])jcb(?![\p{L}\d])/iu, 'JCB'],
  [/(?<![\p{L}\d])(?:amex|american\s{1,2}express)(?![\p{L}\d])/iu, 'Amex'],
  [/(?<![\p{L}\d])napas(?![\p{L}\d])/iu, 'NAPAS'],
];

const CREDIT_CARD_TIER_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])infinite(?![\p{L}\d])/iu, 'Infinite'],
  [/(?<![\p{L}\d])signature(?![\p{L}\d])/iu, 'Signature'],
  [/(?<![\p{L}\d])world(?![\p{L}\d])/iu, 'World'],
  [/(?<![\p{L}\d])platinum(?![\p{L}\d])/iu, 'Platinum'],
  [/(?<![\p{L}\d])titanium(?![\p{L}\d])/iu, 'Titanium'],
  [/(?<![\p{L}\d])(?:gold|h[aạ]ng\s{1,2}v[aà]ng)(?![\p{L}\d])/iu, 'Gold'],
  [/(?<![\p{L}\d])(?:classic|h[aạ]ng\s{1,2}chu[aẩ]n)(?![\p{L}\d])/iu, 'Classic'],
];

const VPS_STORAGE_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])nvme(?![\p{L}\d])/iu, 'NVMe'],
  [/(?<![\p{L}\d])ssd(?![\p{L}\d])/iu, 'SSD'],
  [/(?<![\p{L}\d])hdd(?![\p{L}\d])/iu, 'HDD'],
];

const VPS_VIRTUALIZATION_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])kvm(?![\p{L}\d])/iu, 'KVM'],
  [/(?<![\p{L}\d])vmware(?![\p{L}\d])/iu, 'VMware'],
  [/(?<![\p{L}\d])openvz(?![\p{L}\d])/iu, 'OpenVZ'],
  [/(?<![\p{L}\d])lxc(?![\p{L}\d])/iu, 'LXC'],
];

const MAX_SERVICE_EXTRACTION_TITLE_LEN = 1000;
const MAX_ANNUAL_FEE_VND = 50_000_000;
const MIN_NONZERO_ANNUAL_FEE_WITH_UNIT_VND = 1_000;
const MIN_NONZERO_ANNUAL_FEE_BARE_VND = 10_000;
const GROUPED_THOUSANDS_RE = /^\d{1,3}(?:[.,]\d{3})+$/;

function parseServiceVndFeeAmount(
  rawNumber: string,
  rawUnit: string | undefined
): number | undefined {
  const unit = rawUnit ? rawUnit.trim().toLowerCase() : '';
  const cleaned = rawNumber.trim();
  if (!cleaned) return undefined;

  let value: number;
  if (unit === 'k') {
    const base = GROUPED_THOUSANDS_RE.test(cleaned)
      ? Number.parseInt(cleaned.replace(/[.,]/g, ''), 10)
      : Number.parseFloat(cleaned.replace(',', '.'));
    value = Math.round(base * 1_000);
  } else if (unit === 'tr' || unit === 'triệu' || unit === 'trieu') {
    const base = GROUPED_THOUSANDS_RE.test(cleaned)
      ? Number.parseInt(cleaned.replace(/[.,]/g, ''), 10)
      : Number.parseFloat(cleaned.replace(',', '.'));
    value = Math.round(base * 1_000_000);
  } else if (GROUPED_THOUSANDS_RE.test(cleaned)) {
    value = Number.parseInt(cleaned.replace(/[.,]/g, ''), 10);
  } else {
    const parsed = Number.parseFloat(cleaned.replace(',', '.'));
    value = Number.isFinite(parsed) ? Math.round(parsed) : Number.NaN;
  }

  if (!Number.isFinite(value) || !Number.isInteger(value)) return undefined;
  if (value === 0) return 0;
  const minNonZero = unit ? MIN_NONZERO_ANNUAL_FEE_WITH_UNIT_VND : MIN_NONZERO_ANNUAL_FEE_BARE_VND;
  return value >= minNonZero && value <= MAX_ANNUAL_FEE_VND ? value : undefined;
}

const FIRST_YEAR_WAIVER_TRAILING_RE =
  /^\s{0,4}(?:cho\s{1,2}|trong\s{1,2}|for\s{1,2}(?:the\s{1,2})?)?(?:n[aă]m\s{1,2}[đd][aầ]u(?:\s{1,2}ti[eê]n)?|first\s{1,2}year|1st\s{1,2}year|year\s{1,2}1)(?![\p{L}\d])/iu;

const SUBSEQUENT_YEAR_FEE_RE =
  /^\s{0,4}(?:[,;/-]\s{0,4})?(?:(?:t[uừ]\s{1,2})?(?:n[aă]m\s{1,2}(?:sau|th[uứ]\s{1,2}2|2)|sau\s{1,2}[đd][oó]|year\s{1,2}2\+?)|thereafter|afterwards|then)\s{0,4}(?:[:=-]|l[aà]|is)?\s{0,4}(\d{1,3}(?:[.,]\d{3})+|\d{1,9}(?:[.,]\d{1,2})?)\s{0,2}(tri[eệ]u|tr|k|vn[dđ]|[dđ])?(?![\p{L}\d])/iu;

function extractSubsequentAnnualFeeVnd(trailingAfterWaiver: string): number | undefined {
  const m = trailingAfterWaiver.match(SUBSEQUENT_YEAR_FEE_RE);
  if (!m?.[1]) return undefined;
  const fee = parseServiceVndFeeAmount(m[1], m[2]);
  return fee !== undefined && fee > 0 ? fee : undefined;
}

function extractCreditCardAnnualFeeVnd(title: string): number | undefined {
  for (const m of title.matchAll(
    /(?<![\p{L}\d])(?:ph[ií]\s{1,2}th[uườ][oờ]ng\s{1,2}ni[eê]n|ptn|annual\s{1,2}fee)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(\d{1,3}(?:[.,]\d{3})+|\d{1,9}(?:[.,]\d{1,2})?)\s{0,2}(tri[eệ]u|tr|k|vn[dđ]|[dđ])?(?![\p{L}\d])/giu
  )) {
    if (!m[1]) continue;
    const fee = parseServiceVndFeeAmount(m[1], m[2]);
    if (fee === undefined) continue;
    if (fee === 0) {
      const end = (m.index ?? 0) + m[0].length;
      const trailing = title.slice(end, end + 120);
      const waiverMatch = trailing.match(FIRST_YEAR_WAIVER_TRAILING_RE);
      if (waiverMatch) {
        const subsequentFee = extractSubsequentAnnualFeeVnd(trailing.slice(waiverMatch[0].length));
        if (subsequentFee !== undefined) return subsequentFee;
        continue;
      }
    }
    return fee;
  }

  const freeLabelMatch = title.match(
    /(?<![\p{L}\d])(?:mi[eễ]n\s{1,2}(?:ph[ií]\s{1,2})?th[uườ][oờ]ng\s{1,2}ni[eê]n|(?:no|zero|free)\s{1,2}annual\s{1,2}fee|(?:ph[ií]\s{1,2}th[uườ][oờ]ng\s{1,2}ni[eê]n|annual\s{1,2}fee)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(?:mi[eễ]n\s{1,2}ph[ií]|free)|0\s{0,2}(?:vn[dđ]|[dđ])\s{1,2}(?:ph[ií]\s{1,2})?th[uườ][oờ]ng\s{1,2}ni[eê]n)(?![\p{L}\d])/iu
  );
  if (freeLabelMatch) {
    const end = (freeLabelMatch.index ?? 0) + freeLabelMatch[0].length;
    const trailing = title.slice(end, end + 120);
    const waiverMatch = trailing.match(FIRST_YEAR_WAIVER_TRAILING_RE);
    if (!waiverMatch) {
      return 0;
    }
    const subsequentFee = extractSubsequentAnnualFeeVnd(trailing.slice(waiverMatch[0].length));
    if (subsequentFee !== undefined) {
      return subsequentFee;
    }
  }

  for (const m of title.matchAll(
    /(?<![\p{L}\d])(\d{1,3}(?:[.,]\d{3})+|\d{1,9}(?:[.,]\d{1,2})?)\s{0,2}(tri[eệ]u|tr|k|vn[dđ]|[dđ])\s{0,2}(?:\/\s{0,2}(?:n[aă]m|year|yr)\s{1,2})?(?:ph[ií]\s{1,2}th[uườ][oờ]ng\s{1,2}ni[eê]n|annual\s{1,2}fee)(?![\p{L}\d])/giu
  )) {
    if (!m[1]) continue;
    const start = m.index ?? 0;
    const prefix = title.slice(Math.max(0, start - 24), start);
    if (
      /(?:t[aặ]ng|ho[aà]n|qu[aà]|voucher|h[aạ]n\s{1,2}m[uứ]c|thu\s{1,2}nh[aậ]p)\s{0,4}$/iu.test(
        prefix
      )
    ) {
      continue;
    }
    const fee = parseServiceVndFeeAmount(m[1], m[2]);
    if (fee === undefined) continue;
    if (fee === 0) {
      const end = start + m[0].length;
      const trailing = title.slice(end, end + 120);
      const waiverMatch = trailing.match(FIRST_YEAR_WAIVER_TRAILING_RE);
      if (waiverMatch) {
        const subsequentFee = extractSubsequentAnnualFeeVnd(trailing.slice(waiverMatch[0].length));
        if (subsequentFee !== undefined) return subsequentFee;
        continue;
      }
    }
    return fee;
  }

  return undefined;
}

function extractCreditCardCustomFields(title: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const cardNetwork = matchFirstRule(title, CREDIT_CARD_NETWORK_RULES);
  if (cardNetwork) fields.card_network = cardNetwork;
  const cardTier = matchFirstRule(title, CREDIT_CARD_TIER_RULES);
  if (cardTier) fields.card_tier = cardTier;
  const annualFeeVnd = extractCreditCardAnnualFeeVnd(title);
  if (annualFeeVnd !== undefined) fields.annual_fee_vnd = annualFeeVnd;

  const cashbackPrefixMatch = title.match(
    /(?<![\p{L}\d])(?:t[yỷ]\s{1,2}l[eệ]\s{1,2})?(?:ho[aà]n(?:\s{1,2}ti[eề]n)?|cash\s{0,2}back)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(?:(?:l[eê]n\s{1,2})?[đd][eế]n\s{1,2}|t[oố]i\s{1,2}[đd]a\s{1,2}|up\s{1,2}to\s{1,2})?(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}%/iu
  );
  const cashbackSuffixMatch = !cashbackPrefixMatch
    ? title.match(
        /(?<![\p{L}\d])(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}%\s{1,2}(?:ho[aà]n\s{1,2}ti[eề]n|cash\s{0,2}back)(?![\p{L}\d])/iu
      )
    : null;
  const cashbackRatePct = parseBoundedNumber(
    cashbackPrefixMatch?.[1] ?? cashbackSuffixMatch?.[1],
    0.01,
    50
  );
  if (cashbackRatePct !== undefined) fields.cashback_rate_pct = cashbackRatePct;

  return fields;
}

function extractBankSavingsCustomFields(title: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};

  if (
    /(?<![\p{L}\d])(?:kh[oô]ng\s{1,2}k[yỳ]\s{1,2}h[aạ]n|non[\s-]+term|no[\s-]+term)(?![\p{L}\d])/iu.test(
      title
    )
  ) {
    fields.tenor_label = 'Không kỳ hạn';
  } else {
    const monthsMatch = title.match(
      /(?<![\p{L}\d.,%/])(\d{1,3})\s{0,2}(?:th[aá]ng|months?)(?![\p{L}\d])/iu
    );
    const yearsMatch = !monthsMatch
      ? title.match(/(?<![\p{L}\d.,%/])(\d{1,2})\s{0,2}(?:n[aă]m|years?|yr)(?![\p{L}\d])/iu)
      : null;
    const shortMonthMatch =
      !monthsMatch && !yearsMatch
        ? title.match(/(?<![\p{L}\d.,%/])(\d{1,2})\s{0,2}(?:m|t)(?![\p{L}\d])/iu)
        : null;

    let tenorMonths: number | undefined;
    if (monthsMatch?.[1]) {
      const n = Number.parseInt(monthsMatch[1], 10);
      if (Number.isInteger(n) && n >= 1 && n <= 120) tenorMonths = n;
    } else if (yearsMatch?.[1]) {
      const n = Number.parseInt(yearsMatch[1], 10);
      if (Number.isInteger(n) && n >= 1 && n <= 10) tenorMonths = n * 12;
    } else if (shortMonthMatch?.[1]) {
      const prefix = title.slice(
        Math.max(0, (shortMonthMatch.index ?? 0) - 20),
        shortMonthMatch.index ?? 0
      );
      if (!/(?:t[uừ]|t[oố]i\s{1,2}thi[eể]u|h[aạ]n\s{1,2}m[uứ]c|t[aặ]ng)\s{0,4}$/iu.test(prefix)) {
        const n = Number.parseInt(shortMonthMatch[1], 10);
        if (Number.isInteger(n) && n >= 1 && n <= 60) tenorMonths = n;
      }
    }

    if (tenorMonths !== undefined) {
      fields.tenor_months = tenorMonths;
      fields.tenor_label = `${tenorMonths} tháng`;
    } else {
      const weeksMatch = title.match(
        /(?<![\p{L}\d.,%/])(\d{1,2})\s{0,2}(?:tu[aầ]n|weeks?)(?![\p{L}\d])/iu
      );
      const daysMatch = !weeksMatch
        ? title.match(/(?<![\p{L}\d.,%/])(\d{1,3})\s{0,2}(?:ng[aà]y|days?)(?![\p{L}\d])/iu)
        : null;
      if (weeksMatch?.[1]) {
        const n = Number.parseInt(weeksMatch[1], 10);
        if (Number.isInteger(n) && n >= 1 && n <= 52) fields.tenor_label = `${n} tuần`;
      } else if (daysMatch?.[1]) {
        const n = Number.parseInt(daysMatch[1], 10);
        if (Number.isInteger(n) && n >= 1 && n <= 365) fields.tenor_label = `${n} ngày`;
      }
    }
  }

  const labeledRateMatch = title.match(
    /(?<![\p{L}\d])(?:l[aã]i\s{1,2}su[aấ]t(?:\s{1,2}ti[eế]t\s{1,2}ki[eệ]m)?|interest\s{1,2}rate|rate)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(?:[đd][eế]n\s{1,2}|t[oố]i\s{1,2}[đd]a\s{1,2}|up\s{1,2}to\s{1,2})?(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}%/iu
  );
  const unlabeledRateMatch = !labeledRateMatch
    ? title.match(/(?<![\p{L}\d])(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}%/iu)
    : null;
  const interestRatePct = parseBoundedNumber(
    labeledRateMatch?.[1] ?? unlabeledRateMatch?.[1],
    0.01,
    30
  );
  if (interestRatePct !== undefined) fields.interest_rate_pct = interestRatePct;

  const isOnline = /(?<![\p{L}\d])(?:online|tr[uự]c\s{1,2}tuy[eế]n|e-?banking)(?![\p{L}\d])/iu.test(
    title
  );
  const isCounter =
    /(?<![\p{L}\d])(?:t[aạ]i\s{1,2}qu[aầ]y|over[\s-]+the[\s-]+counter|counter)(?![\p{L}\d])/iu.test(
      title
    );
  if (isOnline && !isCounter) fields.account_type = 'online';
  else if (isCounter && !isOnline) fields.account_type = 'counter';

  return fields;
}

function spansOverlap(
  aStart: number,
  aEnd: number,
  consumed: ReadonlyArray<readonly [number, number]>
): boolean {
  return consumed.some(([bStart, bEnd]) => aStart < bEnd && bStart < aEnd);
}

function parseCapacityToGb(rawNum: string, unitRaw: string): number | undefined {
  const val = Number.parseFloat(rawNum.replace(',', '.'));
  if (!Number.isFinite(val) || val <= 0) return undefined;
  const unit = unitRaw.toLowerCase();
  if (unit === 'tb') return Math.round(val * 1024 * 1000) / 1000;
  if (unit === 'mb') return Math.round((val / 1024) * 1000) / 1000;
  return val;
}

function extractVpsHostingCustomFields(title: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const consumedSpans: Array<[number, number]> = [];

  const vcpuMatch = title.match(
    /(?<![\p{L}\d])(\d{1,3})\s{0,2}(?:vcpu|cores?|cpu|nh[aâ]n)(?![\p{L}\d])/iu
  );
  if (vcpuMatch?.[1]) {
    const vcpu = Number.parseInt(vcpuMatch[1], 10);
    if (Number.isInteger(vcpu) && vcpu >= 1 && vcpu <= 256) {
      fields.vcpu = vcpu;
    }
  }

  const storageType = matchFirstRule(title, VPS_STORAGE_TYPE_RULES);
  if (storageType) fields.storage_type = storageType;

  const virtualization = matchFirstRule(title, VPS_VIRTUALIZATION_RULES);
  if (virtualization) fields.virtualization = virtualization;

  const bwAfterLabel = title.match(
    /(?<![\p{L}\d])(?:b[aă]ng\s{1,2}th[oô]ng|bandwidth|transfer|traffic|l[uư]u\s{1,2}l[uượ]ng)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(tb|gb)(?![\p{L}\d])/iu
  );
  const bwBeforeLabel = !bwAfterLabel
    ? title.match(
        /(?<![\p{L}\d])(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(tb|gb)\s{1,2}(?:b[aă]ng\s{1,2}th[oô]ng|bandwidth|transfer|traffic)(?![\p{L}\d])/iu
      )
    : null;
  const bwMatch = bwAfterLabel ?? bwBeforeLabel;
  if (bwMatch?.[1] && bwMatch[2]) {
    const rawVal = parseBoundedNumber(bwMatch[1], 0.01, 100_000);
    if (rawVal !== undefined) {
      const tb =
        bwMatch[2].toLowerCase() === 'gb' ? Math.round((rawVal / 1024) * 1000) / 1000 : rawVal;
      if (tb > 0 && tb <= 10_000) {
        fields.bandwidth_tb = tb;
        const start = bwMatch.index ?? 0;
        consumedSpans.push([start, start + bwMatch[0].length]);
      }
    }
  }

  if (/(?<![\p{L}\d])unmetered(?![\p{L}\d])/iu.test(title)) {
    fields.bandwidth = 'unmetered';
  } else if (
    /(?<![\p{L}\d])(?:unlimited|kh[oô]ng\s{1,2}gi[oớ]i\s{1,2}h[aạ]n)(?![\p{L}\d])(?!\s{1,2}(?:domains?|t[eê]n\s{1,2}mi[eề]n|websites?|sites?|emails?|databases?|accounts?)(?![\p{L}\d]))/iu.test(
      title
    )
  ) {
    fields.bandwidth = 'unlimited';
  }

  const ramBeforeMatch = title.match(
    /(?<![\p{L}\d])(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(gb|mb)\s{1,2}(?:ram|ddr[345]?|ecc)(?![\p{L}\d])/iu
  );
  const ramAfterMatch = !ramBeforeMatch
    ? title.match(
        /(?<![\p{L}\d])ram(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(gb|mb)(?![\p{L}\d])/iu
      )
    : null;
  const ramMatch = ramBeforeMatch ?? ramAfterMatch;
  if (ramMatch?.[1] && ramMatch[2]) {
    const ramGb = parseCapacityToGb(ramMatch[1], ramMatch[2]);
    if (ramGb !== undefined && ramGb >= 0.25 && ramGb <= 2048) {
      fields.ram_gb = ramGb;
      const start = ramMatch.index ?? 0;
      consumedSpans.push([start, start + ramMatch[0].length]);
    }
  }

  const storageBeforeMatch = title.match(
    /(?<![\p{L}\d])(\d{1,5}(?:[.,]\d{1,2})?)\s{0,2}(tb|gb)\s{1,2}(?:nvme|ssd|hdd|storage|disk|[oổ]\s{1,2}c[uứ]ng|dung\s{1,2}l[uượ]ng)(?![\p{L}\d])/iu
  );
  if (storageBeforeMatch?.[1] && storageBeforeMatch[2]) {
    const storageGb = parseCapacityToGb(storageBeforeMatch[1], storageBeforeMatch[2]);
    if (storageGb !== undefined && storageGb >= 1 && storageGb <= 65536) {
      fields.storage_gb = storageGb;
      const start = storageBeforeMatch.index ?? 0;
      consumedSpans.push([start, start + storageBeforeMatch[0].length]);
    }
  } else {
    const storageAfterMatch = title.match(
      /(?<![\p{L}\d])(nvme|ssd|hdd|storage|disk|[oổ]\s{1,2}c[uứ]ng|dung\s{1,2}l[uượ]ng)(\s{0,4}[:=-]\s{0,4}|\s{1,4})(\d{1,5}(?:[.,]\d{1,2})?)\s{0,2}(tb|gb)(?![\p{L}\d])/iu
    );
    if (storageAfterMatch?.[1] && storageAfterMatch[3] && storageAfterMatch[4]) {
      const start = storageAfterMatch.index ?? 0;
      const end = start + storageAfterMatch[0].length;
      const storageGb = parseCapacityToGb(storageAfterMatch[3], storageAfterMatch[4]);
      const isDiskTypePrefix = /^(?:nvme|ssd|hdd)$/i.test(storageAfterMatch[1]);
      const hasExplicitSep = /[:=-]/.test(storageAfterMatch[2] ?? '');
      let deferToRamStorageInference = false;
      if (
        isDiskTypePrefix &&
        !hasExplicitSep &&
        fields.ram_gb === undefined &&
        storageGb !== undefined &&
        storageGb <= 128 &&
        storageAfterMatch[4].toLowerCase() === 'gb'
      ) {
        for (const later of title.matchAll(
          /(?<![\p{L}\d])(\d{1,5}(?:[.,]\d{1,2})?)\s{0,2}(tb|gb)(?![\p{L}\d])/giu
        )) {
          const lStart = later.index ?? 0;
          const lEnd = lStart + later[0].length;
          if (lStart < end || spansOverlap(lStart, lEnd, consumedSpans)) continue;
          const laterGb = parseCapacityToGb(later[1]!, later[2]!);
          if (laterGb !== undefined && laterGb > storageGb) {
            deferToRamStorageInference = true;
            break;
          }
        }
      }
      if (
        !deferToRamStorageInference &&
        storageGb !== undefined &&
        storageGb >= 1 &&
        storageGb <= 65536
      ) {
        fields.storage_gb = storageGb;
        consumedSpans.push([start, end]);
      }
    }
  }

  const unlabeledCapacities: Array<{ gb: number; isTb: boolean }> = [];
  for (const m of title.matchAll(
    /(?<![\p{L}\d])(\d{1,5}(?:[.,]\d{1,2})?)\s{0,2}(tb|gb)(?![\p{L}\d])/giu
  )) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (spansOverlap(start, end, consumedSpans)) continue;
    const gb = parseCapacityToGb(m[1]!, m[2]!);
    if (gb !== undefined && gb >= 0.25 && gb <= 65536) {
      unlabeledCapacities.push({ gb, isTb: m[2]!.toLowerCase() === 'tb' });
    }
  }

  if (unlabeledCapacities.length > 0) {
    const isWebHostingOnly =
      /(?<![\p{L}\d])(?:web\s{1,2}hosting|wordpress\s{1,2}hosting|hosting)(?![\p{L}\d])/iu.test(
        title
      ) &&
      !/(?<![\p{L}\d])(?:vps|cloud\s{1,2}server|m[aá]y\s{1,2}ch[uủ]\s{1,2}[aả]o|vcpu|ram)(?![\p{L}\d])/iu.test(
        title
      );

    if (fields.ram_gb === undefined && fields.storage_gb === undefined) {
      if (unlabeledCapacities.length >= 2) {
        const first = unlabeledCapacities[0]!;
        const second = unlabeledCapacities[1]!;
        if (first.gb <= 128) fields.ram_gb = first.gb;
        if (second.gb >= 1) fields.storage_gb = second.gb;
      } else {
        const only = unlabeledCapacities[0]!;
        if (isWebHostingOnly) {
          if (only.gb >= 1) fields.storage_gb = only.gb;
        } else if (only.gb <= 128 && !only.isTb) {
          fields.ram_gb = only.gb;
        }
      }
    } else if (fields.ram_gb !== undefined && fields.storage_gb === undefined) {
      const candidate = unlabeledCapacities.find(
        c => c.isTb || c.gb >= (fields.ram_gb as number) || c.gb >= 10
      );
      if (candidate && candidate.gb >= 1) fields.storage_gb = candidate.gb;
    } else if (fields.storage_gb !== undefined && fields.ram_gb === undefined) {
      const candidate = unlabeledCapacities.find(
        c => !c.isTb && c.gb <= 128 && c.gb < (fields.storage_gb as number)
      );
      if (candidate) fields.ram_gb = candidate.gb;
    }
  }

  return fields;
}

function formatNormalizedDecimal(raw: string): string {
  const num = Number.parseFloat(raw.replace(',', '.'));
  return Number.isFinite(num) ? String(num) : raw.replace(',', '.');
}

function extractInternetTelecomCustomFields(title: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};

  const speedMatch = title.match(
    /(?<![\p{L}\d])(\d{1,5}(?:[.,]\d{1,2})?)\s{0,2}(gbps|gb\/s|mbps|mb\/s|kbps|kb\/s)(?![\p{L}\d])/iu
  );
  if (speedMatch?.[1] && speedMatch[2]) {
    const val = parseBoundedNumber(speedMatch[1], 0.1, 100_000);
    if (val !== undefined) {
      const unitLower = speedMatch[2].toLowerCase();
      const canonicalUnit = unitLower.startsWith('g')
        ? 'Gbps'
        : unitLower.startsWith('m')
          ? 'Mbps'
          : 'Kbps';
      fields.speed = `${formatNormalizedDecimal(speedMatch[1])} ${canonicalUnit}`;
    }
  }

  if (/(?<![\p{L}\d])(?:unmetered\s{1,2}data|data\s{1,2}unmetered)(?![\p{L}\d])/iu.test(title)) {
    fields.data_quota = 'unmetered';
  } else if (
    /(?<![\p{L}\d])(?:unlimited\s{1,2}data|data\s{1,2}(?:unlimited|kh[oô]ng\s{1,2}gi[oớ]i\s{1,2}h[aạ]n)|kh[oô]ng\s{1,2}gi[oớ]i\s{1,2}h[aạ]n\s{1,2}(?:data|l[uư]u\s{1,2}l[uượ]ng))(?![\p{L}\d])/iu.test(
      title
    )
  ) {
    fields.data_quota = 'unlimited';
  } else {
    const quotaPerPeriod = title.match(
      /(?<![\p{L}\d])(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(tb|gb|mb)\s{0,2}\/\s{0,2}(ng[aà]y|days?|th[aá]ng|months?|tu[aầ]n|weeks?)(?![\p{L}\d])/iu
    );
    if (quotaPerPeriod?.[1] && quotaPerPeriod[2] && quotaPerPeriod[3]) {
      const val = parseBoundedNumber(quotaPerPeriod[1], 0.1, 10_000);
      if (val !== undefined) {
        const unit = quotaPerPeriod[2].toUpperCase();
        const pLower = quotaPerPeriod[3].toLowerCase();
        const period =
          pLower.startsWith('ng') || pLower.startsWith('day')
            ? 'ngày'
            : pLower.startsWith('th') || pLower.startsWith('month')
              ? 'tháng'
              : 'tuần';
        fields.data_quota = `${formatNormalizedDecimal(quotaPerPeriod[1])}${unit}/${period}`;
      }
    } else {
      const dataLabeled =
        title.match(
          /(?<![\p{L}\d])data(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(tb|gb|mb)(?![\p{L}\d])/iu
        ) ??
        title.match(
          /(?<![\p{L}\d])(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(tb|gb|mb)\s{1,2}data(?![\p{L}\d])/iu
        );
      if (dataLabeled?.[1] && dataLabeled[2]) {
        const val = parseBoundedNumber(dataLabeled[1], 0.1, 10_000);
        if (val !== undefined) {
          fields.data_quota = `${formatNormalizedDecimal(dataLabeled[1])}${dataLabeled[2].toUpperCase()}`;
        }
      }
    }
  }

  for (const m of title.matchAll(
    /(?<![\p{L}\d.,%/])(\d{1,3})\s{0,2}(th[aá]ng|months?|n[aă]m|years?|yr|ng[aà]y|days?|tu[aầ]n|weeks?|t|m)(?![\p{L}\d])/giu
  )) {
    const start = m.index ?? 0;
    const prefix = title.slice(Math.max(0, start - 24), start);
    if (
      /(?:t[aặ]ng(?:\s{1,2}th[eê]m)?|k[eè]m|mi[eễ]n\s{1,2}ph[ií]|free|\+)\s{0,4}$/iu.test(prefix)
    ) {
      continue;
    }
    const n = Number.parseInt(m[1]!, 10);
    const unitLower = m[2]!.toLowerCase();
    if (unitLower === 'm' || unitLower === 't') {
      if (n >= 1 && n <= 60) {
        fields.duration = `${n} tháng`;
        break;
      }
    } else if (unitLower.startsWith('th') || unitLower.startsWith('month')) {
      if (n >= 1 && n <= 60) {
        fields.duration = `${n} tháng`;
        break;
      }
    } else if (unitLower === 'năm' || unitLower === 'nam' || unitLower.startsWith('y')) {
      if (n >= 1 && n <= 10) {
        fields.duration = `${n * 12} tháng`;
        break;
      }
    } else if (unitLower.startsWith('ng') || unitLower.startsWith('day')) {
      if (n >= 1 && n <= 365) {
        fields.duration = `${n} ngày`;
        break;
      }
    } else if (unitLower.startsWith('tu') || unitLower.startsWith('week')) {
      if (n >= 1 && n <= 52) {
        fields.duration = `${n} tuần`;
        break;
      }
    }
  }

  return fields;
}

const SERVICE_CUSTOM_FIELD_EXTRACTORS: Readonly<
  Record<string, (title: string) => ServiceCustomFields>
> = {
  'credit-cards': extractCreditCardCustomFields,
  'bank-savings': extractBankSavingsCustomFields,
  'vps-hosting': extractVpsHostingCustomFields,
  'internet-telecom': extractInternetTelecomCustomFields,
};

/**
 * Extracts deterministic title-based `custom_fields` for financial and service
 * categories (`credit-cards`, `bank-savings`, `vps-hosting`, `internet-telecom`).
 */
export function extractServiceCustomFields(
  categorySlug: string,
  title: string
): Record<string, string | number | boolean> {
  if (typeof title !== 'string' || typeof categorySlug !== 'string') return {};
  const extractor = Object.hasOwn(SERVICE_CUSTOM_FIELD_EXTRACTORS, categorySlug)
    ? SERVICE_CUSTOM_FIELD_EXTRACTORS[categorySlug]
    : undefined;
  if (!extractor) return {};
  const normalizedTitle = stripControlChars(title)
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SERVICE_EXTRACTION_TITLE_LEN);
  if (!normalizedTitle) return {};
  return extractor(normalizedTitle);
}

const MAX_CONSUMABLE_EXTRACTION_TITLE_LEN = 256;

const CONSUMABLE_GIFT_BRACKET_RE =
  /(?:\(|\[|【)\s{0,2}(?:t[aặ]ng|k[eè]m|qu[aà]|km|khuy[eế]n\s{1,2}m[aã]i|free\s{1,2}gift)[^()[\]【】]{0,120}(?:\)|\]|】)/giu;
const CONSUMABLE_GIFT_TRAILING_RE =
  /(?<![\p{L}\d])(?:t[aặ]ng(?:\s{1,2}k[eè]m)?|qu[aà]\s{1,2}t[aặ]ng|k[eè]m\s{1,2}qu[aà]|free\s{1,2}gift)(?![\p{L}\d])/iu;

function stripConsumableGiftClauses(title: string): string {
  const withoutBrackets = title
    .replace(CONSUMABLE_GIFT_BRACKET_RE, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  const idx = withoutBrackets.search(CONSUMABLE_GIFT_TRAILING_RE);
  if (idx > 0) {
    return withoutBrackets.slice(0, idx).trim();
  }
  return withoutBrackets;
}

const CONSUMABLE_ORIGIN_COUNTRY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:nh[aậ]t\s{1,2}b[aả]n|japan|made\s{1,2}in\s{1,2}(?:japan|jp)|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ]|nh[aậ]p\s{1,2}kh[aẩ]u|c[uủ]a|t[uừ])\s{1,2}nh[aậ]t)(?![\p{L}\d])/iu,
    'Japan',
  ],
  [
    /(?<![\p{L}\d])(?:h[aà]n\s{1,2}qu[oố]c|south\s{1,2}korea|korea|made\s{1,2}in\s{1,2}(?:korea|kr)|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ]|nh[aậ]p\s{1,2}kh[aẩ]u|c[uủ]a|t[uừ])\s{1,2}h[aà]n)(?![\p{L}\d])/iu,
    'South Korea',
  ],
  [
    /(?<![\p{L}\d])(?:france|made\s{1,2}in\s{1,2}(?:france|fr)|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ]|nh[aậ]p\s{1,2}kh[aẩ]u|c[uủ]a|t[uừ])\s{1,2}ph[aá]p)(?![\p{L}\d])/iu,
    'France',
  ],
  [
    /(?<![\p{L}\d])(?:u\.?s\.?a\.?|united\s{1,2}states(?:\s{1,2}of\s{1,2}america)?|hoa\s{1,2}k[yỳ]|made\s{1,2}in\s{1,2}(?:usa|us)|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ]|nh[aậ]p\s{1,2}kh[aẩ]u|c[uủ]a|t[uừ])\s{1,2}m[yỹ])(?![\p{L}\d])/iu,
    'USA',
  ],
  [
    /(?<![\p{L}\d])(?:germany|made\s{1,2}in\s{1,2}(?:germany|de)|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ]|nh[aậ]p\s{1,2}kh[aẩ]u|c[uủ]a|t[uừ])\s{1,2}[đd][uứ]c)(?![\p{L}\d])/iu,
    'Germany',
  ],
  [
    /(?<![\p{L}\d])(?:australia|made\s{1,2}in\s{1,2}(?:australia|au)|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ]|nh[aậ]p\s{1,2}kh[aẩ]u|c[uủ]a|t[uừ])\s{1,2}[uú]c)(?![\p{L}\d])/iu,
    'Australia',
  ],
  [
    /(?<![\p{L}\d])(?:united\s{1,2}kingdom|v[uư][oơ]ng\s{1,2}qu[oố]c\s{1,2}anh|anh\s{1,2}qu[oố]c|england|made\s{1,2}in\s{1,2}(?:uk|gb)|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ]|nh[aậ]p\s{1,2}kh[aẩ]u|c[uủ]a)\s{1,2}anh)(?![\p{L}\d])/iu,
    'UK',
  ],
  [
    /(?<![\p{L}\d])(?:th[uụ]y\s{1,2}s[iĩy]|switzerland|swiss|made\s{1,2}in\s{1,2}(?:switzerland|ch))(?![\p{L}\d])/iu,
    'Switzerland',
  ],
  [/(?<![\p{L}\d])new\s{1,2}zealand(?![\p{L}\d])/iu, 'New Zealand'],
  [/(?<![\p{L}\d])canada(?![\p{L}\d])/iu, 'Canada'],
  [
    /(?<![\p{L}\d])(?:th[aá]i\s{1,2}lan|thailand|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ])\s{1,2}th[aá]i)(?![\p{L}\d])/iu,
    'Thailand',
  ],
  [/(?<![\p{L}\d])(?:h[aà]\s{1,2}lan|netherlands|holland)(?![\p{L}\d])/iu, 'Netherlands'],
  [
    /(?<![\p{L}\d])(?:italy|italia|made\s{1,2}in\s{1,2}italy|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ]|nh[aậ]p\s{1,2}kh[aẩ]u|c[uủ]a)\s{1,2}[yý])(?![\p{L}\d])/iu,
    'Italy',
  ],
  [/(?<![\p{L}\d])(?:t[aâ]y\s{1,2}ban\s{1,2}nha|spain)(?![\p{L}\d])/iu, 'Spain'],
  [/(?<![\p{L}\d])(?:[đd][aà]i\s{1,2}loan|taiwan)(?![\p{L}\d])/iu, 'Taiwan'],
  [
    /(?<![\p{L}\d])(?:trung\s{1,2}qu[oố]c|china|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ])\s{1,2}trung)(?![\p{L}\d])/iu,
    'China',
  ],
  [/(?<![\p{L}\d])singapore(?![\p{L}\d])/iu, 'Singapore'],
  [/(?<![\p{L}\d])(?:ba\s{1,2}lan|poland)(?![\p{L}\d])/iu, 'Poland'],
  [/(?<![\p{L}\d])(?:[đd]an\s{1,2}m[aạ]ch|denmark)(?![\p{L}\d])/iu, 'Denmark'],
  [/(?<![\p{L}\d])(?:th[uụ]y\s{1,2}[đd]i[eể]n|sweden)(?![\p{L}\d])/iu, 'Sweden'],
  [/(?<![\p{L}\d])(?:na\s{1,2}uy|norway)(?![\p{L}\d])/iu, 'Norway'],
  [/(?<![\p{L}\d])(?:[aấ]n\s{1,2}[đd][oộ]|india)(?![\p{L}\d])/iu, 'India'],
  [/(?<![\p{L}\d])malaysia(?![\p{L}\d])/iu, 'Malaysia'],
  [/(?<![\p{L}\d])indonesia(?![\p{L}\d])/iu, 'Indonesia'],
  [
    /(?<![\p{L}\d])(?:russia|(?:n[oộ]i\s{1,2}[đd][iị]a|h[aà]ng|xu[aấ]t\s{1,2}x[uứ]|nh[aậ]p\s{1,2}kh[aẩ]u|c[uủ]a)\s{1,2}nga)(?![\p{L}\d])/iu,
    'Russia',
  ],
  [
    /(?<![\p{L}\d])(?:c[oộ]ng\s{1,2}h[oò]a\s{1,2}s[eé]c|czech\s{1,2}republic|czechia)(?![\p{L}\d])/iu,
    'Czechia',
  ],
  [
    /(?<![\p{L}\d])(?:vi[eệ]t\s{1,2}nam|made\s{1,2}in\s{1,2}(?:viet\s{0,1}nam|vn))(?![\p{L}\d])/iu,
    'Vietnam',
  ],
];

function extractConsumableOriginCountry(title: string): string | undefined {
  const direct = matchFirstRule(title, CONSUMABLE_ORIGIN_COUNTRY_RULES);
  if (direct) return direct;

  // Standalone short Vietnamese country tokens ("Pháp", "Mỹ", "Đức", "Úc") require
  // prefix/suffix disambiguation so compound words like "mỹ phẩm", "giải pháp",
  // "đạo đức", or "Thủ Đức" never falsely match.
  for (const m of title.matchAll(/(?<![\p{L}\d])ph[aá]p(?![\p{L}\d])/giu)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const prefix = title.slice(Math.max(0, start - 16), start);
    const trailing = title.slice(end, end + 16);
    if (
      !/(?:bi[eệ]n|gi[aả]i|ph[uư][oơ]ng|li[eệ]u|lu[aậ]t|hi[eế]n|c[uú]|v[oõ]|ph[eé]p|t[aâ]m)\s{0,2}$/iu.test(
        prefix
      ) &&
      !/^\s{0,2}(?:lu[aậ]t|tr[iị]|s[uư]|thu[aậ]t)(?![\p{L}\d])/iu.test(trailing)
    ) {
      return 'France';
    }
  }

  for (const m of title.matchAll(/(?<![\p{L}\d])M[ỹĩ](?![\p{L}\d])/gu)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const prefix = title.slice(Math.max(0, start - 16), start);
    const trailing = title.slice(end, end + 16);
    if (
      !/(?:th[aẩ]m|ho[aà]n|ti[eể]u|m[iĩ]|m[yỹ]|b[oộ])\s{0,2}$/iu.test(prefix) &&
      !/^\s{0,2}(?:ph[aẩ]m|thu[aậ]t|m[aã]n|v[iị]|mi[eề]u|nh[aâ]n|n[uữ]|l[eệ]|vi[eệ]n|t[aâ]m)(?![\p{L}\d])/iu.test(
        trailing
      )
    ) {
      return 'USA';
    }
  }

  for (const m of title.matchAll(/(?<![\p{L}\d])Đ[uứ]c(?![\p{L}\d])/gu)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const prefix = title.slice(Math.max(0, start - 16), start);
    const trailing = title.slice(end, end + 16);
    if (
      !/(?:th[uủ]|[đd][aạ]o|c[oô]ng|ph[uú]c|nh[aâ]n|tr[ií]|t[aà]i|qu[aả]ng)\s{0,2}$/iu.test(
        prefix
      ) &&
      !/^\s{0,2}(?:h[aạ]nh|t[ií]nh|ph[uú]c)(?![\p{L}\d])/iu.test(trailing)
    ) {
      return 'Germany';
    }
  }

  if (/(?<![\p{L}\d])Úc(?![\p{L}\d])/u.test(title)) {
    return 'Australia';
  }

  return undefined;
}

const GLOBAL_TAG_PATTERN_CACHE = new WeakMap<RegExp, RegExp>();

function getGlobalTagPattern(pattern: RegExp): RegExp {
  const cached = GLOBAL_TAG_PATTERN_CACHE.get(pattern);
  if (cached) {
    cached.lastIndex = 0;
    return cached;
  }
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const globalPattern = new RegExp(pattern.source, flags);
  GLOBAL_TAG_PATTERN_CACHE.set(pattern, globalPattern);
  return globalPattern;
}

function collectOrderedTagHits(
  text: string,
  rules: ReadonlyArray<readonly [RegExp, string]>,
  seen: Set<string>,
  hits: Array<{ index: number; label: string }>,
  offset: number,
  ignoreNegated: boolean,
  blockedLabels?: ReadonlySet<string>,
  negatedLabelsOut?: Set<string>,
  negationPrefixRe: RegExp = PLACE_NEGATION_PREFIX_RE,
  negationWindow = 28
): void {
  if (!text) return;
  for (const [pattern, label] of rules) {
    if (seen.has(label) || blockedLabels?.has(label)) continue;
    if (!ignoreNegated) {
      const m = text.match(pattern);
      if (m) {
        seen.add(label);
        hits.push({ index: offset + (m.index ?? 0), label });
      }
      continue;
    }
    const globalPattern = getGlobalTagPattern(pattern);
    let matchedAny = false;
    let matchedNonNegated = false;
    for (const m of text.matchAll(globalPattern)) {
      matchedAny = true;
      const start = m.index ?? 0;
      const prefix = text.slice(Math.max(0, start - negationWindow), start);
      if (!negationPrefixRe.test(prefix)) {
        seen.add(label);
        hits.push({ index: offset + start, label });
        matchedNonNegated = true;
        break;
      }
    }
    if (negatedLabelsOut && matchedAny && !matchedNonNegated) {
      negatedLabelsOut.add(label);
    }
  }
}

function extractOrderedMatchedTags(
  title: string,
  rules: ReadonlyArray<readonly [RegExp, string]>,
  maxItems = 6
): string | undefined {
  const hits: Array<{ index: number; label: string }> = [];
  const seen = new Set<string>();
  collectOrderedTagHits(title, rules, seen, hits, 0, false);
  if (hits.length === 0) return undefined;
  hits.sort((a, b) => a.index - b.index);
  return hits
    .slice(0, maxItems)
    .map(h => h.label)
    .join(', ');
}

function formatBoundedVolumeOrWeight(rawNum: string, rawUnit: string): string | undefined {
  const unitLower = rawUnit.toLowerCase();
  const val = parseBoundedNumber(rawNum, 0.1, 10_000);
  if (val === undefined) return undefined;
  const normalizedNum = formatNormalizedDecimal(rawNum);
  if (unitLower === 'ml') {
    return val >= 1 && val <= 10_000 ? `${normalizedNum}ml` : undefined;
  }
  if (unitLower === 'g' || unitLower === 'gr' || unitLower === 'gram' || unitLower === 'grams') {
    return val >= 0.1 && val <= 10_000 ? `${normalizedNum}g` : undefined;
  }
  if (
    unitLower === 'l' ||
    unitLower === 'lít' ||
    unitLower === 'lit' ||
    unitLower === 'liter' ||
    unitLower === 'liters' ||
    unitLower === 'litre' ||
    unitLower === 'litres'
  ) {
    return val >= 0.1 && val <= 20 ? `${normalizedNum}L` : undefined;
  }
  if (unitLower === 'kg') {
    return val >= 0.1 && val <= 50 ? `${normalizedNum}kg` : undefined;
  }
  return undefined;
}

const COSMETICS_PRODUCT_FORM_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:kem\s{1,2}ch[oố]ng\s{1,2}n[aắ]ng|s[uữ]a\s{1,2}ch[oố]ng\s{1,2}n[aắ]ng|gel\s{1,2}ch[oố]ng\s{1,2}n[aắ]ng|x[iị]t\s{1,2}ch[oố]ng\s{1,2}n[aắ]ng|ch[oố]ng\s{1,2}n[aắ]ng|sunscreen|sunblock|sun\s{1,2}(?:cream|fluid|milk|gel))(?![\p{L}\d])/iu,
    'sunscreen',
  ],
  [
    /(?<![\p{L}\d])(?:n[uư][oơớ]c\s{1,2}t[aẩ]y\s{1,2}trang|d[aầ]u\s{1,2}t[aẩ]y\s{1,2}trang|s[aá]p\s{1,2}t[aẩ]y\s{1,2}trang|t[aẩ]y\s{1,2}trang|micellar\s{1,2}water|cleansing\s{1,2}(?:water|oil|balm)|makeup\s{1,2}remover)(?![\p{L}\d])/iu,
    'micellar_water',
  ],
  [
    /(?<![\p{L}\d])(?:t[aẩ]y\s{1,2}t[eế]\s{1,2}b[aà]o\s{1,2}ch[eế]t|t[aẩ]y\s{1,2}da\s{1,2}ch[eế]t|exfoliating\s{1,2}scrub|(?:body|face|facial)\s{1,2}scrub|scrub)(?![\p{L}\d])/iu,
    'scrub',
  ],
  [
    /(?<![\p{L}\d])(?:s[uữ]a\s{1,2}t[aắ]m|gel\s{1,2}t[aắ]m|gel\s{1,2}r[uử]a\s{1,2}m[aặ]t|body\s{1,2}wash|shower\s{1,2}gel)(?![\p{L}\d])/iu,
    'wash',
  ],
  [
    /(?<![\p{L}\d])(?:s[uữ]a\s{1,2}r[uử]a\s{1,2}m[aặ]t|b[oọ]t\s{1,2}r[uử]a\s{1,2}m[aặ]t|(?:facial|foaming)\s{1,2}cleanser|cleansing\s{1,2}foam|face\s{1,2}wash|cleanser)(?![\p{L}\d])/iu,
    'cleanser',
  ],
  [
    /(?<![\p{L}\d])(?:m[aặ]t\s{1,2}n[aạ]|sleeping\s{1,2}mask|clay\s{1,2}mask|sheet\s{1,2}mask|mask)(?![\p{L}\d])/iu,
    'mask',
  ],
  [
    /(?<![\p{L}\d])(?:n[uư][oơớ]c\s{1,2}hoa\s{1,2}h[oồ]ng|n[uư][oơớ]c\s{1,2}c[aâ]n\s{1,2}b[aằ]ng|toner)(?![\p{L}\d])/iu,
    'toner',
  ],
  [/(?<![\p{L}\d])(?:tinh\s{1,2}ch[aấ]t|serum|ampoule|essence)(?![\p{L}\d])/iu, 'serum'],
  [
    /(?<![\p{L}\d])(?:s[uữ]a\s{1,2}d[uư][oỡ]ng|d[uư][oỡ]ng\s{1,2}th[eể]|body\s{1,2}lotion|lotion|emulsion)(?![\p{L}\d])/iu,
    'lotion',
  ],
  [
    /(?<![\p{L}\d])(?:s[aá]p\s{1,2}d[uư][oỡ]ng|son\s{1,2}d[uư][oỡ]ng|lip\s{1,2}balm|balm)(?![\p{L}\d])/iu,
    'balm',
  ],
  [
    /(?<![\p{L}\d])(?:kem\s{1,2}d[uư][oỡ]ng|kem\s{1,2}m[aắ]t|kem\s{1,2}tr[iị]\s{1,2}m[uụ]n|moisturizer|cream)(?![\p{L}\d])/iu,
    'cream',
  ],
  [/(?<![\p{L}\d])(?:gel\s{1,2}d[uư][oỡ]ng|gel)(?![\p{L}\d])/iu, 'gel'],
  [/(?<![\p{L}\d])baume(?![\p{L}\d])/iu, 'balm'],
];

const COSMETICS_SKIN_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:da\s{1,2}d[aầ]u\s{1,2}m[uụ]n|da\s{1,2}nh[oờ]n\s{1,2}m[uụ]n|da\s{1,2}m[uụ]n|oily\s{1,2}(?:&\s{1,2}|and\s{1,2})?acne[\s-]?prone|acne[\s-]?prone\s{1,2}skin)(?![\p{L}\d])/iu,
    'da_dau_mun',
  ],
  [
    /(?<![\p{L}\d])(?:da\s{1,2}h[oỗ]n\s{1,2}h[oợ]p|combination\s{1,2}skin)(?![\p{L}\d])/iu,
    'da_hon_hop',
  ],
  [
    /(?<![\p{L}\d])(?:da\s{1,2}nh[aạ]y\s{1,2}c[aả]m|sensitive\s{1,2}skin)(?![\p{L}\d])/iu,
    'da_nhay_cam',
  ],
  [/(?<![\p{L}\d])(?:da\s{1,2}kh[oô]|dry\s{1,2}skin)(?![\p{L}\d])/iu, 'da_kho'],
  [/(?<![\p{L}\d])(?:da\s{1,2}d[aầ]u|da\s{1,2}nh[oờ]n|oily\s{1,2}skin)(?![\p{L}\d])/iu, 'da_dau'],
  [/(?<![\p{L}\d])(?:da\s{1,2}th[uư][oơờ]ng|normal\s{1,2}skin)(?![\p{L}\d])/iu, 'da_thuong'],
  [
    /(?<![\p{L}\d])(?:m[oọ]i\s{1,2}lo[aạ]i\s{1,2}da|t[aấ]t\s{1,2}c[aả]\s{1,2}lo[aạ]i\s{1,2}da|all\s{1,2}skin\s{1,2}types?)(?![\p{L}\d])/iu,
    'moi_loai_da',
  ],
];

const COSMETICS_ACTIVE_INGREDIENT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:vitamin\s{0,2}b5|provitamin\s{0,2}b5|d-?panthenol|panthenol|b5)(?![\p{L}\d])/iu,
    'Vitamin B5',
  ],
  [/(?<![\p{L}\d])(?:niacinamide|vitamin\s{0,2}b3|b3)(?![\p{L}\d])/iu, 'Niacinamide'],
  [/(?<![\p{L}\d])hyaluronic\s{1,2}acid(?![\p{L}\d])/iu, 'Hyaluronic Acid'],
  [/(?<![\p{L}\d])HA(?![\p{L}\d])/u, 'Hyaluronic Acid'],
  [/(?<![\p{L}\d])(?:vitamin\s{0,2}c|vit\s{0,2}c|ascorbic\s{1,2}acid)(?![\p{L}\d])/iu, 'Vitamin C'],
  [/(?<![\p{L}\d])retinol(?![\p{L}\d])/iu, 'Retinol'],
  [/(?<![\p{L}\d])tretinoin(?![\p{L}\d])/iu, 'Tretinoin'],
  [/(?<![\p{L}\d])bakuchiol(?![\p{L}\d])/iu, 'Bakuchiol'],
  [/(?<![\p{L}\d])(?:bha|salicylic\s{1,2}acid)(?![\p{L}\d])/iu, 'BHA'],
  [/(?<![\p{L}\d])(?:aha|glycolic\s{1,2}acid|lactic\s{1,2}acid)(?![\p{L}\d])/iu, 'AHA'],
  [/(?<![\p{L}\d])PHA(?![\p{L}\d])/u, 'PHA'],
  [/(?<![\p{L}\d])azelaic\s{1,2}acid(?![\p{L}\d])/iu, 'Azelaic Acid'],
  [/(?<![\p{L}\d])tranexamic\s{1,2}acid(?![\p{L}\d])/iu, 'Tranexamic Acid'],
  [/(?<![\p{L}\d])(?:alpha[\s-]+)?arbutin(?![\p{L}\d])/iu, 'Alpha Arbutin'],
  [/(?<![\p{L}\d])ceramides?(?![\p{L}\d])/iu, 'Ceramide'],
  [/(?<![\p{L}\d])peptides?(?![\p{L}\d])/iu, 'Peptide'],
  [
    /(?<![\p{L}\d])(?:centella(?:\s{1,2}asiatica)?|rau\s{1,2}m[aá]|madecassoside)(?![\p{L}\d])/iu,
    'Centella Asiatica',
  ],
  [/(?<![\p{L}\d])zinc\s{1,2}pca(?![\p{L}\d])/iu, 'Zinc PCA'],
  [/(?<![\p{L}\d])zinc(?!\s{1,2}pca(?![\p{L}\d]))(?![\p{L}\d])/iu, 'Zinc'],
  [/(?<![\p{L}\d])benzoyl\s{1,2}peroxide(?![\p{L}\d])/iu, 'Benzoyl Peroxide'],
  [/(?<![\p{L}\d])(?:tea\s{1,2}tree|tr[aà]m\s{1,2}tr[aà])(?![\p{L}\d])/iu, 'Tea Tree'],
  [/(?<![\p{L}\d])collagen(?![\p{L}\d])/iu, 'Collagen'],
  [/(?<![\p{L}\d])squalane(?![\p{L}\d])/iu, 'Squalane'],
  [/(?<![\p{L}\d])vitamin\s{0,2}e(?![\p{L}\d])/iu, 'Vitamin E'],
];

function extractCosmeticsCustomFields(title: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const ownTitle = stripConsumableGiftClauses(title);
  if (!ownTitle) return fields;

  const productForm = matchFirstRule(ownTitle, COSMETICS_PRODUCT_FORM_RULES);
  if (productForm) fields.product_form = productForm;

  const volMatch = ownTitle.match(
    /(?<![\p{L}\d.])(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(ml|gr|gram|grams|g|l[ií]t|liters?|litres?|l|kg)(?![\p{L}\d])/iu
  );
  if (volMatch?.[1] && volMatch[2]) {
    const formatted = formatBoundedVolumeOrWeight(volMatch[1], volMatch[2]);
    if (formatted) fields.volume_ml_g = formatted;
  }

  const skinType = matchFirstRule(ownTitle, COSMETICS_SKIN_TYPE_RULES);
  if (skinType) fields.skin_type = skinType;

  const spfMatch = ownTitle.match(
    /(?<![\p{L}\d])spf\s{0,2}[:=]?\s{0,2}(\d{1,3})(\+)?(?![\p{L}\d])/iu
  );
  const paMatch = ownTitle.match(/(?<![\p{L}\d])pa\s{0,2}(\+{1,4})(?![\p{L}\d+])/iu);
  const spfParts: string[] = [];
  if (spfMatch?.[1]) {
    const spfVal = Number.parseInt(spfMatch[1], 10);
    if (Number.isInteger(spfVal) && spfVal >= 10 && spfVal <= 100) {
      spfParts.push(`SPF ${spfVal}${spfMatch[2] ? '+' : ''}`);
    }
  }
  if (paMatch?.[1]) {
    spfParts.push(`PA${paMatch[1]}`);
  }
  if (spfParts.length > 0) {
    fields.spf_pa = spfParts.join(' ');
  }

  const actives = extractOrderedMatchedTags(ownTitle, COSMETICS_ACTIVE_INGREDIENT_RULES);
  if (actives) fields.active_ingredients = actives;

  const originCountry = extractConsumableOriginCountry(ownTitle);
  if (originCountry) fields.origin_country = originCountry;

  return fields;
}

const MOTHER_BABY_PRODUCT_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:ti\s{1,2}gi[aả]|ty\s{1,2}gi[aả]|n[uú]m\s{1,2}ti|n[uú]m\s{1,2}ty|pacifier|teat|soother)(?![\p{L}\d])/iu,
    'pacifier_teat',
  ],
  [
    /(?<![\p{L}\d])(?:b[iì]nh\s{1,2}s[uữ]a|b[iì]nh\s{1,2}t[aậ]p\s{1,2}u[oố]ng|feeding\s{1,2}bottle|baby\s{1,2}bottle)(?![\p{L}\d])/iu,
    'feeding_bottle',
  ],
  [
    /(?<![\p{L}\d])(?:s[uữ]a\s{1,2}b[oộ]t\s{1,2}pha\s{1,2}s[aẵ]n|s[uữ]a\s{1,2}pha\s{1,2}s[aẵ]n|s[uữ]a\s{1,2}n[uư][oơớ]c|ready[\s-]+to[\s-]+feed|liquid\s{1,2}milk)(?![\p{L}\d])/iu,
    'liquid_milk',
  ],
  [
    /(?<![\p{L}\d])(?:s[uữ]a\s{1,2}b[oộ]t|s[uữ]a\s{1,2}c[oô]ng\s{1,2}th[uứ]c|s[uữ]a\s{1,2}non|s[uữ]a\s{1,2}b[aầ]u|infant\s{1,2}formula|formula\s{1,2}milk)(?![\p{L}\d])/iu,
    'formula_milk',
  ],
  [
    /(?<![\p{L}\d])(?:t[aã]\s{1,2}d[aá]n|t[aã]\s{1,2}qu[aầ]n|b[iỉ]m\s{1,2}d[aá]n|b[iỉ]m\s{1,2}qu[aầ]n|t[aã]\s{1,2}b[iỉ]m|mi[eế]ng\s{1,2}l[oó]t\s{1,2}s[oơ]\s{1,2}sinh|t[aã]\s{1,2}l[oó]t|b[iỉ]m|tã|diapers?|nappies|nappy)(?![\p{L}\d])/iu,
    'diaper',
  ],
  [
    /(?<![\p{L}\d])(?:b[oộ]t\s{1,2}[aă]n\s{1,2}d[aặ]m|ch[aá]o\s{1,2}[aă]n\s{1,2}d[aặ]m|b[aá]nh\s{1,2}[aă]n\s{1,2}d[aặ]m|th[uự]c\s{1,2}ph[aẩ]m\s{1,2}[aă]n\s{1,2}d[aặ]m|[aă]n\s{1,2}d[aặ]m|baby\s{1,2}food|baby\s{1,2}cereal|puree)(?![\p{L}\d])/iu,
    'baby_food',
  ],
];

function extractMotherBabyAgeRangeMonths(title: string): string | undefined {
  const monthRange = title.match(
    /(?<![\p{L}\d.])(\d{1,2})\s{0,2}(?:-|đ[eế]n|to)\s{0,2}(\d{1,3})\s{0,2}(?:th[aá]ng|months?|m)(?![\p{L}\d])/iu
  );
  if (monthRange?.[1] && monthRange[2]) {
    const start = Number.parseInt(monthRange[1], 10);
    const end = Number.parseInt(monthRange[2], 10);
    if (
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 0 &&
      start < end &&
      end <= 120
    ) {
      return `${start}-${end}`;
    }
  }

  const monthPlus =
    title.match(/(?<![\p{L}\d.])(\d{1,2})\s{0,2}\+\s{0,2}(?:th[aá]ng|months?|m)(?![\p{L}\d])/iu) ??
    title.match(/(?<![\p{L}\d.])(\d{1,2})\s{0,2}(?:th[aá]ng|months?)\s{0,2}\+(?![\p{L}\d])/iu) ??
    title.match(
      /(?<![\p{L}\d])(?:t[uừ]|tr[eê]n)\s{1,2}(\d{1,2})\s{0,2}(?:th[aá]ng|months?)(?![\p{L}\d])/iu
    );
  if (monthPlus?.[1]) {
    const n = Number.parseInt(monthPlus[1], 10);
    if (Number.isInteger(n) && n >= 0 && n <= 120) {
      return `${n}+`;
    }
  }

  const yearRange = title.match(
    /(?<![\p{L}\d.])(\d{1,2})\s{0,2}(?:-|đ[eế]n|to)\s{0,2}(\d{1,2})\s{0,2}(?:tu[oổ]i|years?|yrs?)(?![\p{L}\d])/iu
  );
  if (yearRange?.[1] && yearRange[2]) {
    const start = Number.parseInt(yearRange[1], 10);
    const end = Number.parseInt(yearRange[2], 10);
    if (
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      start >= 1 &&
      start < end &&
      end <= 15
    ) {
      return `${start * 12}-${end * 12}`;
    }
  }

  const yearPlus =
    title.match(/(?<![\p{L}\d.])(\d{1,2})\s{0,2}\+\s{0,2}(?:tu[oổ]i|years?|yrs?)(?![\p{L}\d])/iu) ??
    title.match(
      /(?<![\p{L}\d])(?:t[uừ]|tr[eê]n)\s{1,2}(\d{1,2})\s{0,2}(?:tu[oổ]i|years?|yrs?)(?![\p{L}\d])/iu
    );
  if (yearPlus?.[1]) {
    const n = Number.parseInt(yearPlus[1], 10);
    if (Number.isInteger(n) && n >= 1 && n <= 15) {
      return `${n * 12}+`;
    }
  }

  const contextualSingle = title.match(
    /(?<![\p{L}\d])(?:cho\s{1,2}b[eé]|tr[eẻ]|b[eé])\s{1,2}(\d{1,2})\s{0,2}(?:th[aá]ng|months?)(?![\p{L}\d])/iu
  );
  if (contextualSingle?.[1]) {
    const n = Number.parseInt(contextualSingle[1], 10);
    if (Number.isInteger(n) && n >= 0 && n <= 72) {
      return `${n} tháng`;
    }
  }

  return undefined;
}

function extractMotherBabyCustomFields(title: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const ownTitle = stripConsumableGiftClauses(title);
  if (!ownTitle) return fields;

  const productType = matchFirstRule(ownTitle, MOTHER_BABY_PRODUCT_TYPE_RULES);
  if (productType) fields.product_type = productType;

  if (productType !== 'diaper') {
    const stageMatch = ownTitle.match(
      /(?<![\p{L}\d])(s[oố]|stage|step)\s{0,2}([0-5])(?![\p{L}\d])/iu
    );
    if (stageMatch?.[1] && stageMatch[2]) {
      const start = stageMatch.index ?? 0;
      const prefix = ownTitle.slice(Math.max(0, start - 16), start);
      if (!/(?:h[oộ]p|lon|g[oó]i|b[iị]ch|t[uú]i|th[uù]ng|size|c[oỡ])\s{0,2}$/iu.test(prefix)) {
        const labelPrefix =
          stageMatch[1].toLowerCase().startsWith('s') &&
          !stageMatch[1].toLowerCase().startsWith('st')
            ? 'Số'
            : 'Stage';
        fields.formula_stage = `${labelPrefix} ${stageMatch[2]}`;
      }
    }
  }

  const ageRange = extractMotherBabyAgeRangeMonths(ownTitle);
  if (ageRange) fields.age_range_months = ageRange;

  const sizeMatch = ownTitle.match(
    /(?<![\p{L}\d])(?:size|c[oỡ])\s{0,2}[:=]?\s{0,2}(nb|xxxl|xxl|3xl|2xl|xl|xs|s|m|l)(?![\p{L}\d])/iu
  );
  if (sizeMatch?.[1]) {
    fields.weight_or_size = `Size ${sizeMatch[1].toUpperCase()}`;
  }

  const isDiaper = productType === 'diaper';
  if (isDiaper) {
    const diaperCountMatch = ownTitle.match(
      /(?<![\p{L}\d.])(\d{1,3})\s{0,2}(?:mi[eế]ng|pcs?|pieces?)(?![\p{L}\d])/iu
    );
    if (diaperCountMatch?.[1]) {
      const count = Number.parseInt(diaperCountMatch[1], 10);
      if (Number.isInteger(count) && count >= 1 && count <= 500) {
        fields.diaper_count = count;
      }
    } else {
      const shorthandMatch = ownTitle.match(
        /(?<![\p{L}\d])(NB|XXXL|XXL|3XL|2XL|XL|S|M|L)\s{0,1}(\d{2,3})(?![\p{L}\d])/u
      );
      if (shorthandMatch?.[1] && shorthandMatch[2]) {
        const count = Number.parseInt(shorthandMatch[2], 10);
        if (Number.isInteger(count) && count >= 10 && count <= 300) {
          if (!fields.weight_or_size) {
            fields.weight_or_size = `Size ${shorthandMatch[1]}`;
          }
          fields.diaper_count = count;
        }
      }
    }
  }

  if (!fields.weight_or_size) {
    for (const m of ownTitle.matchAll(
      /(?<![\p{L}\d.])(\d{1,4}(?:[.,]\d{1,2})?)\s{0,2}(ml|gr|gram|grams|g|l[ií]t|liters?|litres?|l|kg)(?![\p{L}\d])/giu
    )) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const prefix = ownTitle.slice(Math.max(0, start - 16), start);
      const trailing = ownTitle.slice(end, end + 8);
      if (
        /(?:\d\s{0,2}[-~]\s{0,2}|(?:d[uư][oơớ]i|tr[eê]n|t[uừ]|cho\s{1,2}b[eé])\s{0,2})$/iu.test(
          prefix
        ) ||
        /^\s{0,2}[-~]\s{0,2}\d/iu.test(trailing)
      ) {
        continue;
      }
      // `5G` is a product line (Similac 5G), not five grams: a single digit before an
      // upper-case G is never a pack weight (DOS/Rate#2870).
      if (/^\d$/.test(m[1]!) && m[2] === 'G') continue;
      const formatted = formatBoundedVolumeOrWeight(m[1]!, m[2]!);
      if (formatted) {
        fields.weight_or_size = formatted;
        break;
      }
    }
  }

  const originCountry = extractConsumableOriginCountry(ownTitle);
  if (originCountry) fields.origin_country = originCountry;

  return fields;
}

const SUPPLEMENTS_DOSAGE_FORM_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:vi[eê]n\s{1,2}s[uủ]i|c\s{1,2}s[uủ]i|effervescent|fizz)(?![\p{L}\d])/iu,
    'effervescent',
  ],
  [
    /(?<![\p{L}\d])(?:vi[eê]n\s{1,2}nang\s{1,2}m[eề]m|nang\s{1,2}m[eề]m|softgels?)(?![\p{L}\d])/iu,
    'softgel',
  ],
  [/(?<![\p{L}\d])(?:vi[eê]n\s{1,2}nang|capsules?|veggie\s{1,2}caps?)(?![\p{L}\d])/iu, 'capsule'],
  [
    /(?<![\p{L}\d])(?:vi[eê]n\s{1,2}n[eé]n|vi[eê]n\s{1,2}nhai|vi[eê]n\s{1,2}ng[aậ]m|tablets?|caplets?|chewables?)(?![\p{L}\d])/iu,
    'tablet',
  ],
  [
    /(?<![\p{L}\d])(?:k[eẹ]o\s{1,2}d[eẻ]o|vi[eê]n\s{1,2}d[eẻ]o|gumm(?:y|ies))(?![\p{L}\d])/iu,
    'gummy',
  ],
  [
    /(?<![\p{L}\d])(?:nh[oỏ]\s{1,2}gi[oọ]t|d[aạ]ng\s{1,2}gi[oọ]t|oral\s{1,2}drops|drops)(?![\p{L}\d])/iu,
    'drops',
  ],
  [
    /(?<![\p{L}\d])(?:d[aạ]ng\s{1,2}x[iị]t|x[iị]t\s{1,2}d[uư][oơớ]i\s{1,2}l[uư][oơỡ]i|oral\s{1,2}spray|spray)(?![\p{L}\d])/iu,
    'spray',
  ],
  [
    /(?<![\p{L}\d])(?:d[aạ]ng\s{1,2}b[oộ]t|b[oộ]t\s{1,2}pha|b[oộ]t\s{1,2}u[oố]ng|c[oố]m\s{1,2}pha|powder)(?![\p{L}\d])/iu,
    'powder',
  ],
  [
    /(?<![\p{L}\d])(?:d[aạ]ng\s{1,2}l[oỏ]ng|d[aạ]ng\s{1,2}n[uư][oơớ]c|d[aạ]ng\s{1,2}[oố]ng|n[uư][oơớ]c\s{1,2}u[oố]ng|siro|si-?r[oô]|syrup|liquid)(?![\p{L}\d])/iu,
    'liquid',
  ],
];

const SUPPLEMENTS_KEY_ACTIVE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:omega[\s-]*3|fish\s{1,2}oil|d[aầ]u\s{1,2}c[aá])(?![\p{L}\d])/iu, 'Omega 3'],
  [/(?<![\p{L}\d])dha(?![\p{L}\d])/iu, 'DHA'],
  [/(?<![\p{L}\d])epa(?![\p{L}\d])/iu, 'EPA'],
  [/(?<![\p{L}\d])collagen(?![\p{L}\d])/iu, 'Collagen'],
  [/(?<![\p{L}\d])(?:vitamin\s{0,2}d3|d3)(?![\p{L}\d])/iu, 'Vitamin D3'],
  [/(?<![\p{L}\d])(?:vitamin\s{0,2}k2|k2|mk[\s-]?7)(?![\p{L}\d])/iu, 'Vitamin K2'],
  [/(?<![\p{L}\d])(?:vitamin\s{0,2}c|vit\s{0,2}c)(?![\p{L}\d])/iu, 'Vitamin C'],
  [/(?<![\p{L}\d])vitamin\s{0,2}e(?![\p{L}\d])/iu, 'Vitamin E'],
  [/(?<![\p{L}\d])vitamin\s{0,2}b12(?![\p{L}\d])/iu, 'Vitamin B12'],
  [/(?<![\p{L}\d])vitamin\s{0,2}b6(?![\p{L}\d])/iu, 'Vitamin B6'],
  [/(?<![\p{L}\d])vitamin\s{0,2}b1(?![\p{L}\d])/iu, 'Vitamin B1'],
  [
    /(?<![\p{L}\d])(?:vitamin\s{0,2}nh[oó]m\s{1,2}b|vitamin\s{0,2}b[\s-]?complex|b[\s-]?complex)(?![\p{L}\d])/iu,
    'Vitamin B-Complex',
  ],
  [/(?<![\p{L}\d])vitamin\s{0,2}a(?![\p{L}\d])/iu, 'Vitamin A'],
  [
    /(?<![\p{L}\d])(?:multivitamins?|vitamin\s{1,2}t[oổ]ng\s{1,2}h[oợ]p)(?![\p{L}\d])/iu,
    'Multivitamin',
  ],
  [/(?<![\p{L}\d])(?:canxi|calcium)(?![\p{L}\d])/iu, 'Calcium'],
  [/(?<![\p{L}\d])(?:s[aắ]t|iron)(?![\p{L}\d])/iu, 'Iron'],
  [/(?<![\p{L}\d])(?:kẽm|zinc)(?![\p{L}\d])/iu, 'Zinc'],
  [/(?<![\p{L}\d])(?:magie|magnesium)(?![\p{L}\d])/iu, 'Magnesium'],
  [/(?<![\p{L}\d])glucosamine(?![\p{L}\d])/iu, 'Glucosamine'],
  [/(?<![\p{L}\d])chondroitin(?![\p{L}\d])/iu, 'Chondroitin'],
  [/(?<![\p{L}\d])msm(?![\p{L}\d])/iu, 'MSM'],
  [
    /(?<![\p{L}\d])(?:probiotics?|men\s{1,2}vi\s{1,2}sinh|l[oợ]i\s{1,2}khu[aẩ]n|lactobacillus)(?![\p{L}\d])/iu,
    'Probiotics',
  ],
  [/(?<![\p{L}\d])(?:coq10|coenzyme\s{1,2}q10)(?![\p{L}\d])/iu, 'CoQ10'],
  [/(?<![\p{L}\d])lutein(?![\p{L}\d])/iu, 'Lutein'],
  [/(?<![\p{L}\d])astaxanthin(?![\p{L}\d])/iu, 'Astaxanthin'],
  [
    /(?<![\p{L}\d])(?:ginkgo(?:\s{1,2}biloba)?|b[aạ]ch\s{1,2}qu[aả])(?![\p{L}\d])/iu,
    'Ginkgo Biloba',
  ],
  [/(?<![\p{L}\d])(?:curcumin|tinh\s{1,2}b[oộ]t\s{1,2}ngh[eệ])(?![\p{L}\d])/iu, 'Curcumin'],
  [/(?<![\p{L}\d])(?:spirulina|t[aả]o\s{1,2}xo[aắ]n)(?![\p{L}\d])/iu, 'Spirulina'],
  [/(?<![\p{L}\d])melatonin(?![\p{L}\d])/iu, 'Melatonin'],
  [/(?<![\p{L}\d])biotin(?![\p{L}\d])/iu, 'Biotin'],
  [/(?<![\p{L}\d])glutathione(?![\p{L}\d])/iu, 'Glutathione'],
  [/(?<![\p{L}\d])whey\s{1,2}protein(?![\p{L}\d])/iu, 'Whey Protein'],
  [/(?<![\p{L}\d])creatine(?![\p{L}\d])/iu, 'Creatine'],
  [/(?<![\p{L}\d])(?:silymarin|milk\s{1,2}thistle|k[eế]\s{1,2}s[uữ]a)(?![\p{L}\d])/iu, 'Silymarin'],
  [/(?<![\p{L}\d])(?:folic\s{1,2}acid|axit\s{1,2}folic|folate)(?![\p{L}\d])/iu, 'Folic Acid'],
  [/(?<![\p{L}\d])taurine(?![\p{L}\d])/iu, 'Taurine'],
  [/(?<![\p{L}\d])lysine(?![\p{L}\d])/iu, 'Lysine'],
];

const SUPPLEMENTS_TARGET_BENEFIT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:x[uư][oơ]ng\s{1,2}kh[oớ]p|ch[aắ]c\s{1,2}x[uư][oơ]ng|b[oổ]\s{1,2}x[uư][oơ]ng|t[aă]ng\s{1,2}chi[eề]u\s{1,2}cao|ph[aá]t\s{1,2}tri[eể]n\s{1,2}chi[eề]u\s{1,2}cao|bone\s{1,2}(?:&\s{1,2}|and\s{1,2})?joint|joint\s{1,2}(?:support|health)|bone\s{1,2}health)(?![\p{L}\d])/iu,
    'bone_joint',
  ],
  [
    /(?<![\p{L}\d])(?:t[aă]ng\s{1,2}n[aă]ng\s{1,2}l[uư][oợ]ng|b[oổ]\s{1,2}sung\s{1,2}n[aă]ng\s{1,2}l[uư][oợ]ng|n[aă]ng\s{1,2}l[uư][oợ]ng|s[uứ]c\s{1,2}b[eề]n|gi[aả]m\s{1,2}m[eệ]t\s{1,2}m[oỏ]i|b[oồ]i\s{1,2}b[oổ]\s{1,2}c[oơ]\s{1,2}th[eể]|energy\s{1,2}(?:&\s{1,2}|and\s{1,2})?vitality|energy\s{1,2}support)(?![\p{L}\d])/iu,
    'energy_vitality',
  ],
  [
    /(?<![\p{L}\d])(?:t[aă]ng\s{1,2}(?:c[uư][oơờ]ng\s{1,2})?(?:s[uứ]c\s{1,2})?[đd][eề]\s{1,2}kh[aá]ng|mi[eễ]n\s{1,2}d[iị]ch|immune\s{1,2}(?:support|system)|immunity)(?![\p{L}\d])/iu,
    'immunity',
  ],
  [
    /(?<![\p{L}\d])(?:h[eệ]\s{1,2}ti[eê]u\s{1,2}h[oó]a|ti[eê]u\s{1,2}h[oó]a|[đd][uư][oơờ]ng\s{1,2}ru[oộ]t|[đd][aạ]i\s{1,2}tr[aà]ng|d[aạ]\s{1,2}d[aà]y|digestive|gut\s{1,2}health)(?![\p{L}\d])/iu,
    'digestive_gut',
  ],
  [
    /(?<![\p{L}\d])(?:ho[aạ]t\s{1,2}huy[eế]t\s{1,2}d[uư][oỡ]ng\s{1,2}n[aã]o|d[uư][oỡ]ng\s{1,2}n[aã]o|b[oổ]\s{1,2}n[aã]o|tr[ií]\s{1,2}n[aã]o|t[aă]ng\s{1,2}tr[ií]\s{1,2}nh[oớ]|ng[uủ]\s{1,2}ngon|gi[aấ]c\s{1,2}ng[uủ]|an\s{1,2}th[aầ]n|brain\s{1,2}(?:&\s{1,2}|and\s{1,2})?sleep|memory\s{1,2}support|sleep\s{1,2}support)(?![\p{L}\d])/iu,
    'brain_sleep',
  ],
  [
    /(?<![\p{L}\d])(?:tim\s{1,2}m[aạ]ch|b[oổ]\s{1,2}tim|th[iị]\s{1,2}l[uự]c|b[oổ]\s{1,2}m[aắ]t|s[aá]ng\s{1,2}m[aắ]t|heart\s{1,2}(?:&\s{1,2}|and\s{1,2})?eye|heart\s{1,2}health|cardiovascular|eye\s{1,2}health|vision\s{1,2}support)(?![\p{L}\d])/iu,
    'heart_eye',
  ],
  [
    /(?<![\p{L}\d])(?:n[oộ]i\s{1,2}ti[eế]t(?:\s{1,2}t[oố])?|s[uứ]c\s{1,2}kh[oỏ]e\s{1,2}ph[uụ]\s{1,2}n[uữ]|ti[eề]n\s{1,2}m[aã]n\s{1,2}kinh|m[eẹ]\s{1,2}b[aầ]u|thai\s{1,2}k[yỳ]|women'?s\s{1,2}health|prenatal|hormone\s{1,2}balance)(?![\p{L}\d])/iu,
    'women_hormone',
  ],
  [
    /(?<![\p{L}\d])(?:b[oổ]\s{1,2}gan|gi[aả]i\s{1,2}[đd][oộ]c\s{1,2}gan|h[oỗ]\s{1,2}tr[oợ]\s{1,2}gan|m[aá]t\s{1,2}gan|ch[uứ]c\s{1,2}n[aă]ng\s{1,2}gan|liver\s{1,2}(?:support|detox|health))(?![\p{L}\d])/iu,
    'liver',
  ],
  [
    /(?<![\p{L}\d])(?:[đd][eẹ]p\s{1,2}da|l[aà]m\s{1,2}[đd][eẹ]p|s[aá]ng\s{1,2}da|tr[aắ]ng\s{1,2}da|ch[oố]ng\s{1,2}l[aã]o\s{1,2}h[oó]a|ng[aă]n\s{1,2}r[uụ]ng\s{1,2}t[oó]c|skin\s{1,2}beauty|anti[\s-]aging)(?![\p{L}\d])/iu,
    'skin_beauty',
  ],
];

function extractSupplementsServingSize(title: string): string | undefined {
  const dailyRateMatch = title.match(
    /(?<![\p{L}\d])(\d{1,2})\s{0,2}(vi[eê]n|gi[oọ]t|g[oó]i|[oố]ng|ml|mu[oỗ]ng|th[iì]a|nh[aá]t|capsules?|tablets?|softgels?|gummies|drops?|scoops?)\s{0,2}(?:\/\s{0,2}(?:ng[aà]y|day)|(?:m[oỗ]i|per)\s{1,2}(?:ng[aà]y|day)|daily)(?![\p{L}\d])/iu
  );
  if (dailyRateMatch?.[1] && dailyRateMatch[2]) {
    const n = Number.parseInt(dailyRateMatch[1], 10);
    if (Number.isInteger(n) && n >= 1 && n <= 20) {
      const unitLower = dailyRateMatch[2].toLowerCase();
      const isEnglish = /^(?:capsules?|tablets?|softgels?|gummies|drops?|scoops?)$/.test(unitLower);
      return isEnglish ? `${n} ${unitLower} daily` : `${n} ${unitLower}/ngày`;
    }
  }

  const prefixMatch = title.match(
    /(?<![\p{L}\d])(?:ng[aà]y(?:\s{1,2}u[oố]ng)?|m[oỗ]i\s{1,2}ng[aà]y(?:\s{1,2}u[oố]ng)?|li[eề]u\s{1,2}d[uù]ng|serving\s{1,2}size)\s{0,2}[:=-]?\s{0,2}(\d{1,2})\s{0,2}(vi[eê]n|gi[oọ]t|g[oó]i|[oố]ng|ml|mu[oỗ]ng|th[iì]a|nh[aá]t|capsules?|tablets?|softgels?|gummies|drops?|scoops?)(?![\p{L}\d])/iu
  );
  if (prefixMatch?.[1] && prefixMatch[2]) {
    const n = Number.parseInt(prefixMatch[1], 10);
    if (Number.isInteger(n) && n >= 1 && n <= 20) {
      const unitLower = prefixMatch[2].toLowerCase();
      const isEnglish = /^(?:capsules?|tablets?|softgels?|gummies|drops?|scoops?)$/.test(unitLower);
      return isEnglish ? `${n} ${unitLower} daily` : `${n} ${unitLower}/ngày`;
    }
  }

  const perDoseMatch = title.match(
    /(?<![\p{L}\d])(\d{1,2})\s{0,2}(vi[eê]n|gi[oọ]t|g[oó]i|[oố]ng|ml|mu[oỗ]ng|th[iì]a|nh[aá]t|capsules?|tablets?|softgels?|gummies|drops?|scoops?)\s{0,2}\/\s{0,2}(?:l[aầ]n|dose)(?![\p{L}\d])/iu
  );
  if (perDoseMatch?.[1] && perDoseMatch[2]) {
    const n = Number.parseInt(perDoseMatch[1], 10);
    if (Number.isInteger(n) && n >= 1 && n <= 20) {
      const unitLower = perDoseMatch[2].toLowerCase();
      return `${n} ${unitLower}/lần`;
    }
  }

  return undefined;
}

function extractSupplementsCustomFields(title: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const ownTitle = stripConsumableGiftClauses(title);
  if (!ownTitle) return fields;

  const dosageForm = matchFirstRule(ownTitle, SUPPLEMENTS_DOSAGE_FORM_RULES);
  if (dosageForm) fields.dosage_form = dosageForm;

  const servingSize = extractSupplementsServingSize(ownTitle);
  if (servingSize) fields.serving_size = servingSize;

  const keyActives = extractOrderedMatchedTags(ownTitle, SUPPLEMENTS_KEY_ACTIVE_RULES);
  if (keyActives) fields.key_actives = keyActives;

  const targetBenefit = matchFirstRule(ownTitle, SUPPLEMENTS_TARGET_BENEFIT_RULES);
  if (targetBenefit) fields.target_benefit = targetBenefit;

  const originCountry = extractConsumableOriginCountry(ownTitle);
  if (originCountry) fields.origin_country = originCountry;

  return fields;
}

const CONSUMABLE_CUSTOM_FIELD_EXTRACTORS: Readonly<
  Record<string, (title: string) => ServiceCustomFields>
> = {
  cosmetics: extractCosmeticsCustomFields,
  'mother-baby': extractMotherBabyCustomFields,
  supplements: extractSupplementsCustomFields,
};

/**
 * Extracts deterministic title-based `custom_fields` for Wave E3 consumable
 * categories (`cosmetics`, `mother-baby`, `supplements`).
 * Never fabricates `is_otc_safe` from a product title alone.
 */
export function extractConsumableCustomFields(
  categorySlug: string,
  title: string
): Record<string, string | number | boolean> {
  if (typeof title !== 'string' || typeof categorySlug !== 'string') return {};
  const extractor = Object.hasOwn(CONSUMABLE_CUSTOM_FIELD_EXTRACTORS, categorySlug)
    ? CONSUMABLE_CUSTOM_FIELD_EXTRACTORS[categorySlug]
    : undefined;
  if (!extractor) return {};
  const normalizedTitle = stripControlChars(title.slice(0, MAX_CONSUMABLE_EXTRACTION_TITLE_LEN * 4))
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CONSUMABLE_EXTRACTION_TITLE_LEN);
  if (!normalizedTitle) return {};
  return extractor(normalizedTitle);
}

const MONITOR_RESPONSE_TIME_RE =
  /(?<![\p{L}\d.])(\d{1,2}(?:[.,]\d{1,3})?)\s{0,2}ms(?![\p{L}\d])/giu;
const MONITOR_CURVED_RADIUS_RE =
  /(?<![\p{L}\d])(?:800|1000|1200|1500|1800|1900|2300|3000|3800)r(?![\p{L}\d])/iu;
const MONITOR_CURVED_EXPLICIT_RE =
  /(?<![\p{L}\d])(?:curved|m[aà]n\s{1,2}(?:h[iì]nh\s{1,2})?(?:gaming\s{1,2})?cong|thi[eế]t\s{1,2}k[eế]\s{1,2}cong|[đd][oộ]\s{1,2}cong|si[eê]u\s{1,2}cong)(?!\s{1,2}(?:ngh[eệ]|nghi[eệ]p|su[aấ]t|th[aá]i|ty|k[eế]t|usb|hdmi|dp|displayport|s[aạ]c|ngu[oồ]n))(?![\p{L}\d])/iu;
const MONITOR_CURVED_STANDALONE_RE = /(?<![\p{L}\d])cong(?![\p{L}\d])/giu;
const MONITOR_CURVED_FALSE_PREFIX_RE =
  /(?:c[oổ]ng|gia|th[aà]nh|ph[aâ]n|thi|t[aấ]n|t[oổ]ng|ch[oố]ng)\s{0,2}$/iu;
const MONITOR_CURVED_FALSE_TRAILING_RE =
  /^\s{0,2}(?:ngh[eệ]|nghi[eệ]p|su[aấ]t|th[aá]i|ty|t[aá]c|c[uụ]|b[oố]|khai|ch[uứ]c|k[eế]t|usb|hdmi|dp|displayport|type|s[aạ]c|ngu[oồ]n|v[aà]o|ra|[aâ]m|lan|audio|m[aạ]ng)(?![\p{L}\d])/iu;
const MONITOR_FLAT_RE =
  /(?<![\p{L}\d])(?:m[aà]n\s{1,2}(?:h[iì]nh\s{1,2})?(?:gaming\s{1,2})?ph[aẳ]ng|thi[eế]t\s{1,2}k[eế]\s{1,2}ph[aẳ]ng|flat[\s-]{1,2}(?:screen|monitor|panel|display))(?![\p{L}\d])/iu;
const MONITOR_USB_C_PD_PREFIX_RE =
  /(?<![\p{L}\d])(?:(?:usb[\s-]{0,2})?type[\s-]{0,2}c(?:\s{0,2}(?:\(\s{0,2})?(?:pd|power\s{1,2}delivery|s[aạ]c(?:\s{1,2}ng[uư][oợ]c)?)\s{0,2}\)?)?|usb[\s-]{0,2}c(?:\s{0,2}(?:\(\s{0,2})?(?:pd|power\s{1,2}delivery|s[aạ]c(?:\s{1,2}ng[uư][oợ]c)?)\s{0,2}\)?)?|power\s{1,2}delivery|pd|s[aạ]c\s{1,2}ng[uư][oợ]c(?:\s{1,2}(?:usb[\s-]{0,2})?type[\s-]{0,2}c|\s{1,2}usb[\s-]{0,2}c)?)\s{0,2}[:=-]?\s{0,2}(\d{2,3})\s{0,2}w(?![\p{L}\d])/giu;
const MONITOR_USB_C_PD_POSTFIX_RE =
  /(?<![\p{L}\d])(\d{2,3})\s{0,2}w\s{0,2}(?:usb[\s-]{0,2}(?:type[\s-]{0,2})?c(?:\s{0,2}pd)?|type[\s-]{0,2}c(?:\s{0,2}pd)?|pd|power\s{1,2}delivery)(?![\p{L}\d])/giu;

function extractMonitorResponseTimeMs(ownTitle: string): number | undefined {
  for (const match of ownTitle.matchAll(MONITOR_RESPONSE_TIME_RE)) {
    const val = parseBoundedNumber(match[1], 0.01, 50);
    if (val !== undefined) return val;
  }
  return undefined;
}

function extractMonitorCurvedFlag(ownTitle: string): boolean | undefined {
  if (MONITOR_CURVED_RADIUS_RE.test(ownTitle) || MONITOR_CURVED_EXPLICIT_RE.test(ownTitle)) {
    return true;
  }
  for (const match of ownTitle.matchAll(MONITOR_CURVED_STANDALONE_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const prefix = ownTitle.slice(Math.max(0, start - 16), start);
    const trailing = ownTitle.slice(end, end + 20);
    if (
      !MONITOR_CURVED_FALSE_PREFIX_RE.test(prefix) &&
      !MONITOR_CURVED_FALSE_TRAILING_RE.test(trailing)
    ) {
      return true;
    }
  }
  if (MONITOR_FLAT_RE.test(ownTitle)) {
    return false;
  }
  return undefined;
}

function extractMonitorUsbCPdWatts(ownTitle: string): number | undefined {
  for (const pattern of [MONITOR_USB_C_PD_PREFIX_RE, MONITOR_USB_C_PD_POSTFIX_RE]) {
    for (const match of ownTitle.matchAll(pattern)) {
      const watts = Number.parseInt(match[1] ?? '', 10);
      if (Number.isInteger(watts) && watts >= 15 && watts <= 240) {
        return watts;
      }
    }
  }
  return undefined;
}

function extractMonitorCustomFields(
  normalizedTitle: string,
  screenSize?: number | null
): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const ownTitle = prepareMonitorOwnTitle(normalizedTitle);
  if (!ownTitle) return fields;

  const resolvedSize =
    screenSize === undefined
      ? extractMonitorScreenSizeFromOwnTitle(ownTitle)
      : typeof screenSize === 'number' &&
          Number.isFinite(screenSize) &&
          screenSize > 0 &&
          screenSize <= 120
        ? screenSize
        : null;
  if (resolvedSize !== null) {
    fields.size_inch = resolvedSize;
  }

  const displaySpecs = extractMonitorDisplaySpecs(normalizedTitle, resolvedSize);
  if (displaySpecs.display?.type) {
    fields.panel_type = displaySpecs.display.type;
  }
  if (displaySpecs.display?.resolution) {
    fields.resolution = displaySpecs.display.resolution;
  }
  if (displaySpecs.display?.refresh_rate_hz !== undefined) {
    fields.refresh_rate_hz = displaySpecs.display.refresh_rate_hz;
  }

  const responseTimeMs = extractMonitorResponseTimeMs(ownTitle);
  if (responseTimeMs !== undefined) {
    fields.response_time_ms = responseTimeMs;
  }

  const curved = extractMonitorCurvedFlag(ownTitle);
  if (curved !== undefined) {
    fields.curved = curved;
  }

  const usbCPdW = extractMonitorUsbCPdWatts(ownTitle);
  if (usbCPdW !== undefined) {
    fields.usb_c_pd_w = usbCPdW;
  }

  return fields;
}

const CAMERA_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:m[aá]y\s{1,2}[aả]nh\s{1,2})?(?:ch[uụ]p\s{1,2}l[aấ]y\s{1,2}li[eề]n|instant\s{1,2}cam(?:era)?|instax)(?![\p{L}\d])/iu,
    'instant',
  ],
  [
    /(?<![\p{L}\d])(?:camera\s{1,2}h[aà]nh\s{1,2}[đd][oộ]ng|m[aá]y\s{1,2}quay\s{1,2}h[aà]nh\s{1,2}[đd][oộ]ng|action[\s-]{0,2}cam(?:era)?|gopro\s{1,2}hero|osmo\s{1,2}action)(?![\p{L}\d])/iu,
    'action_cam',
  ],
  [
    /(?<![\p{L}\d])(?:camera\s{1,2}360|m[aá]y\s{1,2}quay\s{1,2}360|360[\s-]{0,2}(?:degree\s{1,2})?cam(?:era)?)(?![\p{L}\d])/iu,
    '360_camera',
  ],
  [
    /(?<![\p{L}\d])(?:m[aá]y\s{1,2}quay\s{1,2}[đd]i[eệ]n\s{1,2}[aả]nh|cinema\s{1,2}cam(?:era)?|cinema\s{1,2}line)(?![\p{L}\d])/iu,
    'cinema',
  ],
  [
    /(?<![\p{L}\d])(?:kh[oô]ng\s{1,2}g[uư][oơ]ng\s{1,2}l[aậ]t|mirrorless)(?![\p{L}\d])/iu,
    'mirrorless',
  ],
  [/(?<![\p{L}\d])(?:dslr|(?<!kh[oô]ng\s{1,2})g[uư][oơ]ng\s{1,2}l[aậ]t)(?![\p{L}\d])/iu, 'dslr'],
  [
    /(?<![\p{L}\d])(?:m[aá]y\s{1,2}[aả]nh\s{1,2})?medium\s{1,2}format(?![\p{L}\d])/iu,
    'medium_format',
  ],
  [
    /(?<![\p{L}\d])(?:m[aá]y\s{1,2}(?:[aả]nh|quay)\s{1,2}(?:quay\s{1,2})?vlog|vlog(?:ging)?\s{1,2}cam(?:era)?|(?:dji\s{1,2})?osmo\s{1,2}pocket|dji\s{1,2}pocket)(?![\p{L}\d])/iu,
    'vlog',
  ],
  [
    /(?<![\p{L}\d])(?:m[aá]y\s{1,2}[aả]nh\s{1,2}(?:compact|du\s{1,2}l[iị]ch|b[oỏ]\s{1,2}t[uú]i)|compact\s{1,2}cam(?:era)?|point[\s-]{0,2}(?:&|and)[\s-]{0,2}shoot|compact(?!\s{0,2}flash))(?![\p{L}\d])/iu,
    'compact',
  ],
];

const CAMERA_SENSOR_FORMAT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])medium\s{1,2}format(?![\p{L}\d])/iu, 'medium_format'],
  [
    /(?<![\p{L}\d])(?:full[\s-]{0,2}frame|c[aả]m\s{1,2}bi[eế]n\s{1,2}35\s{0,2}mm)(?![\p{L}\d])/iu,
    'full_frame',
  ],
  [
    /(?<![\p{L}\d])(?:aps[\s-]{0,2}c|c[aả]m\s{1,2}bi[eế]n\s{1,2}crop|super\s{1,2}35)(?![\p{L}\d])/iu,
    'aps_c',
  ],
  [/(?<![\p{L}\d])(?:micro\s{1,2}four\s{1,2}thirds|m4\/3|mft)(?![\p{L}\d])/iu, 'micro_four_thirds'],
  [
    /(?<![\p{L}\d])(?:c[aả]m\s{1,2}bi[eế]n\s{1,2}|sensor\s{1,2})?1\/1\.3[\s-]{0,2}(?:inch(?:es)?|in\b|")(?![\p{L}\d])/iu,
    '1_1_3_inch',
  ],
  [
    /(?<![\p{L}\d./])(?:(?:c[aả]m\s{1,2}bi[eế]n\s{1,2}|sensor\s{1,2})?1(?:\.0)?[\s-]{0,2}(?:inch(?:es)?|type)|(?:c[aả]m\s{1,2}bi[eế]n|sensor)\s{1,2}1(?:\.0)?\s{0,2}")(?![\p{L}\d])/iu,
    '1_inch',
  ],
];

const CAMERA_LENS_MOUNT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:ng[aà]m\s{1,2}(?:sony\s{1,2})?f?e|f?e[\s-]{1,2}mount|sony\s{1,2}fe|(?:kit|lens|[oố]ng\s{1,2}k[ií]nh)\s{1,2}(?:fe|e(?:\s{1,2}pz)?)\s{1,2}\d{1,3}(?:-\d{1,3})?\s{0,2}mm)(?![\p{L}\d])/iu,
    'E-mount',
  ],
  [
    /(?<![\p{L}\d])(?:ng[aà]m\s{1,2}(?:canon\s{1,2})?rf(?:-?s)?|rf(?:-?s)?[\s-]{1,2}mount|(?:(?:kit|lens|[oố]ng\s{1,2}k[ií]nh)\s{1,2})?rf(?:-?s)?\s{1,2}\d{1,3}(?:-\d{1,3})?\s{0,2}mm)(?![\p{L}\d])/iu,
    'RF',
  ],
  [
    /(?<![\p{L}\d])(?:ng[aà]m\s{1,2}(?:nikon\s{1,2})?z|z[\s-]{1,2}mount|nikkor\s{1,2}z|(?:kit|lens|[oố]ng\s{1,2}k[ií]nh)\s{1,2}z(?:\s{1,2}dx)?\s{1,2}\d{1,3}(?:-\d{1,3})?\s{0,2}mm)(?![\p{L}\d])/iu,
    'Z-mount',
  ],
  [
    /(?<![\p{L}\d])(?:ng[aà]m\s{1,2}(?:fuji(?:film)?\s{1,2})?x|x[\s-]{1,2}mount|(?:fujinon\s{1,2})?x[fc]\s{1,2}\d{1,3}(?:-\d{1,3})?\s{0,2}mm)(?![\p{L}\d])/iu,
    'X-mount',
  ],
  [
    /(?<![\p{L}\d])(?:ng[aà]m\s{1,2}(?:mft|m4\/3)|(?:mft|m4\/3)[\s-]{1,2}mount|mft)(?![\p{L}\d])/iu,
    'MFT',
  ],
  [/(?<![\p{L}\d])(?:ng[aà]m\s{1,2}l|l[\s-]{1,2}mount)(?![\p{L}\d])/iu, 'L-mount'],
  [
    /(?<![\p{L}\d])(?:ng[aà]m\s{1,2}(?:canon\s{1,2})?ef-?m|ef-?m[\s-]{1,2}mount|(?:(?:kit|lens|[oố]ng\s{1,2}k[ií]nh)\s{1,2})?ef-?m\s{1,2}\d{1,3}(?:-\d{1,3})?\s{0,2}mm)(?![\p{L}\d])/iu,
    'EF-M',
  ],
  [
    /(?<![\p{L}\d])(?:ng[aà]m\s{1,2}(?:canon\s{1,2})?ef(?:-?s)?|ef(?:-?s)?[\s-]{1,2}mount|(?:(?:kit|lens|[oố]ng\s{1,2}k[ií]nh)\s{1,2})?ef(?:-?s)?\s{1,2}\d{1,3}(?:-\d{1,3})?\s{0,2}mm)(?![\p{L}\d])/iu,
    'EF',
  ],
  [/(?<![\p{L}\d])(?:ng[aà]m\s{1,2}g|g[\s-]{1,2}mount)(?![\p{L}\d])/iu, 'G-mount'],
];

const CAMERA_MEGAPIXELS_RE =
  /(?<![\p{L}\d.])(\d{1,3}(?:[.,]\d{1,2})?)\s{0,2}(?:mp|mpx|megapixels?)(?![\p{L}\d])/giu;
const CAMERA_VIDEO_K_RE =
  /(?<![\p{L}\d.])(8|6\.2|6|5\.7|5\.3|4|2\.7)k(?:\s{0,2}[/@]?\s{0,2}(\d{2,3})\s{0,2}(?:fps|p)|(\d{2,3}))?(?![\p{L}\d])/giu;
const CAMERA_VIDEO_FHD_RE =
  /(?<![\p{L}\d])(?:full[\s-]{0,2}hd|fhd|1080p)(?:\s{0,2}[/@]?\s{0,2}(\d{2,3})\s{0,2}(?:fps|p))?(?![\p{L}\d])/giu;
const CAMERA_VIDEO_RES_RANKS: Readonly<Record<string, number>> = {
  '8K': 80,
  '6.2K': 62,
  '6K': 60,
  '5.7K': 57,
  '5.3K': 53,
  '4K': 40,
  '2.7K': 27,
  'Full HD': 10,
};
const CAMERA_IBIS_PHRASE =
  /(?:ibis|in[\s-]{0,2}body\s{1,2}(?:image\s{1,2})?stabilization|5[\s-]{0,2}axis\s{1,2}(?:in[\s-]{0,2}body\s{1,2})?(?:image\s{1,2})?stabilization|ch[oố]ng\s{1,2}rung\s{1,2}(?:(?:trong\s{1,2})?th[aâ]n\s{1,2}m[aá]y|5\s{1,2}tr[uụ]c|c[aả]m\s{1,2}bi[eế]n))/iu;
const CAMERA_IBIS_NEGATED_RE = new RegExp(
  `(?<![\\p{L}\\d])(?:(?:no|without|kh[oô]ng(?:\\s{1,2}(?:c[oó]|trang\\s{1,2}b[iị]))?)\\s{1,2}|non(?:\\s{1,2}|-\\s{0,1}))${CAMERA_IBIS_PHRASE.source}(?![\\p{L}\\d])`,
  'iu'
);
const CAMERA_IBIS_POSITIVE_RE = new RegExp(
  `(?<![\\p{L}\\d])${CAMERA_IBIS_PHRASE.source}(?![\\p{L}\\d])`,
  'iu'
);

function extractCameraMegapixels(ownTitle: string): number | undefined {
  for (const match of ownTitle.matchAll(CAMERA_MEGAPIXELS_RE)) {
    const val = parseBoundedNumber(match[1], 1, 400);
    if (val !== undefined) return val;
  }
  return undefined;
}

function extractCameraVideoResolution(ownTitle: string): string | undefined {
  let best: { rank: number; fps: number; label: string } | undefined;
  const consider = (
    tier: string,
    rawFps: string | undefined,
    bareAttached: boolean,
    end: number
  ) => {
    const rank = CAMERA_VIDEO_RES_RANKS[tier] ?? 0;
    let fps = 0;
    if (rawFps && !(bareAttached && ownTitle.slice(end).startsWith('-'))) {
      const parsedFps = Number.parseInt(rawFps, 10);
      if (Number.isInteger(parsedFps) && parsedFps >= 24 && parsedFps <= 240) {
        fps = parsedFps;
      }
    }
    const label = fps > 0 ? `${tier} ${fps}fps` : tier;
    if (!best || rank > best.rank || (rank === best.rank && fps > best.fps)) {
      best = { rank, fps, label };
    }
  };

  for (const match of ownTitle.matchAll(CAMERA_VIDEO_K_RE)) {
    const tier = `${match[1]!}K`;
    const end = (match.index ?? 0) + match[0].length;
    consider(tier, match[2] ?? match[3], Boolean(!match[2] && match[3]), end);
  }
  for (const match of ownTitle.matchAll(CAMERA_VIDEO_FHD_RE)) {
    const end = (match.index ?? 0) + match[0].length;
    consider('Full HD', match[1], false, end);
  }

  return best?.label;
}

function extractCameraIbisFlag(ownTitle: string): boolean | undefined {
  if (CAMERA_IBIS_NEGATED_RE.test(ownTitle)) {
    return false;
  }
  if (CAMERA_IBIS_POSITIVE_RE.test(ownTitle)) {
    return true;
  }
  return undefined;
}

function extractCameraCustomFields(normalizedTitle: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const ownTitle = stripServiceMentions(
    ownProductPart(stripConsumableGiftClauses(normalizeCameraKitPrefix(normalizedTitle)))
  );
  if (!ownTitle) return fields;

  const cameraType = matchFirstRule(ownTitle, CAMERA_TYPE_RULES);
  if (cameraType) fields.camera_type = cameraType;

  const sensorFormat = matchFirstRule(ownTitle, CAMERA_SENSOR_FORMAT_RULES);
  if (sensorFormat) fields.sensor_format = sensorFormat;

  const megapixels = extractCameraMegapixels(ownTitle);
  if (megapixels !== undefined) fields.megapixels = megapixels;

  const videoResolution = extractCameraVideoResolution(ownTitle);
  if (videoResolution) fields.video_resolution = videoResolution;

  const lensMount = matchFirstRule(ownTitle, CAMERA_LENS_MOUNT_RULES);
  if (lensMount) fields.lens_mount = lensMount;

  const ibis = extractCameraIbisFlag(ownTitle);
  if (ibis !== undefined) fields.ibis = ibis;

  return fields;
}

const HARDWARE_CUSTOM_FIELD_EXTRACTORS: Readonly<
  Record<string, (title: string, screenSize?: number | null) => ServiceCustomFields>
> = {
  monitors: extractMonitorCustomFields,
  cameras: extractCameraCustomFields,
};

/**
 * Extracts deterministic title-based `custom_fields` for Wave E6 hardware
 * categories (`monitors`, `cameras`).
 * For `monitors`, coordinates `size_inch`, `panel_type`, `resolution`, and
 * `refresh_rate_hz` with `extractMonitorDisplaySpecs`.
 */
export function extractHardwareCustomFields(
  categorySlug: string,
  title: string,
  screenSize?: number | null
): Record<string, string | number | boolean> {
  if (typeof title !== 'string' || typeof categorySlug !== 'string') return {};
  const extractor = Object.hasOwn(HARDWARE_CUSTOM_FIELD_EXTRACTORS, categorySlug)
    ? HARDWARE_CUSTOM_FIELD_EXTRACTORS[categorySlug]
    : undefined;
  if (!extractor) return {};
  const normalizedTitle = normalizeHardwareTitle(title);
  if (!normalizedTitle) return {};
  return extractor(normalizedTitle, screenSize);
}

const BANK_BRAND_TITLE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bcake\s*by\s*vpbank\b/i, 'Cake by VPBank'],
  [/\bvietcombank\b|\bvcb\b/i, 'Vietcombank'],
  [/\bacb\b/i, 'ACB'],
  [/techcombank|\btcb\b/i, 'Techcombank'],
  [/\bbidv\b/i, 'BIDV'],
  [/vietinbank/i, 'VietinBank'],
  [/\bagribank\b/i, 'Agribank'],
  [/\bmbbank\b|\bmb\s*bank\b/i, 'MB Bank'],
  [/tpbank/i, 'TPBank'],
  [/vpbank/i, 'VPBank'],
  [/\bvib\b/i, 'VIB'],
  [/\bhsbc\b/i, 'HSBC'],
  [/\bshinhan(?:\s*bank)?\b/i, 'Shinhan Bank'],
  [/\bsacombank\b/i, 'Sacombank'],
  [/\beximbank\b/i, 'Eximbank'],
  [/\bhdbank\b|\bhd\s*bank\b/i, 'HDBank'],
  [/\bocb\b/i, 'OCB'],
  [/\bmsb\b/i, 'MSB'],
  [/\bseabank\b|\bsea\s*bank\b/i, 'SeABank'],
  [/\bstandard\s*chartered\b/i, 'Standard Chartered'],
  [/\buob\b/i, 'UOB'],
  [/\bshb\b/i, 'SHB'],
  [/\blpbank\b|lienvietpostbank/i, 'LPBank'],
  [/\bnam\s*a\s*bank\b/i, 'Nam A Bank'],
  [/\bpvcombank\b/i, 'PVcomBank'],
  [/\bbac\s*a\s*bank\b/i, 'Bac A Bank'],
  [/\babbank\b/i, 'ABBank'],
  [/\bvietbank\b/i, 'VietBank'],
  [/\bbvbank\b|\bban\s*viet\b/i, 'BVBank'],
  [/\bkienlongbank\b/i, 'KienlongBank'],
  [/\bpgbank\b/i, 'PGBank'],
];

function detectBankBrandFromTitle(text: string): string | null {
  for (const [pattern, label] of BANK_BRAND_TITLE_PATTERNS) {
    if (pattern.test(text)) return label;
  }
  return null;
}

const MAX_REAL_ESTATE_ORG_EXTRACTION_TITLE_LEN = 256;

const REAL_ESTATE_ORG_PROMO_BRACKET_RE =
  /(?:\(|\[|【)\s{0,2}(?:t[aặ]ng|k[eè]m|qu[aà]|km|khuy[eế]n\s{1,2}m[aã]i|[uư]u\s{1,2}[đd][aã]i|promo|free\s{1,2}gift)[^()[\]【】]{0,120}(?:\)|\]|】)/giu;
const REAL_ESTATE_ORG_PROMO_TRAILING_RE =
  /(?<![\p{L}\d])(?:t[aặ]ng(?:\s{1,2}(?:k[eè]m|ngay))?|qu[aà]\s{1,2}t[aặ]ng|k[eè]m\s{1,2}qu[aà]|free\s{1,2}gift|khuy[eế]n\s{1,2}m[aã]i\s{0,2}:)(?![\p{L}\d])/iu;

function prepareRealEstateAndOrgTitle(title: string): string {
  const normalized = stripControlChars(title.slice(0, MAX_REAL_ESTATE_ORG_EXTRACTION_TITLE_LEN * 4))
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_REAL_ESTATE_ORG_EXTRACTION_TITLE_LEN);
  if (!normalized) return '';
  const withoutBrackets = normalized
    .replace(REAL_ESTATE_ORG_PROMO_BRACKET_RE, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  const idx = withoutBrackets.search(REAL_ESTATE_ORG_PROMO_TRAILING_RE);
  if (idx > 0) {
    return withoutBrackets.slice(0, idx).trim();
  }
  return withoutBrackets;
}

const REAL_ESTATE_PROPERTY_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:(?:[đd][aạ]i\s{1,2})?khu\s{1,2}[đd][oô]\s{1,2}th[iị]|k[đd]t|urban\s{1,2}area|township)(?![\p{L}\d])/iu,
    'urban_area',
  ],
  [
    /(?<![\p{L}\d])(?:khu\s{1,2}ngh[iỉ]\s{1,2}d[uư][oỡ]ng|b[đd]s\s{1,2}ngh[iỉ]\s{1,2}d[uư][oỡ]ng|ngh[iỉ]\s{1,2}d[uư][oỡ]ng|condotel|resort)(?![\p{L}\d])/iu,
    'resort',
  ],
  [
    /(?<![\p{L}\d])(?:office[\s-]{0,1}tel|shophouse\s{1,2}th[uư][oơ]ng\s{1,2}m[aạ]i|t[oổ]\s{1,2}h[oợ]p\s{1,2}th[uư][oơ]ng\s{1,2}m[aạ]i|trung\s{1,2}t[aâ]m\s{1,2}th[uư][oơ]ng\s{1,2}m[aạ]i|commercial\s{1,2}(?:complex|center|tower))(?![\p{L}\d])/iu,
    'officetel_commercial',
  ],
  [
    /(?<![\p{L}\d])(?:nh[aà]\s{1,2}ph[oố](?:\s{1,2}li[eề]n\s{1,2}k[eề])?|khu\s{1,2}bi[eệ]t\s{1,2}th[uự]|bi[eệ]t\s{1,2}th[uự]|li[eề]n\s{1,2}k[eề]|townhouses?|villas?)(?![\p{L}\d])/iu,
    'townhouse_villa',
  ],
  [
    /(?<![\p{L}\d])(?:chung\s{1,2}c[uư]|c[aă]n\s{1,2}h[oộ]\s{1,2}(?:chung\s{1,2}c[uư]|cao\s{1,2}c[aấ]p|h[aạ]ng\s{1,2}sang|d[iị]ch\s{1,2}v[uụ])|(?:d[uự]\s{1,2}[aá]n|khu|t[oò]a|th[aá]p)\s{1,2}c[aă]n\s{1,2}h[oộ]|apartments?|condominiums?|condos?)(?![\p{L}\d])/iu,
    'apartment',
  ],
];

const REAL_ESTATE_LEGAL_STATUS_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:[đd]ang\s{1,2}(?:l[aà]m|ch[oờ]|ho[aà]n\s{1,2}th[iị][eệ]n|c[aấ]p)\s{1,2}s[oổ]\s{1,2}h[oồ]ng|ch[uư]a\s{1,2}c[oó]\s{1,2}s[oổ]\s{1,2}h[oồ]ng|pink\s{1,2}book\s{1,2}in\s{1,2}progress|pending\s{1,2}pink\s{1,2}book)(?![\p{L}\d])/iu,
    'pink_book_in_progress',
  ],
  [
    /(?<![\p{L}\d])(?:[đd][aã]\s{1,2}c[oó]\s{1,2}s[oổ]\s{1,2}h[oồ]ng|(?<!(?:ch[uư]a|kh[oô]ng)\s{1,2})c[oó]\s{1,2}s[oổ]\s{1,2}h[oồ]ng|(?<!(?:ch[uư]a|kh[oô]ng)\s{1,2}(?:c[oó]\s{1,2})?)s[oổ]\s{1,2}h[oồ]ng\s{1,2}(?:l[aâ]u\s{1,2}d[aà]i|ri[eê]ng|trao\s{1,2}tay)|pink\s{1,2}book\s{1,2}(?:ready|issued))(?![\p{L}\d])/iu,
    'pink_book_ready',
  ],
  [
    /(?<![\p{L}\d])(?:s[oở]\s{1,2}h[uữ]u\s{1,2}50\s{0,2}n[aă]m|50[\s-]{0,2}year\s{1,2}ownership|50\s{1,2}n[aă]m\s{1,2}s[oở]\s{1,2}h[uữ]u)(?![\p{L}\d])/iu,
    'fifty_year_ownership',
  ],
  [
    /(?<![\p{L}\d])(?:h[oợ]p\s{1,2}[đd][oồ]ng\s{1,2}mua\s{1,2}b[aá]n|h[đd]mb|k[yý]\s{1,2}h[đd]mb|sales\s{1,2}(?:&|and)\s{1,2}purchase\s{1,2}agreement)(?![\p{L}\d])/iu,
    'spa_signed',
  ],
  [
    /(?<![\p{L}\d])(?:(?:[đd][aã]\s{1,2})?c[oó]\s{1,2}gi[aấ]y\s{1,2}ph[eé]p\s{1,2}x[aâ]y\s{1,2}d[uự]ng|gi[aấ]y\s{1,2}ph[eé]p\s{1,2}x[aâ]y\s{1,2}d[uự]ng|gpxd|construction\s{1,2}permit)(?![\p{L}\d])/iu,
    'construction_permit',
  ],
  [
    /(?<![\p{L}\d])(?:[đd]ang\s{1,2}ho[aà]n\s{1,2}thi[eệ]n\s{1,2}ph[aá]p\s{1,2}l[yý]|legal\s{1,2}review\s{1,2}in\s{1,2}progress|ph[aá]p\s{1,2}l[yý]\s{1,2}[đd]ang\s{1,2}x[eé]t\s{1,2}duy[eệ]t)(?![\p{L}\d])/iu,
    'in_review',
  ],
];

const REAL_ESTATE_TOTAL_AREA_HA_RE =
  /(?<![\p{L}\d.])(\d{1,5}(?:[.,]\d{1,3})?)\s{0,2}(?:ha|hecta(?:re)?s?)(?![\p{L}\d])/iu;
const REAL_ESTATE_DENSITY_RE =
  /(?<![\p{L}\d])(?:m[aậ]t\s{1,2}[đd][oộ]\s{1,2}(?:x[aâ]y\s{1,2}d[uự]ng|xd)|m[đd]xd|building\s{1,2}density|site\s{1,2}coverage)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(?:ch[iỉ]\s{1,2}|kho[aả]ng\s{1,2})?(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}%/iu;
const REAL_ESTATE_TOWERS_UNIT_RE =
  /(?<![\p{L}\d.])(\d{1,3})\s{0,2}(?:t[oò]a(?:\s{1,2}(?:th[aá]p|c[aă]n\s{1,2}h[oộ]|chung\s{1,2}c[uư]|nh[aà]))?|th[aá]p|blocks?|towers?)(?![\p{L}\d])/giu;
const REAL_ESTATE_TOWERS_LABEL_RE =
  /(?<![\p{L}\d])(?:s[oố]\s{1,2}t[oò]a(?:\s{1,2}th[aá]p)?|total\s{1,2}towers?)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(\d{1,3})(?![\p{L}\d])/iu;
const REAL_ESTATE_TOWERS_FALSE_PREFIX_RE = /(?:t[aầ]ng|floors?|l[aầ]u|s[oố]|n[oô]i)\s{0,2}$/iu;
const REAL_ESTATE_UNITS_RE =
  /(?<![\p{L}\d.])(\d{1,3}(?:[.,]\d{3}){1,2}|\d{2,6})\s{0,2}(?:c[aă]n\s{1,2}h[oộ]|c[aă]n|s[aả]n\s{1,2}ph[aẩ]m|n[eề]n|l[oô]\s{1,2}[đd][aấ]t|units?|apartments?|homes?)(?![\p{L}\d])/giu;
const REAL_ESTATE_HANDOVER_YEAR_RE =
  /(?<![\p{L}\d])(?:b[aà]n\s{1,2}giao(?:\s{1,2}(?:d[uự]\s{1,2}ki[eế]n|t[uừ]|n[aă]m|v[aà]o))?|handover(?:\s{1,2}(?:year|in|expected))?|expected\s{1,2}completion|completion\s{1,2}year)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(?:(?:qu[yý]\s{1,2}[1-4I]{1,3}|q[1-4]|th[aá]ng\s{1,2}\d{1,2}|t\d{1,2})\s{0,2}(?:[/-]\s{0,2}|n[aă]m\s{1,2})?)?(?:n[aă]m\s{1,2})?(199\d|20[0-4]\d)(?![\p{L}\d])/iu;
const REAL_ESTATE_MGMT_FEE_RE =
  /(?<![\p{L}\d])(?:ph[ií]\s{1,2}(?:qu[aả]n\s{1,2}l[yý]|ql)|management\s{1,2}fee|mgmt\s{1,2}fee)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(?:(?:n[aă]m\s{1,2})?(?:199\d|20[0-4]\d)\s{0,2}[:=-]\s{0,2})?(?:kho[aả]ng\s{1,2})?(\d{1,3}(?:[.,]\d{3}){1,2}|\d{1,6}(?:[.,]\d{1,2})?)\s{0,2}(k|ng[aà]n|ngh[iì]n|vn[dđ]|[dđ])?(?![\p{L}\d])/giu;
const REAL_ESTATE_PARKING_RATIO_RE =
  /(?<![\p{L}\d])(?:t[yỷ]\s{1,2}l[eệ]\s{1,2}(?:ch[oỗ]\s{1,2})?[đd][oỗ]\s{1,2}xe|ch[oỗ]\s{1,2}[đd][aậo][uũ]\s{1,2}xe|parking(?:\s{1,2}ratio)?)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}:\s{0,2}(\d{1,2}(?:[.,]\d{1,2})?)(?![\p{L}\d])/iu;
const REAL_ESTATE_PARKING_PER_UNIT_RE =
  /(?<![\p{L}\d])(?:t[yỷ]\s{1,2}l[eệ]\s{1,2}(?:ch[oỗ]\s{1,2})?[đd][oỗ]\s{1,2}xe|parking(?:\s{1,2}ratio)?)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(\d{1,2}(?:[.,]\d{1,2})?)\s{0,2}(ch[oỗ]|slots?|spaces?|xe)\s{0,2}\/\s{0,2}(c[aă]n|unit)(?![\p{L}\d])/iu;

function extractRealEstateProjectCustomFields(ownTitle: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};

  const propertyType = matchFirstRule(ownTitle, REAL_ESTATE_PROPERTY_TYPE_RULES);
  if (propertyType) fields.property_type = propertyType;

  const legalStatus = matchFirstRule(ownTitle, REAL_ESTATE_LEGAL_STATUS_RULES);
  if (legalStatus) fields.legal_status = legalStatus;

  const areaMatch = ownTitle.match(REAL_ESTATE_TOTAL_AREA_HA_RE);
  const totalAreaHa = parseBoundedNumber(areaMatch?.[1], 0.05, 10_000);
  if (totalAreaHa !== undefined) fields.total_area_ha = totalAreaHa;

  const densityMatch = ownTitle.match(REAL_ESTATE_DENSITY_RE);
  const densityPct = parseBoundedNumber(densityMatch?.[1], 1, 95);
  if (densityPct !== undefined) fields.building_density_pct = densityPct;

  for (const match of ownTitle.matchAll(REAL_ESTATE_TOWERS_UNIT_RE)) {
    const start = match.index ?? 0;
    const prefix = ownTitle.slice(Math.max(0, start - 16), start);
    if (REAL_ESTATE_TOWERS_FALSE_PREFIX_RE.test(prefix)) continue;
    const towers = Number.parseInt(match[1] ?? '', 10);
    if (Number.isInteger(towers) && towers >= 1 && towers <= 200) {
      fields.total_towers = towers;
      break;
    }
  }
  if (fields.total_towers === undefined) {
    const labelMatch = ownTitle.match(REAL_ESTATE_TOWERS_LABEL_RE);
    const towers = Number.parseInt(labelMatch?.[1] ?? '', 10);
    if (Number.isInteger(towers) && towers >= 1 && towers <= 200) {
      fields.total_towers = towers;
    }
  }

  for (const match of ownTitle.matchAll(REAL_ESTATE_UNITS_RE)) {
    const rawNum = match[1] ?? '';
    const units = GROUPED_THOUSANDS_RE.test(rawNum)
      ? Number.parseInt(rawNum.replace(/[.,]/g, ''), 10)
      : Number.parseInt(rawNum, 10);
    if (Number.isInteger(units) && units >= 10 && units <= 200_000) {
      fields.total_units = units;
      break;
    }
  }

  const handoverMatch = ownTitle.match(REAL_ESTATE_HANDOVER_YEAR_RE);
  if (handoverMatch?.[1]) {
    const year = Number.parseInt(handoverMatch[1], 10);
    if (Number.isInteger(year) && year >= 1990 && year <= 2040) {
      fields.handover_year = year;
    }
  }

  for (const match of ownTitle.matchAll(REAL_ESTATE_MGMT_FEE_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const prefix = ownTitle.slice(Math.max(0, start - 20), start);
    const trailing = ownTitle.slice(end, end + 16);
    if (/(?:mi[eễ]n|t[aặ]ng|free)\s{0,4}$/iu.test(prefix)) continue;
    const rawNum = match[1] ?? '';
    const rawUnit = match[2]?.toLowerCase() ?? '';
    if (!rawUnit && /^\s{0,2}(?:n[aă]m|th[aá]ng|years?|months?)(?![\p{L}\d])/iu.test(trailing)) {
      continue;
    }
    if (
      !rawUnit &&
      /^(?:199\d|20[0-4]\d)$/.test(rawNum) &&
      !/^\s{0,2}\/\s{0,2}m\s{0,1}[2²]/iu.test(trailing)
    ) {
      continue;
    }
    let fee: number;
    if (
      rawUnit === 'k' ||
      rawUnit === 'ngàn' ||
      rawUnit === 'ngan' ||
      rawUnit === 'nghìn' ||
      rawUnit === 'nghin'
    ) {
      const parsed = Number.parseFloat(rawNum.replace(',', '.'));
      fee = Number.isFinite(parsed) ? Math.round(parsed * 1_000) : NaN;
    } else if (GROUPED_THOUSANDS_RE.test(rawNum)) {
      fee = Number.parseInt(rawNum.replace(/[.,]/g, ''), 10);
    } else {
      const parsed = Number.parseFloat(rawNum.replace(',', '.'));
      fee = Number.isFinite(parsed) ? Math.round(parsed) : NaN;
    }
    if (Number.isInteger(fee) && fee >= 1_000 && fee <= 200_000) {
      fields.management_fee_vnd_m2 = fee;
      break;
    }
  }

  const ratioMatch = ownTitle.match(REAL_ESTATE_PARKING_RATIO_RE);
  if (ratioMatch?.[1] && ratioMatch[2]) {
    const left = parseBoundedNumber(ratioMatch[1], 0.1, 50);
    const right = parseBoundedNumber(ratioMatch[2], 0.1, 50);
    if (left !== undefined && right !== undefined) {
      fields.parking_ratio = `${left}:${right}`;
    }
  } else {
    const perUnitMatch = ownTitle.match(REAL_ESTATE_PARKING_PER_UNIT_RE);
    if (perUnitMatch?.[1] && perUnitMatch[2] && perUnitMatch[3]) {
      const val = parseBoundedNumber(perUnitMatch[1], 0.1, 20);
      if (val !== undefined) {
        fields.parking_ratio = `${val} ${perUnitMatch[2].toLowerCase()}/${perUnitMatch[3].toLowerCase()}`;
      }
    }
  }

  return fields;
}

const ORG_EXCHANGE_TICKER_RE =
  /(?<![\p{L}\d])(HOSE|HSX|HNX|UPCOM|NYSE|NASDAQ)\s{0,2}:\s{0,2}([A-Z][A-Z0-9]{1,5})(?![\p{L}\d])/giu;
const ORG_LABELED_TICKER_RE =
  /(?<![\p{L}\d])(?:m[aã]\s{1,2}(?:ck|ch[uứ]ng\s{1,2}kho[aá]n)|stock\s{1,2}ticker|ticker)\s{0,2}[:=-]\s{0,2}(?:(HOSE|HSX|HNX|UPCOM|NYSE|NASDAQ)\s{0,2}[:\s]\s{0,2})?([A-Z][A-Z0-9]{1,5})(?![\p{L}\d])/giu;
const ORG_FOUNDED_YEAR_RE =
  /(?<![\p{L}\d])(?:th[aà]nh\s{1,2}l[aậ]p(?:\s{1,2}n[aă]m)?|founded(?:\s{1,2}in)?|established(?:\s{1,2}in)?|est\.?|since)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(?:n[aă]m\s{1,2})?(19\d{2}|20[0-3]\d)(?![\p{L}\d])/iu;
const ORG_HEADQUARTERS_RE =
  /(?<![\p{L}\d])(?:tr[uụ]\s{1,2}s[oở](?:\s{1,2}ch[ií]nh)?|headquarters|hq)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4}(?:t[aạ]i\s{1,2}|[oở]\s{1,2}|in\s{1,2}|at\s{1,2})?)([^\s()[\]【】|;/][^\n\r()[\]【】|;/]{1,79})/iu;
const ORG_HQ_TRAILING_FIELD_RE =
  /(?:\s*,\s*|\s+)(?:th[aà]nh\s{1,2}l[aậ]p|founded|established|est\.?(?=\s{0,2}[:=-]?\s{0,2}\d)|since(?=\s{1,2}\d)|m[aã]\s{1,2}(?:ck|nh|ng[aâ]n\s{1,2}h[aà]ng|ch[uứ]ng\s{1,2}kho[aá]n)|stock\s{1,2}ticker|ticker|hose|hsx|hnx|upcom|nyse|nasdaq|hotline|t[oổ]ng\s{1,2}[đd][aà]i|call\s{1,2}center|sla(?=\s{0,4}[:=-]?\s{0,4}\d)|tier[\s-]{0,2}(?:3|iii)|ipv6|support(?=\s{1,2}24\s*\/\s*7)|24\s*\/\s*7|asn(?=\s{0,4}[:=-]|\s{1,4}AS\d)|datacenter|(?:(?:kh[oô]ng(?:\s{1,2}(?:c[oó]|tham\s{1,2}gia))?|ch[uư]a\s{1,2}tham\s{1,2}gia|no|without)\s{1,2})?(?:b[aả]o\s{1,2}hi[eể]m|bhtg|deposit\s{1,2}insurance)|ti[eê]u\s{1,2}chu[aẩ]n|operating\s{1,2}standard|ngu[oồ]n\s{1,2}g[oố]c|li[eê]n\s{1,2}doanh|joint[\s-]{1,2}venture|trong\s{1,2}n[uư][oơớ]c|n[uư][oơớ]c\s{1,2}ngo[aà]i|domestic(?=\s{1,2}(?:origin|enterprise|company|developer|brand|chain)|$)|foreign(?=\s{1,2}(?:owned|enterprise|company|developer|brand|chain)|$))(?![\p{L}\d])/iu;

function extractOrgStockTicker(ownTitle: string): string | undefined {
  for (const match of ownTitle.matchAll(ORG_EXCHANGE_TICKER_RE)) {
    const exchange = match[1]?.toUpperCase();
    const symbol = match[2];
    if (exchange && symbol && /^[A-Z][A-Z0-9]{1,5}$/.test(symbol)) {
      return `${exchange}: ${symbol}`;
    }
  }
  for (const match of ownTitle.matchAll(ORG_LABELED_TICKER_RE)) {
    const exchange = match[1]?.toUpperCase();
    const symbol = match[2];
    if (symbol && /^[A-Z][A-Z0-9]{1,5}$/.test(symbol)) {
      return exchange ? `${exchange}: ${symbol}` : symbol;
    }
  }
  return undefined;
}

function extractOrgFoundedYear(ownTitle: string): number | undefined {
  const match = ownTitle.match(ORG_FOUNDED_YEAR_RE);
  if (!match?.[1]) return undefined;
  const year = Number.parseInt(match[1], 10);
  return Number.isInteger(year) && year >= 1900 && year <= 2030 ? year : undefined;
}

function extractOrgHeadquarters(ownTitle: string): string | undefined {
  const match = ownTitle.match(ORG_HEADQUARTERS_RE);
  const raw = match?.[1];
  if (!raw) return undefined;
  const beforeDash = raw.split(/\s+-\s+/)[0] ?? raw;
  const trailingIdx = beforeDash.search(ORG_HQ_TRAILING_FIELD_RE);
  const clipped = trailingIdx > 0 ? beforeDash.slice(0, trailingIdx) : beforeDash;
  const cleaned = trimTrailingCharSet(clipped.replace(/\s+/g, ' '), ',.:;').trim();
  if (cleaned.length < 2 || cleaned.length > 80) return undefined;
  if (!/\p{L}{2}/u.test(cleaned)) return undefined;
  if (/^(?:https?:\/\/|www\.)/i.test(cleaned)) return undefined;
  if (/^(?:1[89]00|02\d|\+84)\b/.test(cleaned)) return undefined;
  if (/^(?:hose|hsx|hnx|upcom)\s*:/i.test(cleaned)) return undefined;
  return cleaned;
}

const BANK_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:ng[aâ]n\s{1,2}h[aà]ng\s{1,2}(?:thu[aầ]n\s{1,2})?s[oố]|digital\s{1,2}bank|neobank)(?![\p{L}\d])/iu,
    'digital_bank',
  ],
  [
    /(?<![\p{L}\d])(?:ng[aâ]n\s{1,2}h[aà]ng\s{1,2}(?:100%\s{1,2}v[oố]n\s{1,2})?n[uư][oơớ]c\s{1,2}ngo[aà]i|wholly\s{1,2}foreign[\s-]{1,2}owned\s{1,2}bank|foreign\s{1,2}bank)(?![\p{L}\d])/iu,
    'foreign',
  ],
  [
    /(?<![\p{L}\d])(?:ng[aâ]n\s{1,2}h[aà]ng\s{1,2}(?:th[uư][oơ]ng\s{1,2}m[aạ]i\s{1,2})?nh[aà]\s{1,2}n[uư][oớ]c|state[\s-]{1,2}owned(?:\s{1,2}commercial)?\s{1,2}bank)(?![\p{L}\d])/iu,
    'state_owned',
  ],
  [
    /(?<![\p{L}\d])(?:ng[aâ]n\s{1,2}h[aà]ng\s{1,2}(?:th[uư][oơ]ng\s{1,2}m[aạ]i\s{1,2}c[oổ]\s{1,2}ph[aầ]n|tmcp)|joint[\s-]{1,2}stock(?:\s{1,2}commercial)?\s{1,2}bank)(?![\p{L}\d])/iu,
    'joint_stock',
  ],
];

const BANK_CODE_LABELED_RE =
  /(?<![\p{L}\d])(?:m[aã]\s{1,2}(?:ng[aâ]n\s{1,2}h[aà]ng|nh)|bank\s{1,2}code)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})([A-Z]{2,8})(?![\p{L}\d])/giu;
const BANK_CODE_ALLOWLIST_RE =
  /(?<![\p{L}\d])(VCB|TCB|ACB|BIDV|VPB|CTG|MBB|MB|TPB|SHB|STB|HDB|VIB|MSB|OCB|LPB|EIB|SSB|BAB|NAB|ABB|BVB|KLB|NVB|PGB|SGB|VAB|VBB|SCB|HSBC|UOB|CIMB|VBA)(?![\p{L}\d])/gu;
const BANK_HOTLINE_LABELED_RE =
  /(?<![\p{L}\d])(?:t[oổ]ng\s{1,2}[đd][aà]i(?:\s{1,2}h[oỗ]\s{1,2}tr[oợ])?|hotline|cskh|tel|call\s{1,2}center)(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})((?:1[89]00|\+84|02\d)[0-9 .-]{4,14}\d)(?![\p{L}\d])/iu;
const BANK_HOTLINE_TOLLFREE_RE =
  /(?<![\p{L}\d.])(1[89]00(?:[\s.-]\d{2,4}){1,2}|1[89]00\d{4,6})(?![\p{L}\d])/gu;
const BANK_YEAR_RANGE_RE = /^(?:18|19)\d{2}\s*-\s*(?:18|19|20)\d{2}$/;
const BANK_DEPOSIT_INSURANCE_NEGATED_RE =
  /(?<![\p{L}\d])(?:kh[oô]ng(?:\s{1,2}(?:c[oó]|tham\s{1,2}gia))?|ch[uư]a\s{1,2}tham\s{1,2}gia|no|without)\s{1,2}(?:b[aả]o\s{1,2}hi[eể]m\s{1,2}ti[eề]n\s{1,2}g[uử]i|bhtg|deposit\s{1,2}insurance)(?![\p{L}\d])/iu;
const BANK_DEPOSIT_INSURANCE_POSITIVE_RE =
  /(?<![\p{L}\d])(?:b[aả]o\s{1,2}hi[eể]m\s{1,2}ti[eề]n\s{1,2}g[uử]i|bhtg|deposit\s{1,2}insurance)(?![\p{L}\d])/iu;

function extractBankCode(ownTitle: string): string | undefined {
  for (const match of ownTitle.matchAll(BANK_CODE_LABELED_RE)) {
    const code = match[1];
    if (code && /^[A-Z]{2,8}$/.test(code)) {
      return code;
    }
  }
  for (const match of ownTitle.matchAll(BANK_CODE_ALLOWLIST_RE)) {
    const code = match[1];
    if (!code) continue;
    if (code === 'MB') {
      const start = match.index ?? 0;
      const prefix = ownTitle.slice(Math.max(0, start - 8), start);
      if (/\d\s{0,2}$/.test(prefix)) continue;
    }
    return code;
  }
  return undefined;
}

function normalizeMatchedBankHotline(rawMatch: string): string | undefined {
  const collapsed = rawMatch.replace(/\s+/g, ' ').trim();
  const digits = collapsed.replace(/\D/g, '');
  if (/^1[89]00/.test(digits)) {
    return digits.length >= 8 && digits.length <= 10 ? collapsed : undefined;
  }
  return digits.length >= 9 && digits.length <= 12 ? collapsed : undefined;
}

function extractBankHotline(ownTitle: string): string | undefined {
  const labeledMatch = ownTitle.match(BANK_HOTLINE_LABELED_RE)?.[1];
  if (labeledMatch) {
    const normalized = normalizeMatchedBankHotline(labeledMatch);
    if (normalized) return normalized;
  }
  for (const match of ownTitle.matchAll(BANK_HOTLINE_TOLLFREE_RE)) {
    const rawMatch = match[1];
    if (!rawMatch) continue;
    const collapsed = rawMatch.replace(/\s+/g, ' ').trim();
    if (BANK_YEAR_RANGE_RE.test(collapsed)) continue;
    const normalized = normalizeMatchedBankHotline(collapsed);
    if (normalized) return normalized;
  }
  return undefined;
}

function extractBankCustomFields(ownTitle: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};

  const bankType = matchFirstRule(ownTitle, BANK_TYPE_RULES);
  if (bankType) fields.bank_type = bankType;

  const bankCode = extractBankCode(ownTitle);
  if (bankCode) fields.bank_code = bankCode;

  const stockTicker = extractOrgStockTicker(ownTitle);
  if (stockTicker) fields.stock_ticker = stockTicker;

  const establishedYear = extractOrgFoundedYear(ownTitle);
  if (establishedYear !== undefined) fields.established_year = establishedYear;

  const headquarters = extractOrgHeadquarters(ownTitle);
  if (headquarters) fields.headquarters = headquarters;

  const hotline = extractBankHotline(ownTitle);
  if (hotline) fields.hotline = hotline;

  if (BANK_DEPOSIT_INSURANCE_NEGATED_RE.test(ownTitle)) {
    fields.deposit_insurance = false;
  } else if (BANK_DEPOSIT_INSURANCE_POSITIVE_RE.test(ownTitle)) {
    fields.deposit_insurance = true;
  }

  return fields;
}

const ORG_ORIGIN_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:li[eê]n\s{1,2}doanh|joint[\s-]{1,2}venture)(?![\p{L}\d])/iu, 'joint_venture'],
  [
    /(?<![\p{L}\d])(?:(?:100%\s{1,2})?(?:v[oố]n\s{1,2})?n[uư][oơớ]c\s{1,2}ngo[aà]i|doanh\s{1,2}nghi[eệ]p\s{1,2}ngo[aạ]i|foreign[\s-]{1,2}(?:owned|enterprise|company|developer|brand|chain)|fdi)(?![\p{L}\d])/iu,
    'foreign',
  ],
  [
    /(?<![\p{L}\d])(?:(?:ngu[oồ]n\s{1,2}g[oố]c|xu[aấ]t\s{1,2}x[uứ])\s{0,2}[:=-]?\s{0,2}(?:trong\s{1,2}n[uư][oơớ]c|n[oộ]i\s{1,2}[đd][iị]a)|(?:doanh\s{1,2}nghi[eệ]p|th[uư][oơ]ng\s{1,2}hi[eệ]u|chu[oỗ]i|ch[uủ]\s{1,2}[đd][aầ]u\s{1,2}t[uư]|nh[aà]\s{1,2}th[aầ]u)\s{1,2}(?:trong\s{1,2}n[uư][oơớ]c|n[oộ]i\s{1,2}[đd][iị]a)|trong\s{1,2}n[uư][oơớ]c|domestic(?:\s{1,2}(?:origin|enterprise|company|developer|brand|chain))?)(?![\p{L}\d])/iu,
    'domestic',
  ],
];

const ORG_OPERATING_STANDARD_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:ti[eê]u\s{1,2}chu[aẩ]n\s{1,2}(?:v[aậ]n\s{1,2}h[aà]nh\s{1,2})?nh[aậ]t\s{1,2}b[aả]n|chu[aẩ]n\s{1,2}nh[aậ]t|japanese\s{1,2}(?:operating\s{1,2})?standard)(?![\p{L}\d])/iu,
    'japanese',
  ],
  [
    /(?<![\p{L}\d])(?:ti[eê]u\s{1,2}chu[aẩ]n\s{1,2}(?:v[aậ]n\s{1,2}h[aà]nh\s{1,2})?qu[oố]c\s{1,2}t[eế]|chu[aẩ]n\s{1,2}qu[oố]c\s{1,2}t[eế]|international\s{1,2}(?:operating\s{1,2})?standard)(?![\p{L}\d])/iu,
    'international',
  ],
  [
    /(?<![\p{L}\d])(?:(?:ti[eê]u\s{1,2}chu[aẩ]n\s{1,2})?cao\s{1,2}c[aấ]p\s{1,2}n[oộ]i\s{1,2}[đd][iị]a|domestic\s{1,2}premium(?:\s{1,2}standard)?)(?![\p{L}\d])/iu,
    'domestic_premium',
  ],
  [
    /(?<![\p{L}\d])(?:ti[eê]u\s{1,2}chu[aẩ]n\s{1,2}(?:v[aậ]n\s{1,2}h[aà]nh\s{1,2})?n[oộ]i\s{1,2}[đd][iị]a|domestic\s{1,2}standard)(?![\p{L}\d])/iu,
    'domestic_standard',
  ],
];

function extractNonBankOrgCustomFields(
  ownTitle: string,
  includeOperatingStandard: boolean
): ServiceCustomFields {
  const fields: ServiceCustomFields = {};

  const foundedYear = extractOrgFoundedYear(ownTitle);
  if (foundedYear !== undefined) fields.founded_year = foundedYear;

  const headquarters = extractOrgHeadquarters(ownTitle);
  if (headquarters) fields.headquarters = headquarters;

  const stockTicker = extractOrgStockTicker(ownTitle);
  if (stockTicker) fields.stock_ticker = stockTicker;

  const originType = matchFirstRule(ownTitle, ORG_ORIGIN_TYPE_RULES);
  if (originType) fields.origin_type = originType;

  if (includeOperatingStandard) {
    const operatingStandard = matchFirstRule(ownTitle, ORG_OPERATING_STANDARD_RULES);
    if (operatingStandard) fields.operating_standard = operatingStandard;
  }

  return fields;
}

const HOSTING_PROVIDER_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:global[\s_-]{1,2}cloud|cloud[\s-]{1,2}qu[oố]c\s{1,2}t[eế]|hyperscaler|aws|google\s{1,2}cloud|azure|digitalocean|vultr|linode)(?![\p{L}\d])/iu,
    'global_cloud',
  ],
  [
    /(?<![\p{L}\d])(?:vn[\s_-]{1,2}enterprise[\s_-]{1,2}cloud|cloud[\s-]{1,2}doanh\s{1,2}nghi[eệ]p|enterprise\s{1,2}cloud|idc)(?![\p{L}\d])/iu,
    'vn_enterprise_cloud',
  ],
  [
    /(?<![\p{L}\d])(?:vn[\s_-]{1,2}hosting[\s_-]{1,2}vps|hosting[\s-]{0,2}\/?[\s-]{0,2}vps(?:\s{1,2}n[oộ]i\s{1,2}[đd][iị]a)?|cloud\s{1,2}vps|web\s{1,2}hosting)(?![\p{L}\d])/iu,
    'vn_hosting_vps',
  ],
];

const TELECOM_PROVIDER_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:full[\s_-]{1,2}service[\s_-]{1,2}carrier|nh[aà]\s{1,2}m[aạ]ng\s{1,2}t[ií]ch\s{1,2}h[oợ]p|c[aá]p\s{1,2}quang\s{1,2}\+\s{1,2}di\s{1,2}[đd][oộ]ng)(?![\p{L}\d])/iu,
    'full_service_carrier',
  ],
  [
    /(?<![\p{L}\d])(?:fixed[\s_-]{1,2}isp|isp\s{1,2}(?:internet\s{1,2})?c[oố]\s{1,2}[đd][iị]nh|internet\s{1,2}c[oố]\s{1,2}[đd][iị]nh)(?![\p{L}\d])/iu,
    'fixed_isp',
  ],
  [
    /(?<![\p{L}\d])(?:mobile[\s_-]{1,2}mvno|mvno|m[aạ]ng\s{1,2}di\s{1,2}[đd][oộ]ng\s{1,2}[aả]o)(?![\p{L}\d])/iu,
    'mobile_mvno',
  ],
];

function extractHostingProviderCustomFields(ownTitle: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const providerType = matchFirstRule(ownTitle, HOSTING_PROVIDER_TYPE_RULES);
  if (providerType) fields.hosting_provider_type = providerType;

  const foundedYear = extractOrgFoundedYear(ownTitle);
  if (foundedYear !== undefined) fields.founded_year = foundedYear;

  const headquarters = extractOrgHeadquarters(ownTitle);
  if (headquarters) fields.headquarters_city = headquarters;

  const slaMatch = ownTitle.match(
    /(?<![\p{L}\d])sla(?:\s{0,4}[:=-]\s{0,4}|\s{1,4})(\d{2}(?:[.,]\d{1,3})?)\s{0,2}%/iu
  );
  if (slaMatch?.[1]) {
    const slaPct = parseBoundedNumber(slaMatch[1], 90, 100);
    if (slaPct !== undefined) fields.sla_uptime_pct = slaPct;
  }

  if (/(?<![\p{L}\d])tier[\s-]{0,2}(?:3|iii)(?![\p{L}\d])/iu.test(ownTitle)) {
    fields.tier3_datacenter = true;
  }
  if (/(?<![\p{L}\d])ipv6(?![\p{L}\d])/iu.test(ownTitle)) {
    fields.ipv6_support = true;
  }
  if (/(?<![\p{L}\d])24\s{0,1}\/\s{0,1}7(?![\p{L}\d])/iu.test(ownTitle)) {
    fields.support_24_7 = true;
  }

  return fields;
}

function extractTelecomProviderCustomFields(ownTitle: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const providerType = matchFirstRule(ownTitle, TELECOM_PROVIDER_TYPE_RULES);
  if (providerType) fields.telecom_provider_type = providerType;

  const foundedYear = extractOrgFoundedYear(ownTitle);
  if (foundedYear !== undefined) fields.founded_year = foundedYear;

  const headquarters = extractOrgHeadquarters(ownTitle);
  if (headquarters) fields.headquarters_city = headquarters;

  const hotline = extractBankHotline(ownTitle);
  if (hotline) fields.hotline = hotline;

  const asnMatch = ownTitle.match(/(?<![\p{L}\d])(AS\d{2,7})(?![\p{L}\d])/iu);
  if (asnMatch?.[1]) {
    fields.asn_number = asnMatch[1].toUpperCase();
  }

  return fields;
}

const REAL_ESTATE_AND_ORG_CUSTOM_FIELD_EXTRACTORS: Readonly<
  Record<string, (ownTitle: string) => ServiceCustomFields>
> = {
  'real-estate-projects': extractRealEstateProjectCustomFields,
  banks: extractBankCustomFields,
  'hosting-providers': extractHostingProviderCustomFields,
  'telecom-providers': extractTelecomProviderCustomFields,
  chains: ownTitle => extractNonBankOrgCustomFields(ownTitle, false),
  'real-estate-developers': ownTitle => extractNonBankOrgCustomFields(ownTitle, false),
  'real-estate-contractors': ownTitle => extractNonBankOrgCustomFields(ownTitle, false),
  'property-management': ownTitle => extractNonBankOrgCustomFields(ownTitle, true),
};

/**
 * Extracts deterministic title-based `custom_fields` for `real-estate-projects`
 * and organization entities (`banks`, `chains`, `real-estate-developers`,
 * `real-estate-contractors`, `property-management`).
 */
export function extractRealEstateAndOrgCustomFields(
  categorySlug: string,
  title: string
): Record<string, string | number | boolean> {
  if (typeof title !== 'string' || typeof categorySlug !== 'string') return {};
  const extractor = Object.hasOwn(REAL_ESTATE_AND_ORG_CUSTOM_FIELD_EXTRACTORS, categorySlug)
    ? REAL_ESTATE_AND_ORG_CUSTOM_FIELD_EXTRACTORS[categorySlug]
    : undefined;
  if (!extractor) return {};
  const ownTitle = prepareRealEstateAndOrgTitle(title);
  if (!ownTitle) return {};
  return extractor(ownTitle);
}

const MAX_PLACE_EXTRACTION_TITLE_LEN = 500;
const MAX_PLACE_EXTRACTION_DESC_LEN = 2000;

const PLACE_PROMO_BRACKET_RE =
  /(?:\(|\[|【)\s{0,2}(?:t[aặ]ng|k[eè]m|qu[aà]|km|khuy[eế]n\s{1,2}m[aã]i|[uư]u\s{1,2}[đd][aã]i|promo|free\s{1,2}gift)[^()[\]【】]{0,120}(?:\)|\]|】)/giu;
const PLACE_NEGATION_PREFIX_RE =
  /(?<![\p{L}\d])(?:kh[oô]ng(?:\s{1,2}(?:c[oó]|nh[aậ]n|m[oở](?:\s{1,2}c[uử]a)?|h[oỗ]\s{1,2}tr[oợ]|b[aả]n\s{1,2}ng[uữ]))?|ch[uư]a(?:\s{1,2}c[oó])?|thi[eế]u|no|without)\s{1,2}$/iu;

function preparePlaceText(raw: string | undefined, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const normalized = stripControlChars(raw.slice(0, maxLen * 4))
    .normalize('NFC')
    .replace(PLACE_PROMO_BRACKET_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return normalized;
}

function findFirstPlaceRule(
  title: string,
  description: string,
  rules: ReadonlyArray<readonly [RegExp, string]>
): string | undefined {
  return (
    (title ? matchFirstRule(title, rules) : undefined) ??
    (description ? matchFirstRule(description, rules) : undefined)
  );
}

function extractPlaceFlag(
  title: string,
  description: string,
  negatedRe: RegExp,
  positiveRe: RegExp
): boolean | undefined {
  for (const text of [title, description]) {
    if (!text) continue;
    if (negatedRe.test(text)) return false;
    if (positiveRe.test(text)) return true;
  }
  return undefined;
}

function extractOrderedPlaceTags(
  title: string,
  description: string,
  rules: ReadonlyArray<readonly [RegExp, string]>,
  maxItems = 8,
  negationPrefixRe: RegExp = PLACE_NEGATION_PREFIX_RE,
  negationWindow = 28
): string | undefined {
  const hits: Array<{ index: number; label: string }> = [];
  const seen = new Set<string>();
  const negatedInTitle = new Set<string>();

  collectOrderedTagHits(
    title,
    rules,
    seen,
    hits,
    0,
    true,
    undefined,
    negatedInTitle,
    negationPrefixRe,
    negationWindow
  );
  collectOrderedTagHits(
    description,
    rules,
    seen,
    hits,
    MAX_PLACE_EXTRACTION_TITLE_LEN + 1,
    true,
    negatedInTitle,
    undefined,
    negationPrefixRe,
    negationWindow
  );

  if (hits.length === 0) return undefined;
  hits.sort((a, b) => a.index - b.index);
  return hits
    .slice(0, maxItems)
    .map(h => h.label)
    .join(', ');
}

// Wave E4: Restaurants
const RESTAURANT_CUISINE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:h[aả]i\s{1,2}s[aả]n|qu[aá]n\s{1,2}[oố]c|[oố]c\s{1,2}(?:bi[eể]n|h[uư][oơ]ng|nh[oồ]i)|seafood)(?![\p{L}\d])/iu,
    'seafood',
  ],
  [
    /(?<![\p{L}\d])(?:(?:[đd][oồ]\s{1,2}[aă]n|qu[aá]n|nh[aà]\s{1,2}h[aà]ng|m[oó]n|c[oơ]m|l[aẩ]u|buffet|[aă]n|thu[aầ]n)\s{1,2}chay|chay\s{1,2}t[iị]nh|vegetarian|vegan)(?![\p{L}\d])/iu,
    'vegetarian',
  ],
  [
    /(?<![\p{L}\d])(?:(?:m[oó]n|[aẩ]m\s{1,2}th[uự]c|nh[aà]\s{1,2}h[aà]ng|qu[aá]n)\s{1,2}nh[aậ]t(?:\s{1,2}b[aả]n)?|nh[aậ]t\s{1,2}b[aả]n|japanese|sushi|sashimi|ramen|izakaya|omakase|yakiniku|shabu)(?![\p{L}\d])/iu,
    'japanese',
  ],
  [
    /(?<![\p{L}\d])(?:(?:m[oó]n|[aẩ]m\s{1,2}th[uự]c|nh[aà]\s{1,2}h[aà]ng|qu[aá]n|n[uư][oớ]ng)\s{1,2}h[aà]n(?:\s{1,2}qu[oố]c)?|h[aà]n\s{1,2}qu[oố]c|korean|kimchi|tokbokki|bibimbap)(?![\p{L}\d])/iu,
    'korean',
  ],
  [
    /(?<![\p{L}\d])(?:(?:m[oó]n|[aẩ]m\s{1,2}th[uự]c|nh[aà]\s{1,2}h[aà]ng|qu[aá]n)\s{1,2}(?:trung\s{1,2}hoa|hoa)|trung\s{1,2}hoa|dim\s{0,2}sum|cantonese|chinese|sichuan|t[uứ]\s{1,2}xuy[eê]n|v[iị]t\s{1,2}quay\s{1,2}b[aắ]c\s{1,2}kinh)(?![\p{L}\d])/iu,
    'chinese',
  ],
  [
    /(?<![\p{L}\d])(?:(?:m[oó]n|[aẩ]m\s{1,2}th[uự]c|nh[aà]\s{1,2}h[aà]ng|l[aẩ]u)\s{1,2}th[aá]i(?:\s{1,2}lan)?|th[aá]i\s{1,2}lan|pad\s{1,2}thai|tom\s{1,2}yum|thai\s{1,2}(?:cuisine|food|restaurant))(?![\p{L}\d])/iu,
    'thai',
  ],
  [
    /(?<![\p{L}\d])(?:(?:m[oó]n|[aẩ]m\s{1,2}th[uự]c|nh[aà]\s{1,2}h[aà]ng)\s{1,2}[aấ]n\s{1,2}[đd][oộ]|[aấ]n\s{1,2}[đd][oộ]|indian(?:\s{1,2}(?:cuisine|food|restaurant))?|tandoori)(?![\p{L}\d])/iu,
    'indian',
  ],
  [
    /(?<![\p{L}\d])(?:(?:m[oó]n|[aẩ]m\s{1,2}th[uự]c|nh[aà]\s{1,2}h[aà]ng)\s{1,2}[yý]|italian|pizza|pasta|trattoria)(?![\p{L}\d])/iu,
    'italian',
  ],
  [
    /(?<![\p{L}\d])(?:(?:m[oó]n|[aẩ]m\s{1,2}th[uự]c|nh[aà]\s{1,2}h[aà]ng)\s{1,2}(?:[aâ]u|ph[aá]p)|steakhouse|steak|b[ií]t\s{1,2}t[eế]t|european|french\s{1,2}(?:cuisine|restaurant))(?![\p{L}\d])/iu,
    'western_steak',
  ],
  [
    /(?<![\p{L}\d])(?:l[aẩ]u(?:\s{1,2}(?:&\s{1,2})?n[uư][oớ]ng)?|n[uư][oớ]ng\s{1,2}(?:bbq|than\s{1,2}hoa|t[aạ]i\s{1,2}b[aà]n|kh[oô]ng\s{1,2}kh[oó]i)|bbq|hotpot|hot\s{1,2}pot)(?![\p{L}\d])/iu,
    'hotpot_bbq',
  ],
  [
    /(?<![\p{L}\d])(?:(?:m[oó]n|[aẩ]m\s{1,2}th[uự]c|nh[aà]\s{1,2}h[aà]ng)\s{1,2}vi[eệ]t(?:\s{1,2}nam)?|vietnamese(?:\s{1,2}(?:cuisine|food|restaurant))?|ph[oở](?:\s{1,2}(?:b[oò]|g[aà]))?|b[uú]n\s{1,2}(?:ch[aả]|b[oò]|ri[eê]u|[đd][aậ]u)|c[oơ]m\s{1,2}(?:t[aấ]m|ni[eê]u)|b[aá]nh\s{1,2}(?:x[eè]o|cu[oố]n)|g[oỏ]i\s{1,2}cu[oố]n)(?![\p{L}\d])/iu,
    'vietnamese',
  ],
];

const RESTAURANT_SERVICE_STYLE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:buffet|t[uự]\s{1,2}ch[oọ]n)(?![\p{L}\d])/iu, 'buffet'],
  [/(?<![\p{L}\d])omakase(?![\p{L}\d])/iu, 'omakase'],
  [/(?<![\p{L}\d])fine[\s-]{1,2}dining(?![\p{L}\d])/iu, 'fine_dining'],
  [
    /(?<![\p{L}\d])(?:fast[\s-]{1,2}food|[đd][oồ]\s{1,2}[aă]n\s{1,2}nhanh|th[uứ]c\s{1,2}[aă]n\s{1,2}nhanh|quick\s{1,2}service)(?![\p{L}\d])/iu,
    'fast_casual',
  ],
  [/(?<![\p{L}\d])(?:g[oọ]i\s{1,2}m[oó]n|[aàa]\s{1,2}la\s{1,2}carte)(?![\p{L}\d])/iu, 'a_la_carte'],
  [/(?<![\p{L}\d])(?:v[iỉ]a\s{1,2}h[eè]|street\s{1,2}food)(?![\p{L}\d])/iu, 'street_food'],
];

const RESTAURANT_DIETARY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:thu[aầ]n\s{1,2}chay|vegan)(?![\p{L}\d])/iu, 'Vegan'],
  [
    /(?<![\p{L}\d])(?:(?:[đd][oồ]\s{1,2}[aă]n|qu[aá]n|nh[aà]\s{1,2}h[aà]ng|m[oó]n|c[oơ]m|l[aẩ]u|buffet|[aă]n)\s{1,2}chay|chay\s{1,2}t[iị]nh|vegetarian)(?![\p{L}\d])/iu,
    'Vegetarian',
  ],
  [/(?<![\p{L}\d])halal(?![\p{L}\d])/iu, 'Halal'],
  [/(?<![\p{L}\d])(?:gluten[\s-]{1,2}free|kh[oô]ng\s{1,2}gluten)(?![\p{L}\d])/iu, 'Gluten-free'],
];

const PLACE_SHARED_AMENITY_RULES = {
  privateRoom: [
    /(?<![\p{L}\d])(?:ph[oò]ng\s{1,2}(?:ri[eê]ng|vip)|private\s{1,2}room)(?![\p{L}\d])/iu,
    'Private room',
  ] as const,
  parking: [
    /(?<![\p{L}\d])(?:(?:ch[oỗ]|b[aã]i)\s{1,2}(?:g[uử]i|gi[uữ]|[đd][oỗ]|[đd][aậ]u)\s{1,2}xe(?:\s{1,2}[oô]\s{1,2}t[oô])?|b[aã]i\s{1,2}xe|parking)(?![\p{L}\d])/iu,
    'Parking',
  ] as const,
  ac: [
    /(?<![\p{L}\d])(?:m[aá]y\s{1,2}l[aạ]nh|[đd]i[eề]u\s{1,2}h[oò]a|ph[oò]ng\s{1,2}l[aạ]nh|air\s{1,2}conditioning)(?![\p{L}\d])/iu,
    'Air conditioning',
  ] as const,
  outdoor: [
    /(?<![\p{L}\d])(?:ngo[aà]i\s{1,2}tr[oờ]i|s[aâ]n\s{1,2}v[uư][oờ]n|s[aâ]n\s{1,2}th[uư][oợ]ng|rooftop|outdoor(?:\s{1,2}seating)?)(?![\p{L}\d])/iu,
    'Outdoor seating',
  ] as const,
  wifi: [/(?<![\p{L}\d])wi[\s-]{0,1}fi(?![\p{L}\d])/iu, 'Wi-Fi'] as const,
  pool: [
    /(?<![\p{L}\d])(?:h[oồ]\s{1,2}b[oơ]i(?:\s{1,2}(?:ri[eê]ng|v[oô]\s{1,2}c[uự]c))?|b[eể]\s{1,2}b[oơ]i|(?:swimming|infinity)\s{1,2}pool)(?![\p{L}\d])/iu,
    'Swimming pool',
  ] as const,
  sauna: [
    /(?<![\p{L}\d])(?:x[oô]ng\s{1,2}h[oơ]i|sauna|steam(?:\s{1,2}room)?)(?![\p{L}\d])/iu,
    'Sauna / Steam',
  ] as const,
  petFriendly: [
    /(?<![\p{L}\d])(?:pet[\s-]{1,2}friendly|cho\s{1,2}mang\s{1,2}th[uú]\s{1,2}c[uư]ng)(?![\p{L}\d])/iu,
    'Pet-friendly',
  ] as const,
};

const RESTAURANT_AMENITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  PLACE_SHARED_AMENITY_RULES.privateRoom,
  PLACE_SHARED_AMENITY_RULES.parking,
  PLACE_SHARED_AMENITY_RULES.ac,
  PLACE_SHARED_AMENITY_RULES.outdoor,
  [
    /(?<![\p{L}\d])(?:giao\s{1,2}h[aà]ng|ship\s{1,2}[đd][oồ]\s{1,2}[aă]n|delivery)(?![\p{L}\d])/iu,
    'Delivery',
  ],
  PLACE_SHARED_AMENITY_RULES.wifi,
];

function extractRestaurantCustomFields(title: string, description: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const cuisineType = findFirstPlaceRule(title, description, RESTAURANT_CUISINE_RULES);
  if (cuisineType) fields.cuisine_type = cuisineType;

  const serviceStyle = findFirstPlaceRule(title, description, RESTAURANT_SERVICE_STYLE_RULES);
  if (serviceStyle) fields.service_style = serviceStyle;

  const dietary = extractOrderedPlaceTags(title, description, RESTAURANT_DIETARY_RULES);
  if (dietary) fields.dietary_options = dietary;

  const amenities = extractOrderedPlaceTags(title, description, RESTAURANT_AMENITY_RULES);
  if (amenities) fields.amenities = amenities;

  return fields;
}

// Wave E4: Cafes
const CAFE_STYLE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:specialty(?:\s{1,2}coffee)?|roastery|rang\s{1,2}xay|c[aà]\s{1,2}ph[eê]\s{1,2}[đd][aặ]c\s{1,2}s[aả]n|pour\s{1,2}over|hand\s{1,2}brew)(?![\p{L}\d])/iu,
    'specialty_roastery',
  ],
  [
    /(?<![\p{L}\d])(?:(?:qu[aá]n|cafe|c[aà]\s{1,2}ph[eê])\s{1,2}(?:l[aà]m\s{1,2}vi[eệ]c|h[oọ]c\s{1,2}b[aà]i)|co[\s-]{0,1}working|study\s{1,2}cafe|work\s{1,2}cafe)(?![\p{L}\d])/iu,
    'work_study',
  ],
  [
    /(?<![\p{L}\d])(?:tr[aà]\s{1,2}s[uữ]a|tr[aà]\s{1,2}chanh|tr[aà]\s{1,2}[đd][aạ]o|tea\s{1,2}house|bubble\s{1,2}tea)(?![\p{L}\d])/iu,
    'tea_milk_tea',
  ],
  [
    /(?<![\p{L}\d])(?:s[aâ]n\s{1,2}v[uư][oờ]n|rooftop|s[aâ]n\s{1,2}th[uư][oợ]ng|garden\s{1,2}cafe)(?![\p{L}\d])/iu,
    'garden_scenic',
  ],
  [
    /(?<![\p{L}\d])(?:ti[eệ]m\s{1,2}b[aá]nh|bakery\s{1,2}cafe|pastry\s{1,2}cafe)(?![\p{L}\d])/iu,
    'bakery_cafe',
  ],
  [
    /(?<![\p{L}\d])(?:(?:cafe|c[aà]\s{1,2}ph[eê])\s{1,2}th[uú]\s{1,2}c[uư]ng|(?:cat|dog|pet)\s{1,2}cafe)(?![\p{L}\d])/iu,
    'pet_cafe',
  ],
];

const CAFE_DRINK_FOCUS_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:c[aà]\s{1,2}ph[eê]|cafe|coffee|espresso|(?<!matcha\s{1,2})latte|cold\s{1,2}brew)(?![\p{L}\d])/iu,
    'Coffee',
  ],
  [/(?<![\p{L}\d])matcha(?![\p{L}\d])/iu, 'Matcha'],
  [/(?<![\p{L}\d])(?:tr[aà]\s{1,2}s[uữ]a|bubble\s{1,2}tea|boba)(?![\p{L}\d])/iu, 'Milk tea'],
  [
    /(?<![\p{L}\d])(?:tr[aà](?!\s{1,2}s[uữ]a)(?:\s{1,2}(?:tr[aá]i\s{1,2}c[aâ]y|hoa|sen|[oô]\s{1,2}long|[đd][aà]o|v[aả]i|[đd][aạ]o|xanh))?|tea(?!\s{1,2}(?:house|shop)))(?![\p{L}\d])/iu,
    'Tea',
  ],
  [
    /(?<![\p{L}\d])(?:b[aá]nh\s{1,2}ng[oọ]t|pastry|croissant|tiramisu|bakery)(?![\p{L}\d])/iu,
    'Bakery',
  ],
];

const CAFE_WIFI_NEGATED_RE =
  /(?<![\p{L}\d])(?:kh[oô]ng(?:\s{1,2}c[oó])?|ch[uư]a\s{1,2}c[oó]|no|without)\s{1,2}wi[\s-]{0,1}fi(?![\p{L}\d])/iu;
const CAFE_WIFI_POSITIVE_RE = /(?<![\p{L}\d])wi[\s-]{0,1}fi(?![\p{L}\d])/iu;
const CAFE_OUTLETS_NEGATED_RE =
  /(?<![\p{L}\d])(?:kh[oô]ng(?:\s{1,2}c[oó])?|ch[uư]a\s{1,2}c[oó]|thi[eế]u|no|without)\s{1,2}(?:[oổ]\s{1,2}c[aắ]m|[oổ]\s{1,2}[đd]i[eệ]n|power\s{1,2}outlets?)(?![\p{L}\d])/iu;
const CAFE_OUTLETS_POSITIVE_RE =
  /(?<![\p{L}\d])(?:[oổ]\s{1,2}c[aắ]m(?:\s{1,2}[đd]i[eệ]n)?|[oổ]\s{1,2}[đd]i[eệ]n|power\s{1,2}outlets?)(?![\p{L}\d])/iu;

const CAFE_AMENITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  PLACE_SHARED_AMENITY_RULES.ac,
  PLACE_SHARED_AMENITY_RULES.outdoor,
  PLACE_SHARED_AMENITY_RULES.parking,
  [
    /(?<![\p{L}\d])(?:24\s{0,1}\/\s{0,1}7|24\s{0,2}h(?:ours?)?|24\s{1,2}gi[oờ])(?![\p{L}\d])/iu,
    '24/7',
  ],
  PLACE_SHARED_AMENITY_RULES.petFriendly,
];

function extractCafeCustomFields(title: string, description: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const cafeStyle = findFirstPlaceRule(title, description, CAFE_STYLE_RULES);
  if (cafeStyle) fields.cafe_style = cafeStyle;

  const drinkFocus = extractOrderedPlaceTags(title, description, CAFE_DRINK_FOCUS_RULES);
  if (drinkFocus) fields.drink_focus = drinkFocus;

  const hasWifi = extractPlaceFlag(title, description, CAFE_WIFI_NEGATED_RE, CAFE_WIFI_POSITIVE_RE);
  if (hasWifi !== undefined) fields.has_wifi = hasWifi;

  const hasPowerOutlets = extractPlaceFlag(
    title,
    description,
    CAFE_OUTLETS_NEGATED_RE,
    CAFE_OUTLETS_POSITIVE_RE
  );
  if (hasPowerOutlets !== undefined) fields.has_power_outlets = hasPowerOutlets;

  const amenities = extractOrderedPlaceTags(title, description, CAFE_AMENITY_RULES);
  if (amenities) fields.amenities = amenities;

  return fields;
}

// Wave E4: Hotels
const HOTEL_PROPERTY_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])(?:resort|khu\s{1,2}ngh[iỉ]\s{1,2}d[uư][oỡ]ng)(?![\p{L}\d])/iu, 'resort'],
  [
    /(?<![\p{L}\d])(?:boutique\s{1,2}hotel|kh[aá]ch\s{1,2}s[aạ]n\s{1,2}boutique)(?![\p{L}\d])/iu,
    'boutique_hotel',
  ],
  [
    /(?<![\p{L}\d])(?:aparthotel|c[aă]n\s{1,2}h[oộ]\s{1,2}kh[aá]ch\s{1,2}s[aạ]n|condotel)(?![\p{L}\d])/iu,
    'aparthotel',
  ],
  [
    /(?<![\p{L}\d])(?:business\s{1,2}hotel|kh[aá]ch\s{1,2}s[aạ]n\s{1,2}doanh\s{1,2}nh[aâ]n)(?![\p{L}\d])/iu,
    'business_hotel',
  ],
  [/(?<![\p{L}\d])(?:kh[aá]ch\s{1,2}s[aạ]n|hotel)(?![\p{L}\d])/iu, 'hotel'],
];

const HOTEL_STAR_RE =
  /(?<![\p{L}\d.,/])([1-5])(?:\s{0,2}sao|[\s-]{0,2}stars?|\s{0,2}\*)(?![\p{L}\d])/giu;
const HOTEL_STAR_REVIEW_PREFIX_RE =
  /(?:[đd][aá]nh\s{1,2}gi[aá]|review|vote|rating|nh[aậ]n\s{1,2}x[eé]t|[đd]i[eể]m|ch[aấ]m|ph[uụ]c\s{1,2}v[uụ]|ch[aấ]t\s{1,2}l[uư][oợ]ng|d[iị]ch\s{1,2}v[uụ]|tr[eê]n|out\s{1,2}of)\s{0,2}$/iu;
const HOTEL_STAR_REVIEW_TRAILING_RE = /^\s{0,2}(?:\/|tr[eê]n\s{1,2}5|out\s{1,2}of)/iu;
const HOTEL_ROOM_COUNT_RE =
  /(?<![\p{L}\d.])(\d{1,4})\s{0,2}(?:ph[oò]ng(?:\s{1,2}ngh[iỉ])?|rooms?|keys?)(?![\p{L}\d])/giu;
const HOTEL_ROOM_FALSE_TRAILING_RE =
  /^\s{0,2}(?:h[oọ]p|t[aắ]m|gym|t[aậ]p|[aă]n|x[oô]ng|ng[uủ]|ch[uứ]c\s{1,2}n[aă]ng|v[eệ]\s{1,2}sinh)(?![\p{L}\d])/iu;

function extractHotelStarRating(text: string): number | undefined {
  if (!text) return undefined;
  for (const m of text.matchAll(HOTEL_STAR_RE)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const prefix = text.slice(Math.max(0, start - 24), start);
    const trailing = text.slice(end, end + 12);
    if (HOTEL_STAR_REVIEW_PREFIX_RE.test(prefix) || HOTEL_STAR_REVIEW_TRAILING_RE.test(trailing)) {
      continue;
    }
    const stars = Number.parseInt(m[1] ?? '', 10);
    if (Number.isInteger(stars) && stars >= 1 && stars <= 5) {
      return stars;
    }
  }
  return undefined;
}

function extractHotelRoomCount(text: string): number | undefined {
  if (!text) return undefined;
  for (const m of text.matchAll(HOTEL_ROOM_COUNT_RE)) {
    const end = (m.index ?? 0) + m[0].length;
    const trailing = text.slice(end, end + 16);
    if (HOTEL_ROOM_FALSE_TRAILING_RE.test(trailing)) continue;
    const count = Number.parseInt(m[1] ?? '', 10);
    if (Number.isInteger(count) && count >= 1 && count <= 5000) {
      return count;
    }
  }
  return undefined;
}

const HOTEL_AMENITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  PLACE_SHARED_AMENITY_RULES.pool,
  [/(?<![\p{L}\d])(?:ph[oò]ng\s{1,2}(?:gym|t[aậ]p)|fitness\s{1,2}center)(?![\p{L}\d])/iu, 'Gym'],
  [/(?<![\p{L}\d])(?:spa|x[oô]ng\s{1,2}h[oơ]i|sauna)(?![\p{L}\d])/iu, 'Spa'],
  [
    /(?<![\p{L}\d])(?:bao\s{1,2}g[oồ]m\s{1,2}[aă]n\s{1,2}s[aá]ng|mi[eễ]n\s{1,2}ph[ií]\s{1,2}[aă]n\s{1,2}s[aá]ng|buffet\s{1,2}s[aá]ng|(?:free|included)\s{1,2}breakfast|breakfast\s{1,2}included)(?![\p{L}\d])/iu,
    'Breakfast included',
  ],
  [
    /(?<![\p{L}\d])(?:[đd][uư]a\s{1,2}[đd][oó]n\s{1,2}s[aâ]n\s{1,2}bay|airport\s{1,2}shuttle)(?![\p{L}\d])/iu,
    'Airport shuttle',
  ],
  PLACE_SHARED_AMENITY_RULES.parking,
  PLACE_SHARED_AMENITY_RULES.wifi,
  [
    /(?<![\p{L}\d])(?:gi[aá]p\s{1,2}bi[eể]n|m[aặ]t\s{1,2}bi[eể]n|b[aã]i\s{1,2}bi[eể]n\s{1,2}ri[eê]ng|beachfront|private\s{1,2}beach)(?![\p{L}\d])/iu,
    'Beachfront',
  ],
];

function extractHotelCustomFields(title: string, description: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const propertyType = findFirstPlaceRule(title, description, HOTEL_PROPERTY_TYPE_RULES);
  if (propertyType) fields.property_type = propertyType;

  const starRating = extractHotelStarRating(title) ?? extractHotelStarRating(description);
  if (starRating !== undefined) fields.star_rating = starRating;

  const roomCount = extractHotelRoomCount(title) ?? extractHotelRoomCount(description);
  if (roomCount !== undefined) fields.room_count = roomCount;

  const amenities = extractOrderedPlaceTags(title, description, HOTEL_AMENITY_RULES);
  if (amenities) fields.amenities = amenities;

  return fields;
}

// Wave E4: Homestays
const HOMESTAY_LODGING_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:farmstay|n[oô]ng\s{1,2}tr[aạ]i\s{1,2}ngh[iỉ]\s{1,2}d[uư][oỡ]ng)(?![\p{L}\d])/iu,
    'farmstay',
  ],
  [/(?<![\p{L}\d])(?:glamping|l[eề]u\s{1,2}ngh[iỉ]\s{1,2}d[uư][oỡ]ng)(?![\p{L}\d])/iu, 'glamping'],
  [
    /(?<![\p{L}\d])(?:villa(?:\s{1,2}ngh[iỉ]\s{1,2}d[uư][oỡ]ng)?|bi[eệ]t\s{1,2}th[uự](?:\s{1,2}(?:ngh[iỉ]\s{1,2}d[uư][oỡ]ng|nguy[eê]n\s{1,2}c[aă]n))?)(?![\p{L}\d])/iu,
    'villa',
  ],
  [/(?<![\p{L}\d])(?:bungalow|nh[aà]\s{1,2}g[oỗ])(?![\p{L}\d])/iu, 'bungalow'],
  [
    /(?<![\p{L}\d])(?:c[aă]n\s{1,2}h[oộ]\s{1,2}d[iị]ch\s{1,2}v[uụ]|serviced\s{1,2}apartment)(?![\p{L}\d])/iu,
    'serviced_apartment',
  ],
  [/(?<![\p{L}\d])homestay(?![\p{L}\d])/iu, 'homestay'],
];

const HOMESTAY_BEDROOM_RE =
  /(?<![\p{L}\d.])(\d{1,2})\s{0,2}(?:ph[oò]ng\s{1,2}ng[uủ]|pn|bedrooms?|br)(?![\p{L}\d])/iu;
const HOMESTAY_MAX_GUESTS_LABELED_RE =
  /(?<![\p{L}\d])(?:t[oố]i\s{1,2}[đd]a|s[uứ]c\s{1,2}ch[uứ]a|ph[uù]\s{1,2}h[oợ]p|cho|up\s{1,2}to|max(?:\s{1,2}guests)?|sleeps)\s{0,2}[:=-]?\s{0,2}(\d{1,2})\s{0,2}(?:kh[aá]ch(?!\s{0,2}(?:s[aạ]n|h[aà]ng))|ng[uư][oờ]i|guests?|pax)(?![\p{L}\d])/iu;
const HOMESTAY_MAX_GUESTS_UNIT_RE =
  /(?<![\p{L}\d.])(\d{1,2})\s{0,2}(?:kh[aá]ch(?!\s{0,2}(?:s[aạ]n|h[aà]ng))|guests?|pax)(?![\p{L}\d])/iu;

function extractHomestayBedroomCount(text: string): number | undefined {
  if (!text) return undefined;
  const m = text.match(HOMESTAY_BEDROOM_RE);
  if (!m?.[1]) return undefined;
  const count = Number.parseInt(m[1], 10);
  return Number.isInteger(count) && count >= 1 && count <= 30 ? count : undefined;
}

function extractHomestayMaxGuests(text: string): number | undefined {
  if (!text) return undefined;
  const m = text.match(HOMESTAY_MAX_GUESTS_LABELED_RE) ?? text.match(HOMESTAY_MAX_GUESTS_UNIT_RE);
  if (!m?.[1]) return undefined;
  const count = Number.parseInt(m[1], 10);
  return Number.isInteger(count) && count >= 1 && count <= 50 ? count : undefined;
}

const HOMESTAY_AMENITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:b[eế]p\s{1,2}(?:ri[eê]ng|n[aấ]u\s{1,2}[aă]n)|nh[aà]\s{1,2}b[eế]p|(?:full\s{1,2})?kitchen)(?![\p{L}\d])/iu,
    'Kitchen',
  ],
  [
    /(?<![\p{L}\d])(?:bbq|ti[eệ]c\s{1,2}n[uư][oớ]ng|b[eế]p\s{1,2}n[uư][oớ]ng)(?![\p{L}\d])/iu,
    'BBQ',
  ],
  PLACE_SHARED_AMENITY_RULES.pool,
  [
    /(?<![\p{L}\d])(?:ban\s{1,2}c[oô]ng|view\s{1,2}(?:n[uú]i|bi[eể]n|r[uừ]ng\s{1,2}th[oô]ng|thung\s{1,2}l[uũ]ng|h[oồ])|balcony|(?:mountain|sea|ocean|valley)\s{1,2}view)(?![\p{L}\d])/iu,
    'Balcony / View',
  ],
  PLACE_SHARED_AMENITY_RULES.parking,
  PLACE_SHARED_AMENITY_RULES.petFriendly,
  [
    /(?<![\p{L}\d])(?:t[uự]\s{1,2}check[\s-]{0,1}in|self\s{1,2}check[\s-]{0,1}in|kh[oó]a\s{1,2}th[oô]ng\s{1,2}minh|smart\s{1,2}lock)(?![\p{L}\d])/iu,
    'Self check-in',
  ],
  PLACE_SHARED_AMENITY_RULES.wifi,
];

function extractHomestayCustomFields(title: string, description: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const lodgingType = findFirstPlaceRule(title, description, HOMESTAY_LODGING_TYPE_RULES);
  if (lodgingType) fields.lodging_type = lodgingType;

  const bedroomCount =
    extractHomestayBedroomCount(title) ?? extractHomestayBedroomCount(description);
  if (bedroomCount !== undefined) fields.bedroom_count = bedroomCount;

  const maxGuests = extractHomestayMaxGuests(title) ?? extractHomestayMaxGuests(description);
  if (maxGuests !== undefined) fields.max_guests = maxGuests;

  const amenities = extractOrderedPlaceTags(title, description, HOMESTAY_AMENITY_RULES);
  if (amenities) fields.amenities = amenities;

  return fields;
}

// Wave E5: Dental Clinics
// Never fabricate Ministry of Health license numbers, sterilization certificates, or doctor credentials.
const DENTAL_FACILITY_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:b[eệ]nh\s{1,2}vi[eệ]n\s{1,2}(?:r[aă]ng\s{1,2}h[aà]m\s{1,2}m[aặ]t|nha\s{1,2}khoa)|dental\s{1,2}hospital)(?![\p{L}\d])/iu,
    'hospital',
  ],
  [
    /(?<![\p{L}\d])(?:h[eệ]\s{1,2}th[oố]ng\s{1,2}nha\s{1,2}khoa|chu[oỗ]i\s{1,2}nha\s{1,2}khoa|dental\s{1,2}chain)(?![\p{L}\d])/iu,
    'clinic_chain',
  ],
  [
    /(?<![\p{L}\d])(?:ph[oò]ng\s{1,2}kh[aá]m\s{1,2}nha\s{1,2}khoa|nha\s{1,2}khoa|dental\s{1,2}(?:clinic|center|centre))(?![\p{L}\d])/iu,
    'clinic',
  ],
];

const DENTAL_SERVICE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:(?:c[aấ]y\s{1,2}gh[eé]p|tr[oồ]ng\s{1,2}r[aă]ng)\s{1,2}implant|implant)(?![\p{L}\d])/iu,
    'Implant',
  ],
  [
    /(?<![\p{L}\d])(?:ni[eề]ng\s{1,2}r[aă]ng|ch[iỉ]nh\s{1,2}nha|invisalign|m[aắ]c\s{1,2}c[aà]i|orthodontics?)(?![\p{L}\d])/iu,
    'Orthodontics',
  ],
  [
    /(?<![\p{L}\d])(?:b[oọ]c\s{1,2}r[aă]ng\s{1,2}s[uứ]|d[aá]n\s{1,2}s[uứ]|r[aă]ng\s{1,2}s[uứ]|veneers?)(?![\p{L}\d])/iu,
    'Cosmetic veneers / Crowns',
  ],
  [
    /(?<![\p{L}\d])(?:t[aẩ]y\s{1,2}tr[aắ]ng\s{1,2}r[aă]ng|teeth\s{1,2}whitening)(?![\p{L}\d])/iu,
    'Teeth whitening',
  ],
  [
    /(?<![\p{L}\d])(?:nha\s{1,2}khoa\s{1,2}t[oổ]ng\s{1,2}qu[aá]t|tr[aá]m\s{1,2}r[aă]ng|nh[oổ]\s{1,2}r[aă]ng(?:\s{1,2}kh[oô]n)?|c[aạ]o\s{1,2}v[oô]i|l[aấ]y\s{1,2}cao\s{1,2}r[aă]ng|[đd]i[eề]u\s{1,2}tr[iị]\s{1,2}t[uủ]y|general\s{1,2}dentistry)(?![\p{L}\d])/iu,
    'General dentistry',
  ],
  [
    /(?<![\p{L}\d])(?:nha\s{1,2}khoa\s{1,2}tr[eẻ]\s{1,2}em|r[aă]ng\s{1,2}tr[eẻ]\s{1,2}em|pediatric\s{1,2}dentistry)(?![\p{L}\d])/iu,
    'Pediatric dentistry',
  ],
];

const DENTAL_EQUIPMENT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:ct\s{1,2}cone\s{1,2}beam|cone\s{1,2}beam|x[\s-]{0,1}quang\s{1,2}3d|cbct)(?![\p{L}\d])/iu,
    'CT Cone Beam 3D',
  ],
  [
    /(?<![\p{L}\d])(?:itero|scan\s{1,2}d[aấ]u\s{1,2}r[aă]ng\s{1,2}3d|3d\s{1,2}scanner)(?![\p{L}\d])/iu,
    'iTero / 3D Scanner',
  ],
  [/(?<![\p{L}\d])cad[\s/]{1,2}cam(?![\p{L}\d])/iu, 'CAD/CAM'],
];

const DENTAL_AMENITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:tr[aả]\s{1,2}g[oó]p(?:\s{1,2}0%)?|0%\s{1,2}installment)(?![\p{L}\d])/iu,
    'Installment plan',
  ],
  [
    /(?<![\p{L}\d])(?:[đd][aặ]t\s{1,2}l[iị]ch(?:\s{1,2}h[eẹ]n)?|appointment)(?![\p{L}\d])/iu,
    'Appointment booking',
  ],
  PLACE_SHARED_AMENITY_RULES.parking,
];

function extractDentalClinicCustomFields(title: string, description: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const facilityType = findFirstPlaceRule(title, description, DENTAL_FACILITY_TYPE_RULES);
  if (facilityType) fields.facility_type = facilityType;

  const dentalServices = extractOrderedPlaceTags(title, description, DENTAL_SERVICE_RULES);
  if (dentalServices) fields.dental_services = dentalServices;

  const equipment = extractOrderedPlaceTags(title, description, DENTAL_EQUIPMENT_RULES);
  if (equipment) fields.equipment = equipment;

  const amenities = extractOrderedPlaceTags(title, description, DENTAL_AMENITY_RULES);
  if (amenities) fields.amenities = amenities;

  return fields;
}

// Wave E5: Gyms & Fitness
const GYM_FACILITY_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:boxing|kickfit|muay\s{1,2}thai|mma|martial\s{1,2}arts)(?![\p{L}\d])/iu,
    'boxing_martial_arts',
  ],
  [
    /(?<![\p{L}\d])(?:crossfit|functional\s{1,2}training|hyrox)(?![\p{L}\d])/iu,
    'crossfit_functional',
  ],
  [
    /(?<![\p{L}\d])(?:ph[oò]ng\s{1,2}(?:t[aậ]p\s{1,2})?(?:gym|th[eể]\s{1,2}h[iì]nh|fitness)|trung\s{1,2}t[aâ]m\s{1,2}(?:th[eể]\s{1,2}h[iì]nh|fitness|gym)|fitness\s{1,2}(?:center|centre|club)|citi\s{0,2}gym|gym|th[eể]\s{1,2}h[iì]nh|fitness)(?![\p{L}\d])/iu,
    'fitness_club',
  ],
  [
    /(?<![\p{L}\d])(?:(?:studio|ph[oò]ng\s{1,2}t[aậ]p)\s{1,2}(?:yoga|pilates)|yoga\s{1,2}(?:&|v[aà])\s{1,2}pilates|pilates)(?![\p{L}\d])/iu,
    'yoga_pilates',
  ],
];

const GYM_PROGRAM_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:gym|t[aậ]p\s{1,2}t[aạ]|th[eể]\s{1,2}h[iì]nh|strength\s{1,2}training|bodybuilding)(?![\p{L}\d])/iu,
    'Gym / Strength',
  ],
  [/(?<![\p{L}\d])yoga(?![\p{L}\d])/iu, 'Yoga'],
  [/(?<![\p{L}\d])pilates(?![\p{L}\d])/iu, 'Pilates'],
  [
    /(?<![\p{L}\d])(?:group\s{1,2}x|group\s{1,2}class(?:es)?|zumba|aerobic|cycling|l[oớ]p\s{1,2}nh[oó]m)(?![\p{L}\d])/iu,
    'Group classes',
  ],
  [
    /(?<![\p{L}\d])(?:personal\s{1,2}train(?:er|ing)|hu[aấ]n\s{1,2}luy[eệ]n\s{1,2}vi[eê]n(?:\s{1,2}c[aá]\s{1,2}nh[aâ]n)?|hlv\s{1,2}c[aá]\s{1,2}nh[aâ]n|pt\s{0,2}(?:1[:/-]1|k[eè]m\s{1,2}ri[eê]ng|c[aá]\s{1,2}nh[aâ]n)|(?:c[oó]|t[aậ]p|g[oó]i|thu[eê])\s{1,2}pt|k[eè]m\s{1,2}1[:/-]1)(?![\p{L}\d])/iu,
    'Personal training (PT)',
  ],
  [/(?<![\p{L}\d])(?:boxing|kickfit|muay\s{1,2}thai)(?![\p{L}\d])/iu, 'Boxing / Kickfit'],
];

const GYM_24_7_NEGATED_RE =
  /(?<![\p{L}\d])(?:kh[oô]ng(?:\s{1,2}(?:m[oở](?:\s{1,2}c[uử]a)?|ho[aạ]t\s{1,2}[đd][oộ]ng))?|not)\s{1,2}(?:24\s{0,1}\/\s{0,1}7|24\s{0,2}h(?:ours?)?|24\s{1,2}gi[oờ])(?![\p{L}\d])/iu;
const GYM_24_7_POSITIVE_RE =
  /(?<![\p{L}\d])(?:24\s{0,1}\/\s{0,1}7|24\s{0,2}h(?:ours?)?|24\s{1,2}gi[oờ])(?![\p{L}\d])/iu;

const GYM_FACILITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  PLACE_SHARED_AMENITY_RULES.pool,
  PLACE_SHARED_AMENITY_RULES.sauna,
  [
    /(?<![\p{L}\d])(?:t[uủ]\s{1,2}[đd][oồ]|ph[oò]ng\s{1,2}(?:t[aắ]m|thay\s{1,2}[đd][oồ])|locker|shower)(?![\p{L}\d])/iu,
    'Locker & Shower',
  ],
  PLACE_SHARED_AMENITY_RULES.parking,
  [/(?<![\p{L}\d])inbody(?![\p{L}\d])/iu, 'InBody scan'],
];

function extractGymFitnessCustomFields(title: string, description: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const facilityType = findFirstPlaceRule(title, description, GYM_FACILITY_TYPE_RULES);
  if (facilityType) fields.facility_type = facilityType;

  const programs = extractOrderedPlaceTags(title, description, GYM_PROGRAM_RULES);
  if (programs) fields.training_programs = programs;

  const is247 = extractPlaceFlag(title, description, GYM_24_7_NEGATED_RE, GYM_24_7_POSITIVE_RE);
  if (is247 !== undefined) fields.is_24_7 = is247;

  const facilities = extractOrderedPlaceTags(title, description, GYM_FACILITY_RULES);
  if (facilities) fields.facilities = facilities;

  return fields;
}

// Wave E5: Spas & Aesthetics
// Never fabricate Ministry of Health licenses, FDA device approvals, or medical staffing.
const SPA_FACILITY_TYPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:b[eệ]nh\s{1,2}vi[eệ]n\s{1,2}th[aẩ]m\s{1,2}m[yỹ]|aesthetic\s{1,2}hospital)(?![\p{L}\d])/iu,
    'aesthetic_hospital',
  ],
  [
    /(?<![\p{L}\d])(?:ph[oò]ng\s{1,2}kh[aá]m\s{1,2}da\s{1,2}li[eễ]u|da\s{1,2}li[eễ]u\s{1,2}th[aẩ]m\s{1,2}m[yỹ]|(?:dermatology|skincare)\s{1,2}clinic)(?![\p{L}\d])/iu,
    'dermatology_clinic',
  ],
  [
    /(?<![\p{L}\d])(?:th[aẩ]m\s{1,2}m[yỹ]\s{1,2}vi[eệ]n|vi[eệ]n\s{1,2}th[aẩ]m\s{1,2}m[yỹ]|trung\s{1,2}t[aâ]m\s{1,2}th[aẩ]m\s{1,2}m[yỹ]|tmv|aesthetic\s{1,2}center)(?![\p{L}\d])/iu,
    'aesthetic_center',
  ],
  [
    /(?<![\p{L}\d])(?:(?:day\s{1,2})?spa|d[uư][oỡ]ng\s{1,2}sinh|facial\s{1,2}salon)(?![\p{L}\d])/iu,
    'day_spa',
  ],
];

const SPA_TREATMENT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:tr[iị]\s{1,2}m[uụ]n|ch[aă]m\s{1,2}s[oó]c\s{1,2}da|l[aấ]y\s{1,2}nh[aâ]n\s{1,2}m[uụ]n|skincare|facial)(?![\p{L}\d])/iu,
    'Acne & Skincare',
  ],
  [
    /(?<![\p{L}\d])(?:laser|tr[eẻ]\s{1,2}h[oó]a\s{1,2}da|hifu|thermage|ultherapy|pico)(?![\p{L}\d])/iu,
    'Laser & Rejuvenation',
  ],
  [
    /(?<![\p{L}\d])(?:tri[eệ]t\s{1,2}l[oô]ng|hair\s{1,2}removal|diode\s{1,2}laser)(?![\p{L}\d])/iu,
    'Hair removal',
  ],
  [
    /(?<![\p{L}\d])(?:massage|m[aá]t\s{1,2}xa|tinh\s{1,2}d[aầ]u|g[oộ]i\s{1,2}[đd][aầ]u\s{1,2}d[uư][oỡ]ng\s{1,2}sinh|b[aấ]m\s{1,2}huy[eệ]t)(?![\p{L}\d])/iu,
    'Massage & Relaxation',
  ],
  [
    /(?<![\p{L}\d])(?:t[aắ]m\s{1,2}tr[aắ]ng|[uủ]\s{1,2}tr[aắ]ng|peel\s{1,2}da|chemical\s{1,2}peel)(?![\p{L}\d])/iu,
    'Whitening & Peel',
  ],
  [
    /(?<![\p{L}\d])(?:filler|botox|ti[eê]m\s{1,2}meso|mesotherapy)(?![\p{L}\d])/iu,
    'Injectable / Filler / Botox',
  ],
];

const SPA_AMENITY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  PLACE_SHARED_AMENITY_RULES.privateRoom,
  PLACE_SHARED_AMENITY_RULES.sauna,
  PLACE_SHARED_AMENITY_RULES.parking,
];

function extractSpaAestheticCustomFields(title: string, description: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const facilityType = findFirstPlaceRule(title, description, SPA_FACILITY_TYPE_RULES);
  if (facilityType) fields.facility_type = facilityType;

  const treatments = extractOrderedPlaceTags(title, description, SPA_TREATMENT_RULES);
  if (treatments) fields.treatments = treatments;

  const amenities = extractOrderedPlaceTags(title, description, SPA_AMENITY_RULES);
  if (amenities) fields.amenities = amenities;

  return fields;
}

// Wave E5: English Centers
// Never fabricate MOET licenses, exam-board partnerships, or guaranteed score outcomes.
const ENGLISH_EXAM_TRACK_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\p{L}\d])ielts(?![\p{L}\d])/iu, 'IELTS'],
  [/(?<![\p{L}\d])toeic(?![\p{L}\d])/iu, 'TOEIC'],
  [/(?<![\p{L}\d])toefl(?![\p{L}\d])/iu, 'TOEFL'],
  [/(?<![\p{L}\d])(?:cambridge|starters|movers|flyers)(?![\p{L}\d])/iu, 'Cambridge'],
  [/(?<![\p{L}\d])(?:YLE|KET|PET|FCE)(?![\p{L}\d])/u, 'Cambridge'],
  [
    /(?<![\p{L}\d])(?:SAT(?=\s{0,2}(?:\d|[+,/]|prep|exam|luy[eệ]n|kh[oó]a))|(?:luy[eệ]n\s{1,2}thi|kh[oó]a(?:\s{1,2}h[oọ]c)?)\s{1,2}SAT)(?![\p{L}\d])/u,
    'SAT',
  ],
  [
    /(?<![\p{L}\d])(?:giao\s{1,2}ti[eế]p|ph[aả]n\s{1,2}x[aạ]|english\s{1,2}communication|spoken\s{1,2}english)(?![\p{L}\d])/iu,
    'Communication',
  ],
  [
    /(?<![\p{L}\d])(?:ti[eế]ng\s{1,2}anh\s{1,2}(?:tr[eẻ]\s{1,2}em|thi[eế]u\s{1,2}nhi|thi[eế]u\s{1,2}ni[eê]n|m[aầ]m\s{1,2}non)|anh\s{1,2}ng[uữ]\s{1,2}(?:tr[eẻ]\s{1,2}em|thi[eế]u\s{1,2}nhi)|english\s{1,2}for\s{1,2}(?:kids|teens|children)|kids\s{1,2}english|junior)(?![\p{L}\d])/iu,
    'Kids & Teens',
  ],
  [
    /(?<![\p{L}\d])(?:ti[eế]ng\s{1,2}anh\s{1,2}(?:doanh\s{1,2}nghi[eệ]p|th[uư][oơ]ng\s{1,2}m[aạ]i|c[oô]ng\s{1,2}s[oở]|ng[uư][oờ]i\s{1,2}[đd]i\s{1,2}l[aà]m)|business\s{1,2}english)(?![\p{L}\d])/iu,
    'Business English',
  ],
];

const ENGLISH_DELIVERY_MODE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:h[oọ]c\s{1,2}tr[uự]c\s{1,2}ti[eế]p|tr[uự]c\s{1,2}ti[eế]p\s{1,2}t[aạ]i\s{1,2}(?:c[oơ]\s{1,2}s[oở]|trung\s{1,2}t[aâ]m|l[oớ]p)|offline|in[\s-]{1,2}person)(?![\p{L}\d])/iu,
    'In-person',
  ],
  [
    /(?<!(?:[đd][aặ]t\s{1,2}l[iị]ch|t[uư]\s{1,2}v[aấ]n|[đd][aă]ng\s{1,2}k[yý]|h[oỗ]\s{1,2}tr[oợ]|ki[eể]m\s{1,2}tra|thanh\s{1,2}to[aá]n|thi\s{1,2}th[uử]|test|book)\s{1,2})(?<![\p{L}\d])(?:(?:h[oọ]c|l[oớ]p)\s{1,2}(?:online|tr[uự]c\s{1,2}tuy[eế]n)|tr[uự]c\s{1,2}tuy[eế]n|online(?:\s{1,2}(?:class(?:es)?|course(?:s)?|learning))?)(?![\p{L}\d])/iu,
    'Online',
  ],
  [
    /(?<![\p{L}\d])(?:1\s{1,2}k[eè]m\s{1,2}1|1[\s-]{0,1}on[\s-]{0,1}1|one[\s-]{0,1}on[\s-]{0,1}one|h[oọ]c\s{1,2}1[:/-]1)(?![\p{L}\d])/iu,
    '1-on-1',
  ],
];

const ENGLISH_NATIVE_NEGATED_RE =
  /(?<![\p{L}\d])(?:kh[oô]ng(?:\s{1,2}c[oó])?|ch[uư]a\s{1,2}c[oó]|no|without)\s{1,2}(?:gi[aá]o\s{1,2}vi[eê]n\s{1,2}b[aả]n\s{1,2}ng[uữ]|gi[aả]ng\s{1,2}vi[eê]n\s{1,2}b[aả]n\s{1,2}ng[uữ]|ng[uư][oờ]i\s{1,2}b[aả]n\s{1,2}x[uứ]|native\s{1,2}(?:teachers?|speakers?|instructors?))(?![\p{L}\d])/iu;
const ENGLISH_NATIVE_POSITIVE_RE =
  /(?<![\p{L}\d])(?:gi[aá]o\s{1,2}vi[eê]n\s{1,2}b[aả]n\s{1,2}ng[uữ]|gi[aả]ng\s{1,2}vi[eê]n\s{1,2}b[aả]n\s{1,2}ng[uữ]|ng[uư][oờ]i\s{1,2}b[aả]n\s{1,2}x[uứ]|100%\s{1,2}b[aả]n\s{1,2}ng[uữ]|native\s{1,2}(?:english\s{1,2})?(?:teachers?|speakers?|instructors?))(?![\p{L}\d])/iu;
const ENGLISH_IELTS_TARGET_RE =
  /(?<![\p{L}\d])(?:(?:m[uụ]c\s{1,2}ti[eê]u|[đd][aầ]u\s{1,2}ra|luy[eệ]n\s{1,2}thi|target|band)\s{1,2}ielts\s{0,2}(\d(?:[.,][05])?\+?)|ielts\s{0,2}(\d(?:[.,][05])?\+))(?![\p{L}\d])/iu;
const ENGLISH_TOEIC_TARGET_RE =
  /(?<![\p{L}\d])(?:(?:m[uụ]c\s{1,2}ti[eê]u|[đd][aầ]u\s{1,2}ra|luy[eệ]n\s{1,2}thi|target)\s{1,2}toeic\s{0,2}(\d{3}\+?)|toeic\s{0,2}(\d{3}\+))(?![\p{L}\d])/iu;

function extractEnglishTargetScore(text: string): string | undefined {
  if (!text) return undefined;
  const ieltsMatch = text.match(ENGLISH_IELTS_TARGET_RE);
  const rawIelts = ieltsMatch?.[1] ?? ieltsMatch?.[2];
  if (rawIelts) {
    const hasPlus = rawIelts.endsWith('+');
    const numeric = Number.parseFloat(rawIelts.replace('+', '').replace(',', '.'));
    if (
      Number.isFinite(numeric) &&
      numeric >= 4 &&
      numeric <= 9 &&
      Math.abs(numeric * 2 - Math.round(numeric * 2)) < 1e-9
    ) {
      return `IELTS ${numeric.toFixed(1)}${hasPlus ? '+' : ''}`;
    }
  }
  const toeicMatch = text.match(ENGLISH_TOEIC_TARGET_RE);
  const rawToeic = toeicMatch?.[1] ?? toeicMatch?.[2];
  if (rawToeic) {
    const hasPlus = rawToeic.endsWith('+');
    const numeric = Number.parseInt(rawToeic.replace('+', ''), 10);
    if (Number.isInteger(numeric) && numeric >= 300 && numeric <= 990) {
      return `TOEIC ${numeric}${hasPlus ? '+' : ''}`;
    }
  }
  return undefined;
}

function extractEnglishCenterCustomFields(title: string, description: string): ServiceCustomFields {
  const fields: ServiceCustomFields = {};
  const examTracks = extractOrderedPlaceTags(title, description, ENGLISH_EXAM_TRACK_RULES);
  if (examTracks) fields.exam_tracks = examTracks;

  const deliveryModes = extractOrderedPlaceTags(title, description, ENGLISH_DELIVERY_MODE_RULES);
  if (deliveryModes) fields.delivery_modes = deliveryModes;

  const hasNative = extractPlaceFlag(
    title,
    description,
    ENGLISH_NATIVE_NEGATED_RE,
    ENGLISH_NATIVE_POSITIVE_RE
  );
  if (hasNative !== undefined) fields.has_native_teachers = hasNative;

  const targetScore = extractEnglishTargetScore(title) ?? extractEnglishTargetScore(description);
  if (targetScore) fields.target_score = targetScore;

  return fields;
}

const PLACE_CUSTOM_FIELD_EXTRACTORS: Readonly<
  Record<string, (title: string, description: string) => ServiceCustomFields>
> = {
  restaurants: extractRestaurantCustomFields,
  cafes: extractCafeCustomFields,
  hotels: extractHotelCustomFields,
  homestays: extractHomestayCustomFields,
  'dental-clinics': extractDentalClinicCustomFields,
  'gyms-fitness': extractGymFitnessCustomFields,
  'spas-aesthetics': extractSpaAestheticCustomFields,
  'english-centers': extractEnglishCenterCustomFields,
};

/**
 * Extracts deterministic, ReDoS-safe title/description `custom_fields` for Wave E4
 * (`restaurants`, `cafes`, `hotels`, `homestays`) and Wave E5 (`dental-clinics`,
 * `gyms-fitness`, `spas-aesthetics`, `english-centers`) local place categories.
 *
 * Intentionally excludes `real-estate-projects` (`extractRealEstateAndOrgCustomFields`)
 * and `bank-branches` (handled separately). Never fabricates regulatory licenses,
 * safety certifications, or unstated compliance booleans.
 */
export function extractPlaceCustomFields(
  categorySlug: string,
  title: string,
  description?: string
): Record<string, string | number | boolean> {
  if (typeof title !== 'string' || typeof categorySlug !== 'string') return {};
  const extractor = Object.hasOwn(PLACE_CUSTOM_FIELD_EXTRACTORS, categorySlug)
    ? PLACE_CUSTOM_FIELD_EXTRACTORS[categorySlug]
    : undefined;
  if (!extractor) return {};
  const normalizedTitle = preparePlaceText(title, MAX_PLACE_EXTRACTION_TITLE_LEN);
  const normalizedDesc = preparePlaceText(description, MAX_PLACE_EXTRACTION_DESC_LEN);
  if (!normalizedTitle && !normalizedDesc) return {};
  return extractor(normalizedTitle, normalizedDesc);
}

const BANK_BRANCH_NEGATION_PREFIX_RE =
  /(?<![\p{L}\d])(?:kh[oô]ng(?:\s{1,2}(?:c[oó]|nh[aậ]n|m[oở](?:\s{1,2}c[uử]a)?|h[oỗ]\s{1,2}tr[oợ]|cung\s{1,2}c[aấ]p|tri[eể]n\s{1,2}khai|l[aà]m\s{1,2}vi[eệ]c))?|ch[uư]a(?:\s{1,2}(?:c[oó]|h[oỗ]\s{1,2}tr[oợ]|tri[eể]n\s{1,2}khai))?|t[aạ]m\s{1,2}ng[uư]ng|ng[uừ]ng|ng[uư]ng|h[eế]t|thi[eế]u|no|without)\s{1,2}(?:(?:d[iị]ch\s{1,2}v[uụ]|qu[aầ]y|khu\s{1,2}v[uự]c|m[aá]y|c[aâ]y)\s{1,2})?$/iu;

const BANK_BRANCH_PRE_ATM_KIOSK_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?<!(?:tr[uự]c\s{1,2}thu[oộ]c|thu[oộ]c|g[aầ]n|c[aá]ch)\s{1,2})(?:h[oộ]i\s{1,2}s[oở](?:\s{1,2}ch[ií]nh)?|tr[uụ]\s{1,2}s[oở]\s{1,2}ch[ií]nh|headquarters|head\s{1,2}office)(?![\p{L}\d])/iu,
    'headquarters',
  ],
  [
    /(?<![\p{L}\d])(?<!(?:khu\s{1,2}v[uự]c|qu[aầ]y|d[iị]ch\s{1,2}v[uụ]|g[aầ]n|c[aá]ch)\s{1,2})(?:trung\s{1,2}t[aâ]m\s{1,2}kh[aá]ch\s{1,2}h[aà]ng\s{1,2}[uư]u\s{1,2}ti[eê]n|ph[oò]ng\s{1,2}giao\s{1,2}d[iị]ch\s{1,2}[uư]u\s{1,2}ti[eê]n|ph[oò]ng\s{1,2}kh[aá]ch\s{1,2}h[aà]ng\s{1,2}[uư]u\s{1,2}ti[eê]n|priority\s{1,2}(?:banking\s{1,2})?lounge|private\s{1,2}banking(?:\s{1,2}lounge)?|premier\s{1,2}(?:lounge|cent(?:re|er))|diamond\s{1,2}lounge|signature\s{1,2}lounge|vip\s{1,2}lounge)(?![\p{L}\d])/iu,
    'priority_lounge',
  ],
  [
    /(?<![\p{L}\d])(?<!(?:g[aầ]n|c[aá]ch|b[eê]n\s{1,2}c[aạ]nh)\s{1,2})(?:ph[oò]ng\s{1,2}giao\s{1,2}d[iị]ch|pgd|transaction\s{1,2}office|sub[\s-]{1,2}branch)(?![\p{L}\d])/iu,
    'transaction_office',
  ],
  [
    /(?<![\p{L}\d])(?<!(?:tr[uự]c\s{1,2}thu[oộ]c|thu[oộ]c|g[aầ]n|c[aá]ch)\s{1,2})(?:s[oở]\s{1,2}giao\s{1,2}d[iị]ch|chi\s{1,2}nh[aá]nh\s{1,2}(?:ch[ií]nh|trung\s{1,2}t[aâ]m|c[aấ]p\s{1,2}1)|main\s{1,2}branch|flagship\s{1,2}branch)(?![\p{L}\d])/iu,
    'main_branch',
  ],
  [
    /(?<![\p{L}\d])(?<!(?:tr[uự]c\s{1,2}thu[oộ]c|thu[oộ]c|g[aầ]n|c[aá]ch)\s{1,2})(?:chi\s{1,2}nh[aá]nh|(?<!sub[\s-])branch)(?![\p{L}\d])/iu,
    'branch',
  ],
];

const BANK_BRANCH_ATM_KIOSK_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?<!(?:c[oó]|trang\s{1,2}b[iị]|k[eè]m|g[aầ]n|c[aá]ch|[đd][aặ]t|ngay|\d{1,2})\s{1,2})(?:livebank|autobank|atm\s{1,2}kiosk|kiosk\s{1,2}atm|bu[oồ]ng\s{1,2}atm|tr[aạ]m\s{1,2}atm|[đd]i[eể]m\s{1,2}atm|c[aâ]y\s{1,2}atm|ng[aâ]n\s{1,2}h[aà]ng\s{1,2}t[uự]\s{1,2}[đd][oộ]ng|atm\s{1,2}t[uự]\s{1,2}[đd][oộ]ng|self[\s-]{1,2}service\s{1,2}kiosk)(?![\p{L}\d])/iu,
    'atm_kiosk',
  ],
];

const BANK_BRANCH_UPPERCASE_CN_RE =
  /(?<![\p{L}\d])CN\.?(?=\s{1,2}(?:[-/]\s{0,2})?(?:\p{Lu}|[0-9]|qu[aậ]n|huy[eệ]n|th[aà]nh\s{1,2}ph[oố]|tp\b))/gu;
const BANK_BRANCH_CN_GUARD_PREFIX_RE =
  /(?:T[2-7]|th[uứ]\s{1,2}[2-7]|ch[uủ]\s{1,2}nh[aậ]t|ngh[iỉ]|[đd][eế]n|t[oớ]i|t[uừ]|v[aà]|c[aả]|m[oở]\s{1,2}c[uử]a|tr[uự]c\s{1,2}thu[oộ]c|thu[oộ]c|g[aầ]n|c[aá]ch)\s{0,2}(?:[-,/&]\s{0,2})?$/iu;

function matchBankBranchTypeInText(text: string): string | undefined {
  if (!text) return undefined;
  const direct = matchFirstRule(text, BANK_BRANCH_PRE_ATM_KIOSK_RULES);
  if (direct) return direct;
  for (const match of text.matchAll(BANK_BRANCH_UPPERCASE_CN_RE)) {
    const start = match.index ?? 0;
    const prefix = text.slice(Math.max(0, start - 24), start);
    if (!BANK_BRANCH_CN_GUARD_PREFIX_RE.test(prefix)) {
      return 'branch';
    }
  }
  return matchFirstRule(text, BANK_BRANCH_ATM_KIOSK_RULES);
}

const BANK_BRANCH_SERVICE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?<![\p{L}\d])(?:(?:m[aá]y|c[aâ]y|tr[aạ]m|[đd]i[eể]m|bu[oồ]ng)\s{1,2})?atm(?![\p{L}\d])/iu,
    'atm',
  ],
  [
    /(?<![\p{L}\d])(?:(?:m[aá]y|c[aâ]y)\s{1,2}(?:n[oộ]p|g[uử]i)\s{1,2}ti[eề]n(?:\s{1,2}t[uự]\s{1,2}[đd][oộ]ng)?\s{1,2}cdm|(?:m[aá]y|c[aâ]y)\s{1,2}(?:n[oộ]p|g[uử]i)\s{1,2}ti[eề]n(?:\s{1,2}t[uự]\s{1,2}[đd][oộ]ng)?|cdm(?:\s{1,2}(?:n[oộ]p|g[uử]i)\s{1,2}ti[eề]n)?|cash\s{1,2}deposit\s{1,2}machine|m[aá]y\s{1,2}crm(?:\s{1,2}n[oộ]p\s{1,2}r[uú]t)?)(?![\p{L}\d])/iu,
    'cdm',
  ],
  [
    /(?<![\p{L}\d])(?:qu[aầ]y\s{1,2}giao\s{1,2}d[iị]ch|giao\s{1,2}d[iị]ch\s{1,2}t[aạ]i\s{1,2}qu[aầ]y|giao\s{1,2}d[iị]ch\s{1,2}vi[eê]n|n[oộ]p\s{1,2}r[uú]t\s{1,2}t[aạ]i\s{1,2}qu[aầ]y|teller(?:\s{1,2}(?:counter|service))?|counter\s{1,2}service|over[\s-]{1,2}the[\s-]{1,2}counter)(?![\p{L}\d])/iu,
    'teller',
  ],
  [
    /(?<![\p{L}\d])(?:(?:[đd][oổ]i|mua\s{1,2}b[aá]n|thu\s{1,2}[đd][oổ]i|giao\s{1,2}d[iị]ch|chuy[eể]n\s{1,2}ti[eề]n)\s{1,2}ngo[aạ]i\s{1,2}t[eệ]|ngo[aạ]i\s{1,2}h[oố]i|foreign\s{1,2}exchange|currency\s{1,2}exchange|fx\s{1,2}desk|forex)(?![\p{L}\d])/iu,
    'foreign_exchange',
  ],
  [
    /(?<![\p{L}\d])(?:(?:thu[eê]|g[uử]i)\s{1,2})?(?:t[uủ]\s{1,2})?k[eé]t\s{1,2}s[aắ]t(?:\s{1,2}an\s{1,2}to[aà]n)?|(?<![\p{L}\d])(?:safe|safety)\s{1,2}deposit(?:\s{1,2}box(?:es)?)?(?![\p{L}\d])/iu,
    'safe_deposit',
  ],
  [
    /(?<![\p{L}\d])(?:qu[aả]n\s{1,2}l[yý]\s{1,2}(?:gia\s{1,2}s[aả]n|t[aà]i\s{1,2}s[aả]n)|t[uư]\s{1,2}v[aấ]n\s{1,2}[đd][aầ]u\s{1,2}t[uư]|kh[aá]ch\s{1,2}h[aà]ng\s{1,2}[uư]u\s{1,2}ti[eê]n|wealth\s{1,2}management|private\s{1,2}banking|priority\s{1,2}banking)(?![\p{L}\d])/iu,
    'wealth_management',
  ],
  [
    /(?<![\p{L}\d])(?:kh[aá]ch\s{1,2}h[aà]ng\s{1,2}doanh\s{1,2}nghi[eệ]p|khdn|d[iị]ch\s{1,2}v[uụ]\s{1,2}doanh\s{1,2}nghi[eệ]p|t[aà]i\s{1,2}ch[ií]nh\s{1,2}doanh\s{1,2}nghi[eệ]p|business\s{1,2}banking|corporate\s{1,2}banking|sme\s{1,2}banking)(?![\p{L}\d])/iu,
    'business_banking',
  ],
  [
    /(?<![\p{L}\d])(?:(?:cho\s{1,2})?vay\s{1,2}(?:mua\s{1,2}nh[aà]|b[aấ]t\s{1,2}[đd][oộ]ng\s{1,2}s[aả]n|th[eế]\s{1,2}ch[aấ]p|nh[aà]\s{1,2}[oở])|t[uư]\s{1,2}v[aấ]n\s{1,2}vay\s{1,2}v[oố]n|mortgage(?:\s{1,2}(?:loan|advisory|desk))?|home\s{1,2}loan)(?![\p{L}\d])/iu,
    'mortgage',
  ],
];

const BANK_BRANCH_ATM_24_7_NEGATED_RE =
  /(?<![\p{L}\d])(?:(?:kh[oô]ng(?:\s{1,2}c[oó])?|ch[uư]a(?:\s{1,2}c[oó])?|no|without)\s{1,2}(?:(?:m[aá]y|c[aâ]y|tr[aạ]m|[đd]i[eể]m|bu[oồ]ng)\s{1,2})?atm(?:\s{1,2}(?:24\s{0,1}\/\s{0,1}7|24\s{0,1}\/\s{0,1}24|24\s{0,1}h|24\s{1,2}gi[oờ]))?|(?:kh[oô]ng(?:\s{1,2}c[oó])?|ch[uư]a(?:\s{1,2}c[oó])?|no|without)\s{1,2}(?:24\s{0,1}\/\s{0,1}7|24\s{0,1}h)\s{1,2}atm|atm\s{1,2}(?:kh[oô]ng\s{1,2}(?:ho[aạ]t\s{1,2}[đd][oộ]ng|m[oở](?:\s{1,2}c[uử]a)?|ch[aạ]y)\s{1,2}(?:24\s{0,1}\/\s{0,1}7|24\s{0,1}\/\s{0,1}24|24\s{0,1}h|24\s{1,2}gi[oờ])|ch[iỉ]\s{1,2}(?:ho[aạ]t\s{1,2}[đd][oộ]ng|m[oở])\s{1,2}gi[oờ]\s{1,2}h[aà]nh\s{1,2}ch[ií]nh))(?![\p{L}\d])/iu;
const BANK_BRANCH_ATM_24_7_POSITIVE_RE =
  /(?<![\p{L}\d])(?:atm\s{1,2}(?:(?:ho[aạ]t\s{1,2}[đd][oộ]ng|m[oở](?:\s{1,2}c[uử]a)?|ph[uụ]c\s{1,2}v[uụ])\s{1,2})?(?:24\s{0,1}\/\s{0,1}7|24\s{0,1}\/\s{0,1}24|24\s{0,1}h(?:ours?)?|24\s{1,2}gi[oờ])|(?:24\s{0,1}\/\s{0,1}7|24\s{0,1}\/\s{0,1}24|24\s{0,1}h)\s{1,2}atm)(?![\p{L}\d])/iu;

const BANK_BRANCH_CDM_NEGATED_RE =
  /(?<![\p{L}\d])(?:kh[oô]ng(?:\s{1,2}c[oó])?|ch[uư]a(?:\s{1,2}c[oó])?|t[aạ]m\s{1,2}ng[uư]ng|ng[uừ]ng|thi[eế]u|no|without)\s{1,2}(?:(?:m[aá]y|c[aâ]y)\s{1,2})?(?:(?:n[oộ]p|g[uử]i)\s{1,2}ti[eề]n(?:\s{1,2}t[uự]\s{1,2}[đd][oộ]ng)?(?:\s{1,2}cdm)?|cdm|cash\s{1,2}deposit\s{1,2}machine)(?![\p{L}\d])/iu;
const BANK_BRANCH_CDM_POSITIVE_RE =
  /(?<![\p{L}\d])(?:(?:m[aá]y|c[aâ]y)\s{1,2}(?:n[oộ]p|g[uử]i)\s{1,2}ti[eề]n(?:\s{1,2}t[uự]\s{1,2}[đd][oộ]ng)?(?:\s{1,2}cdm)?|cdm(?:\s{1,2}(?:n[oộ]p|g[uử]i)\s{1,2}ti[eề]n)?|cash\s{1,2}deposit\s{1,2}machine|m[aá]y\s{1,2}crm(?:\s{1,2}n[oộ]p\s{1,2}r[uú]t)?)(?![\p{L}\d])/iu;

const BANK_BRANCH_OPEN_SATURDAY_NEGATED_RE =
  /(?<![\p{L}\d])(?:(?:kh[oô]ng(?:\s{1,2}(?:l[aà]m\s{1,2}vi[eệ]c|m[oở](?:\s{1,2}c[uử]a)?|giao\s{1,2}d[iị]ch|ph[uụ]c\s{1,2}v[uụ]))?|ngh[iỉ]|[đd][oó]ng\s{1,2}c[uử]a)\s{1,2}(?:v[aà]o\s{1,2})?(?:s[aá]ng\s{1,2}|ng[aà]y\s{1,2})?(?:th[uứ]\s{1,2}(?:7|b[aả]y)|t7)(?!\s{0,1}\/\s{0,1}\d)|(?:th[uứ]\s{1,2}(?:7|b[aả]y)|t7)(?!\s{0,1}\/\s{0,1}\d)\s{0,2}[:=-]?\s{0,2}(?:ngh[iỉ]|[đd][oó]ng\s{1,2}c[uử]a|kh[oô]ng\s{1,2}(?:l[aà]m\s{1,2}vi[eệ]c|m[oở](?:\s{1,2}c[uử]a)?|giao\s{1,2}d[iị]ch))|closed\s{1,2}(?:on\s{1,2})?saturdays?|no\s{1,2}saturday\s{1,2}(?:hours|service)|(?:ch[iỉ]\s{1,2})?(?:l[aà]m\s{1,2}vi[eệ]c|m[oở]\s{1,2}c[uử]a|giao\s{1,2}d[iị]ch)\s{1,2}(?:t[uừ]\s{1,2})?(?:th[uứ]\s{1,2}(?:2|hai)|t2)\s{0,2}(?:-|đ[eế]n|t[oớ]i)\s{0,2}(?:th[uứ]\s{1,2}(?:6|s[aá]u)|t6)(?!\s{0,2}(?:,|v[aà]|\+)\s{0,2}(?:s[aá]ng\s{1,2})?(?:th[uứ]\s{1,2}(?:7|b[aả]y)|t7))|mon(?:day)?\s{0,2}(?:-|to|through)\s{0,2}fri(?:day)?\s{1,2}only)(?![\p{L}\d])/iu;
const BANK_BRANCH_OPEN_SATURDAY_POSITIVE_RE =
  /(?<![\p{L}\d])(?<!(?:hotline|cskh|t[oổ]ng\s{1,2}[đd][aà]i|call\s{1,2}center|h[oỗ]\s{1,2}tr[oợ])\s{1,2})(?:(?:c[oó]\s{1,2})?(?:l[aà]m\s{1,2}vi[eệ]c|m[oở](?:\s{1,2}c[uử]a)?|giao\s{1,2}d[iị]ch|ph[uụ]c\s{1,2}v[uụ])(?:\s{1,2}(?:v[aà]o|c[aả]|s[aá]ng|ng[aà]y)){0,2}\s{1,2}(?:th[uứ]\s{1,2}(?:7|b[aả]y)|t7)(?!\s{0,1}\/\s{0,1}\d)|(?:c[aả]|s[aá]ng)\s{1,2}(?:th[uứ]\s{1,2}(?:7|b[aả]y)|t7)(?!\s{0,1}\/\s{0,1}\d)(?=\s{0,2}(?:[:=-]|t[uừ]\s{1,2}\d|\d{1,2}[:h]|m[oở]|l[aà]m|giao|[,.;]|$))|(?<!(?:hotline|cskh|t[oổ]ng\s{1,2}[đd][aà]i|call\s{1,2}center|h[oỗ]\s{1,2}tr[oợ])\s{1,2})(?:th[uứ]\s{1,2}(?:2|hai)|t2)\s{0,2}(?:-|đ[eế]n|t[oớ]i)\s{0,2}(?:th[uứ]\s{1,2}(?:7|b[aả]y)|t7|ch[uủ]\s{1,2}nh[aậ]t|cn)(?!\s{0,1}\/\s{0,1}\d)|open\s{1,2}(?:on\s{1,2})?saturdays?|saturday\s{1,2}(?:hours|service|banking)|mon(?:day)?\s{0,2}(?:-|to|through)\s{0,2}(?:sat(?:urday)?|sun(?:day)?))(?![\p{L}\d])/iu;

const BANK_BRANCH_PARKING_NEGATED_RE =
  /(?<![\p{L}\d])(?:kh[oô]ng(?:\s{1,2}c[oó])?|ch[uư]a(?:\s{1,2}c[oó])?|h[eế]t|thi[eế]u|no|without)\s{1,2}(?:(?:ch[oỗ]|b[aã]i|h[aầ]m|n[oơ]i|khu\s{1,2}v[uự]c)\s{1,2}(?:[đd][aậo][uũ]|g[uử]i|gi[uữ])\s{1,2}xe(?:\s{1,2}(?:[oô]\s{1,2}t[oô]|xe\s{1,2}m[aá]y))?|b[aã]i\s{1,2}xe|car\s{1,2}parking|parking(?:\s{1,2}(?:lot|space))?)(?![\p{L}\d])/iu;
const BANK_BRANCH_PARKING_POSITIVE_RE =
  /(?<![\p{L}\d])(?:(?:ch[oỗ]|b[aã]i|h[aầ]m|khu\s{1,2}v[uự]c)\s{1,2}(?:[đd][aậo][uũ]|g[uử]i|gi[uữ])\s{1,2}xe(?:\s{1,2}(?:[oô]\s{1,2}t[oô]|xe\s{1,2}m[aá]y))?|b[aã]i\s{1,2}xe|h[aầ]m\s{1,2}g[uử]i\s{1,2}xe|(?:free|car|customer)\s{1,2}parking(?:\s{1,2}(?:available|lot|space))?|parking(?:\s{1,2}(?:available|lot|space))?)(?![\p{L}\d])/iu;

/**
 * Extracts deterministic, ReDoS-safe title/description `custom_fields` for
 * `BANK_BRANCH_PLACE_CATEGORY_SLUGS` (`bank-branches`).
 *
 * Extracts only explicit factual evidence (`branch_type`, `services`, `atm_24_7`,
 * `cdm_deposit`, `open_saturday`, `has_parking`). Never fabricates SBV licenses,
 * SWIFT/BIC codes, transaction limits, security grades, or wait-time claims.
 */
export function extractBankBranchCustomFields(
  categorySlug: string,
  title: string,
  description?: string
): Record<string, string | number | boolean> {
  if (typeof title !== 'string' || typeof categorySlug !== 'string') return {};
  if (!BANK_BRANCH_PLACE_CATEGORY_SLUGS.has(categorySlug as CanonicalCategorySlug)) return {};

  const normalizedTitle = preparePlaceText(title, MAX_PLACE_EXTRACTION_TITLE_LEN);
  const normalizedDesc = preparePlaceText(description, MAX_PLACE_EXTRACTION_DESC_LEN);
  if (!normalizedTitle && !normalizedDesc) return {};

  const fields: ServiceCustomFields = {};

  const branchType =
    matchBankBranchTypeInText(normalizedTitle) ?? matchBankBranchTypeInText(normalizedDesc);
  if (branchType) fields.branch_type = branchType;

  const services = extractOrderedPlaceTags(
    normalizedTitle,
    normalizedDesc,
    BANK_BRANCH_SERVICE_RULES,
    8,
    BANK_BRANCH_NEGATION_PREFIX_RE,
    40
  );
  if (services) fields.services = services;

  const atm247 = extractPlaceFlag(
    normalizedTitle,
    normalizedDesc,
    BANK_BRANCH_ATM_24_7_NEGATED_RE,
    BANK_BRANCH_ATM_24_7_POSITIVE_RE
  );
  if (atm247 !== undefined) fields.atm_24_7 = atm247;

  const cdmDeposit = extractPlaceFlag(
    normalizedTitle,
    normalizedDesc,
    BANK_BRANCH_CDM_NEGATED_RE,
    BANK_BRANCH_CDM_POSITIVE_RE
  );
  if (cdmDeposit !== undefined) fields.cdm_deposit = cdmDeposit;

  const openSaturday = extractPlaceFlag(
    normalizedTitle,
    normalizedDesc,
    BANK_BRANCH_OPEN_SATURDAY_NEGATED_RE,
    BANK_BRANCH_OPEN_SATURDAY_POSITIVE_RE
  );
  if (openSaturday !== undefined) fields.open_saturday = openSaturday;

  const hasParking = extractPlaceFlag(
    normalizedTitle,
    normalizedDesc,
    BANK_BRANCH_PARKING_NEGATED_RE,
    BANK_BRANCH_PARKING_POSITIVE_RE
  );
  if (hasParking !== undefined) fields.has_parking = hasParking;

  return fields;
}

export class ProductNormalizer {
  /**
   * Normalizes raw scraped product, service, or place into canonical master candidate
   */
  public normalize(raw: ShopeeProduct): NormalizedProductCandidate {
    const safeRaw = raw && typeof raw === 'object' ? raw : ({} as ShopeeProduct);
    const safeRawRecord = safeRaw as unknown as Record<string, unknown>;
    const explicitCategorySlug =
      safeRaw.categorySlug ??
      (typeof safeRawRecord.category_slug === 'string' ? safeRawRecord.category_slug : undefined);
    const explicitEntityType =
      safeRaw.entityType ??
      (safeRawRecord.entity_type === 'service' ||
      safeRawRecord.entity_type === 'product' ||
      safeRawRecord.entity_type === 'place' ||
      safeRawRecord.entity_type === 'organization'
        ? safeRawRecord.entity_type
        : undefined);
    const title =
      typeof safeRaw.title === 'string'
        ? normalizeAirpods4Spelling(
            foldLookalikes(stripControlChars(safeRaw.title)).normalize('NFC')
          )
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 1000)
        : '';
    const hasExplicitCategorySlug =
      typeof explicitCategorySlug === 'string' &&
      CANONICAL_CATEGORY_SLUGS.has(
        stripControlChars(explicitCategorySlug).trim().toLowerCase() as CanonicalCategorySlug
      );
    const titleDetectedSlug = hasExplicitCategorySlug ? null : detectCategorySlug(title);
    const platformSlugHint: CanonicalCategorySlug | null =
      typeof safeRaw.platform === 'string' && BANK_SAVINGS_DEFAULT_PLATFORMS.has(safeRaw.platform)
        ? titleDetectedSlug === 'credit-cards'
          ? 'credit-cards'
          : 'bank-savings'
        : safeRaw.platform === 'vnpt' || safeRaw.platform === 'fpttelecom'
          ? 'internet-telecom'
          : typeof safeRaw.platform === 'string' && VPS_HOSTING_PLATFORMS.has(safeRaw.platform)
            ? 'vps-hosting'
            : typeof safeRaw.platform === 'string' &&
                CREDIT_CARD_BANK_PLATFORMS.has(safeRaw.platform)
              ? titleDetectedSlug === 'smartphones'
                ? 'credit-cards'
                : null
              : null;
    const detectedCategorySlug = hasExplicitCategorySlug
      ? detectCategorySlug(title, explicitCategorySlug)
      : (platformSlugHint ?? titleDetectedSlug ?? 'smartphones');
    const retailDefaultCategory =
      typeof safeRaw.platform === 'string' &&
      Object.hasOwn(RETAIL_INGESTION_DEFAULT_CATEGORY, safeRaw.platform)
        ? RETAIL_INGESTION_DEFAULT_CATEGORY[safeRaw.platform]
        : undefined;
    const categorySlug: CanonicalCategorySlug =
      !explicitCategorySlug &&
      retailDefaultCategory !== undefined &&
      detectedCategorySlug === 'smartphones' &&
      !/(?<![\p{L}\d])(?:iphone|ipad|macbook|laptop|điện\s*thoại|smartphone|tablet|tai\s*nghe|smartwatch|tivi)(?![\p{L}\d])/iu.test(
        title
      )
        ? retailDefaultCategory
        : detectedCategorySlug;

    // 1. Extract Brand
    // An app or service the product supports names no brand or model: "Smart Tivi Samsung
    // ... hỗ trợ Apple TV" is a Samsung TV (DOS/Rate#1195).
    // Strip leading earbud/wireless descriptor prefixes ("Tai nghe", "Bluetooth",
    // "True Wireless", "TWS") before brand detection (DOS/Rate#2030).
    const packagedTitle = stripLeadingPackagingLabel(stripServiceMentions(title), categorySlug);
    const rawIdentityTitle = !SERVICE_CATEGORY_SLUGS.has(categorySlug)
      ? stripLeadingPromoSimPrefix(packagedTitle)
      : packagedTitle;
    const identityTitle =
      categorySlug === 'earbuds'
        ? stripLeadingEarbudPrefixes(rawIdentityTitle, true)
        : !SERVICE_CATEGORY_SLUGS.has(categorySlug) &&
            !WAVE_E3_CATEGORY_SLUGS.has(categorySlug) &&
            !PLACE_CATEGORY_SLUGS.has(categorySlug) &&
            !ORGANIZATION_CATEGORY_SLUGS.has(categorySlug) &&
            !WAVE_E6_PRODUCT_CATEGORY_SLUGS.has(categorySlug) &&
            !WAVE_E1_CATEGORY_SLUGS.has(categorySlug)
          ? stripLeadingEarbudPrefixes(rawIdentityTitle, false)
          : rawIdentityTitle;
    let brand = 'Khác';
    if (SERVICE_CATEGORY_SLUGS.has(categorySlug)) {
      if (/\bcake\s*by\s*vpbank\b/i.test(identityTitle)) brand = 'Cake by VPBank';
      else if (/\bvietcombank\b|\bvcb\b/i.test(identityTitle)) brand = 'Vietcombank';
      else if (/\bacb\b/i.test(identityTitle)) brand = 'ACB';
      else if (/\bvnpt\b/i.test(identityTitle)) brand = 'VNPT';
      else if (
        /fpt\s*telecom/i.test(identityTitle) ||
        (categorySlug === 'internet-telecom' && /\bfpt\b/i.test(identityTitle))
      )
        brand = 'FPT Telecom';
      else if (/\bviettel\b/i.test(identityTitle) && !/viettel\s*store/i.test(identityTitle))
        brand = 'Viettel';
      else if (/techcombank|\btcb\b/i.test(identityTitle)) brand = 'Techcombank';
      else if (/\bbidv\b/i.test(identityTitle)) brand = 'BIDV';
      else if (/vietinbank/i.test(identityTitle)) brand = 'VietinBank';
      else if (/\bagribank\b/i.test(identityTitle)) brand = 'Agribank';
      else if (/\bmbbank\b|\bmb\s*bank\b/i.test(identityTitle)) brand = 'MB Bank';
      else if (/tpbank/i.test(identityTitle)) brand = 'TPBank';
      else if (/vpbank/i.test(identityTitle)) brand = 'VPBank';
      else if (/\bvib\b/i.test(identityTitle)) brand = 'VIB';
      else if (/\bhsbc\b/i.test(identityTitle)) brand = 'HSBC';
      else if (/\bshinhan(?:\s*bank)?\b/i.test(identityTitle)) brand = 'Shinhan Bank';
      else if (/\bsacombank\b/i.test(identityTitle)) brand = 'Sacombank';
      else if (/\beximbank\b/i.test(identityTitle)) brand = 'Eximbank';
      else if (/\bhdbank\b|\bhd\s*bank\b/i.test(identityTitle)) brand = 'HDBank';
      else if (/\bocb\b/i.test(identityTitle)) brand = 'OCB';
      else if (/\bmsb\b/i.test(identityTitle)) brand = 'MSB';
      else if (/\bseabank\b|\bsea\s*bank\b/i.test(identityTitle)) brand = 'SeABank';
      else if (/\bstandard\s*chartered\b/i.test(identityTitle)) brand = 'Standard Chartered';
      else if (/\buob\b/i.test(identityTitle)) brand = 'UOB';
      else if (/(?<![\p{L}\d])(?:nh[aâ]n\s*h[oò]a|nhanhoa)(?![\p{L}\d])/iu.test(identityTitle))
        brand = 'Nhân Hòa';
      else if (
        /(?<![\p{L}\d])(?:p\.?\s*a\.?\s*vi[eệ]t\s*nam|pavietnam)(?![\p{L}\d])/iu.test(identityTitle)
      )
        brand = 'P.A Việt Nam';
      else if (/\bhostvn\b/i.test(identityTitle)) brand = 'HOSTVN';
      else if (/\bbkns\b/i.test(identityTitle)) brand = 'BKNS';
      else if (/(?<![\p{L}\d])(?:long\s*v[aâ]n|longvan)(?![\p{L}\d])/iu.test(identityTitle))
        brand = 'Long Vân';
      else if (/\bvinahost\b/i.test(identityTitle)) brand = 'VinaHost';
      else if (safeRaw.platform === 'vietcombank') brand = 'Vietcombank';
      else if (safeRaw.platform === 'acb') brand = 'ACB';
      else if (safeRaw.platform === 'vnpt') brand = 'VNPT';
      else if (safeRaw.platform === 'fpttelecom') brand = 'FPT Telecom';
      else if (safeRaw.platform === 'vpbank') brand = 'VPBank';
      else if (safeRaw.platform === 'vib') brand = 'VIB';
      else if (safeRaw.platform === 'techcombank') brand = 'Techcombank';
      else if (safeRaw.platform === 'sacombank') brand = 'Sacombank';
      else if (safeRaw.platform === 'tpbank') brand = 'TPBank';
      else if (safeRaw.platform === 'hsbc') brand = 'HSBC';
      else if (safeRaw.platform === 'shinhan') brand = 'Shinhan Bank';
      else if (safeRaw.platform === 'vietinbank') brand = 'VietinBank';
      else if (safeRaw.platform === 'agribank') brand = 'Agribank';
      else if (safeRaw.platform === 'mbbank') brand = 'MB Bank';
      else if (safeRaw.platform === 'ocb') brand = 'OCB';
      else if (safeRaw.platform === 'msb') brand = 'MSB';
      else if (safeRaw.platform === 'bidv') brand = 'BIDV';
      else if (safeRaw.platform === 'hdbank') brand = 'HDBank';
      else if (safeRaw.platform === 'nhanhoa') brand = 'Nhân Hòa';
      else if (safeRaw.platform === 'pavietnam') brand = 'P.A Việt Nam';
      else if (safeRaw.platform === 'hostvn') brand = 'HOSTVN';
      else if (safeRaw.platform === 'bkns') brand = 'BKNS';
      else if (safeRaw.platform === 'longvan') brand = 'Long Vân';
      else if (safeRaw.platform === 'vinahost') brand = 'VinaHost';
    } else if (WAVE_E6_PRODUCT_CATEGORY_SLUGS.has(categorySlug)) {
      const detectWaveE6Brand = (src: string): string => {
        if (categorySlug === 'monitors') {
          if (/\bdell\b|ultrasharp|alienware/i.test(src)) return 'Dell';
          if (/\blg\b|ultragear|dualup/i.test(src)) return 'LG';
          if (/\basus\b|\brog\b|tuf\s*gaming|proart/i.test(src)) return 'Asus';
          if (/\bacer\b|predator|nitro/i.test(src)) return 'Acer';
          if (/\bmsi\b|\boptix\b/i.test(src)) return 'MSI';
          if (/\bbenq\b|\bzowie\b|\bmobiuz\b/i.test(src)) return 'BenQ';
          if (/\baoc\b|\bagon\b/i.test(src)) return 'AOC';
          if (/\bviewsonic\b/i.test(src)) return 'ViewSonic';
          if (/\bgigabyte\b|\baorus\b/i.test(src)) return 'Gigabyte';
          if (/\bphilips\b|\bevnia\b/i.test(src)) return 'Philips';
          if (/\bhkc\b/i.test(src)) return 'HKC';
          if (/\bktc\b/i.test(src)) return 'KTC';
          if (/\bsamsung\b|odyssey/i.test(src)) return 'Samsung';
          if (/\bhp\b|\bomen\b/i.test(src)) return 'HP';
          if (
            /\blenovo\b|thinkvision|legion|\bloq[\s-]{0,2}(?:2[2-9]|3[0-9])(?:g\d{1,2}[a-z]?|-\d{1,2})\b/i.test(
              src
            )
          )
            return 'Lenovo';
          if (/\bxiaomi\b|\bredmi\b/i.test(src)) return 'Xiaomi';
          if (/\bapple\b|studio\s*display|pro\s*display\s*xdr/i.test(src)) return 'Apple';
        } else if (categorySlug === 'cameras') {
          if (/\bcanon\b|\beos\b|\bpowershot\b|\bixus\b/i.test(src)) return 'Canon';
          if (/\bnikon\b|\bcoolpix\b/i.test(src)) return 'Nikon';
          if (/\bsony\b|\bilce-|\bdsc-|\bzv-[a-z0-9]/i.test(src)) return 'Sony';
          if (/\bfujifilm\b|\bfuji\b|\binstax\b/i.test(src)) return 'Fujifilm';
          if (/\bpanasonic\b|\blumix\b/i.test(src)) return 'Panasonic';
          if (/\bom\s*system\b/i.test(src)) return 'OM System';
          if (/\bolympus\b/i.test(src)) return 'Olympus';
          if (/\bleica\b/i.test(src)) return 'Leica';
          if (/\bricoh\b/i.test(src)) return 'Ricoh';
          if (/\bgopro\b/i.test(src)) return 'GoPro';
          if (/\bdji\b|\bosmo\s*(?:action|pocket)\b/i.test(src)) return 'DJI';
          if (/\binsta360\b/i.test(src)) return 'Insta360';
          if (/\bkodak\b/i.test(src)) return 'Kodak';
        }
        return 'Khác';
      };
      const ownBrandTitle = ownProductPart(identityTitle);
      brand = detectWaveE6Brand(ownBrandTitle);
      if (brand === 'Khác') {
        const strippedOwn = ownProductPart(identityTitle.replace(LEADING_PROMO_GROUPS, '').trim());
        if (strippedOwn && strippedOwn !== ownBrandTitle) {
          brand = detectWaveE6Brand(strippedOwn);
        }
      }
      if (brand === 'Khác') {
        const structuredHints = extractWaveE3StructuredBrandHints(safeRaw, safeRawRecord);
        const brandContext: WaveE3BrandSanitizeContext = {
          identityTitle,
          platform: safeRaw.platform,
          shopName: safeRaw.shop?.name,
          isMall: safeRaw.shop?.isMall,
        };
        for (const hint of structuredHints) {
          if (isDisallowedStructuredBrandHintNoise(hint)) continue;
          const sanitized = sanitizeWaveE3StructuredBrand(hint, brandContext);
          if (sanitized) {
            brand = sanitized;
            break;
          }
        }
      }
    } else if (WAVE_E1_CATEGORY_SLUGS.has(categorySlug)) {
      brand = detectWaveE1AllowlistBrand(identityTitle) ?? 'Khác';
      if (brand === 'Khác') {
        const structuredHints = extractWaveE3StructuredBrandHints(safeRaw, safeRawRecord);
        const brandContext: WaveE3BrandSanitizeContext = {
          identityTitle,
          platform: safeRaw.platform,
          shopName: safeRaw.shop?.name,
          isMall: safeRaw.shop?.isMall,
        };
        for (const hint of structuredHints) {
          if (isDisallowedStructuredBrandHintNoise(hint)) continue;
          const canonical = detectExactWaveE1StructuredAllowlistBrand(hint);
          if (canonical) {
            brand = canonical;
            break;
          }
          const sanitized = sanitizeWaveE3StructuredBrand(hint, brandContext);
          if (sanitized) {
            brand = detectExactWaveE1StructuredAllowlistBrand(sanitized) ?? sanitized;
            break;
          }
        }
      }
    } else if (WAVE_E3_CATEGORY_SLUGS.has(categorySlug)) {
      brand = detectWaveE3AllowlistBrand(identityTitle) ?? 'Khác';
      if (brand === 'Khác') {
        const structuredHints = extractWaveE3StructuredBrandHints(safeRaw, safeRawRecord);
        const brandContext: WaveE3BrandSanitizeContext = {
          identityTitle,
          platform: safeRaw.platform,
          shopName: safeRaw.shop?.name,
          isMall: safeRaw.shop?.isMall,
        };
        for (const hint of structuredHints) {
          if (isDisallowedStructuredBrandHintNoise(hint)) continue;
          const hintHasFor = STRUCTURED_BRAND_CONTAINS_FOR_RE.test(foldAccentsLower(hint));
          if (hintHasFor) {
            if (detectWaveE3AllowlistBrand(hint)) continue;
          } else {
            const canonical = detectWaveE3AllowlistBrand(hint);
            if (canonical) {
              brand = canonical;
              break;
            }
          }
          const sanitized = sanitizeWaveE3StructuredBrand(hint, brandContext);
          if (sanitized) {
            brand = sanitized;
            break;
          }
        }
        if (brand === 'Khác') brand = detectWaveE3SakuraFallbackBrand(identityTitle) ?? 'Khác';
      }
    } else if (
      REAL_ESTATE_PLACE_CATEGORY_SLUGS.has(categorySlug) ||
      BANK_BRANCH_PLACE_CATEGORY_SLUGS.has(categorySlug) ||
      HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS.has(categorySlug) ||
      SCHOOL_PLACE_CATEGORY_SLUGS.has(categorySlug)
    ) {
      const cleanBrandHint =
        typeof safeRaw.brand === 'string'
          ? stripControlChars(safeRaw.brand)
              .normalize('NFC')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 100)
          : '';
      if (cleanBrandHint) {
        brand = cleanBrandHint;
      } else if (BANK_BRANCH_PLACE_CATEGORY_SLUGS.has(categorySlug)) {
        brand = detectBankBrandFromTitle(identityTitle) ?? brand;
      }
    } else if (PLACE_CATEGORY_SLUGS.has(categorySlug)) {
      if (/\bhighlands\s*coffee\b/i.test(identityTitle)) brand = 'Highlands Coffee';
      else if (/\bthe\s*coffee\s*house\b/i.test(identityTitle)) brand = 'The Coffee House';
      else if (/(?<![\p{L}\d])ph[uú]c\s*long(?![\p{L}\d])/iu.test(identityTitle))
        brand = 'Phúc Long';
      else if (/(?<![\p{L}\d])trung\s*nguy[eê]n(?:\s*legend)?(?![\p{L}\d])/iu.test(identityTitle))
        brand = 'Trung Nguyên';
      else if (/\bkatinat\b/i.test(identityTitle)) brand = 'Katinat';
      else if (/\bstarbucks\b/i.test(identityTitle)) brand = 'Starbucks';
      else if (/(?<![\p{L}\d])ph[eê]\s*la(?![\p{L}\d])/iu.test(identityTitle)) brand = 'Phê La';
      else if (/(?<![\p{L}\d])c[oộ]ng\s*c[aà]\s*ph[eê](?![\p{L}\d])/iu.test(identityTitle))
        brand = 'Cộng Cà Phê';
      else if (/\bmixue\b/i.test(identityTitle)) brand = 'Mixue';
      else if (/(?<![\p{L}\d])pizza\s*4p['’]?s(?![\p{L}\d])/iu.test(identityTitle))
        brand = "Pizza 4P's";
      else if (/\bgogi(?:\s*house)?\b/i.test(identityTitle)) brand = 'Gogi House';
      else if (/\bkichi[-\s]*kichi\b/i.test(identityTitle)) brand = 'Kichi-Kichi';
      else if (/\bmanwah\b/i.test(identityTitle)) brand = 'Manwah';
      else if (/\bhaidilao\b/i.test(identityTitle)) brand = 'Haidilao';
      else if (/\bjollibee\b/i.test(identityTitle)) brand = 'Jollibee';
      else if (/\bkfc\b/i.test(identityTitle)) brand = 'KFC';
      else if (/\blotteria\b/i.test(identityTitle)) brand = 'Lotteria';
      else if (/(?<![\p{L}\d])mcdonald['’]?s(?![\p{L}\d])/iu.test(identityTitle))
        brand = "McDonald's";
      else if (/(?<![\p{L}\d])m[uườ][oờ]ng\s*thanh(?![\p{L}\d])/iu.test(identityTitle))
        brand = 'Mường Thanh';
      else if (/\bvinpearl\b/i.test(identityTitle)) brand = 'Vinpearl';
      else if (/\bintercontinental\b/i.test(identityTitle)) brand = 'InterContinental';
      else if (/\bmarriott\b/i.test(identityTitle)) brand = 'Marriott';
      else if (/\bsheraton\b/i.test(identityTitle)) brand = 'Sheraton';
      else if (/\bhilton\b/i.test(identityTitle)) brand = 'Hilton';
      else if (/\bpullman\b/i.test(identityTitle)) brand = 'Pullman';
      else if (/\bnovotel\b/i.test(identityTitle)) brand = 'Novotel';
      else if (/\bmercure\b/i.test(identityTitle)) brand = 'Mercure';
      else if (/\bibis\b/i.test(identityTitle)) brand = 'ibis';
      else if (/\bsofitel\b/i.test(identityTitle)) brand = 'Sofitel';
      else if (/(?<![\p{L}\d])meli[aá](?![\p{L}\d])/iu.test(identityTitle)) brand = 'Meliá';
      else if (/\bhyatt\b/i.test(identityTitle)) brand = 'Hyatt';
      else if (/\bla\s*siesta\b/i.test(identityTitle)) brand = 'La Siesta';
      else if (/\bsojo\b/i.test(identityTitle)) brand = 'SOJO';
      else if (/\ba25\b/i.test(identityTitle)) brand = 'A25';
      else if (/(?<![\p{L}\d])nha\s*khoa\s*kim(?![\p{L}\d])/iu.test(identityTitle))
        brand = 'Nha khoa Kim';
      else if (/(?<![\p{L}\d])nha\s*khoa\s*paris(?![\p{L}\d])/iu.test(identityTitle))
        brand = 'Nha khoa Paris';
      else if (/\bcalifornia\s*fitness\b/i.test(identityTitle)) brand = 'California Fitness & Yoga';
      else if (/\bciti\s*gym\b/i.test(identityTitle)) brand = 'CitiGym';
      else if (/\belite\s*fitness\b/i.test(identityTitle)) brand = 'Elite Fitness';
      else if (/\bget\s*fit\s*gym\b/i.test(identityTitle)) brand = 'Getfit Gym';
      else if (/\bthe\s*new\s*gym\b/i.test(identityTitle)) brand = 'The New Gym';
      else if (/\bswequity\b/i.test(identityTitle)) brand = 'Swequity';
      else if (/(?<![\p{L}\d])thu\s*c[uú]c(?![\p{L}\d])/iu.test(identityTitle)) brand = 'Thu Cúc';
      else if (/\bkangnam\b/i.test(identityTitle)) brand = 'Kangnam';
      else if (/\bseoul\s*center\b/i.test(identityTitle)) brand = 'Seoul Center';
      else if (/(?<![\p{L}\d])ng[oọ]c\s*dung(?![\p{L}\d])/iu.test(identityTitle))
        brand = 'Ngọc Dung';
      else if (/\bmailisa\b/i.test(identityTitle)) brand = 'Mailisa';
      else if (/(?<![\p{L}\d])g[aà]\s*spa(?![\p{L}\d])/iu.test(identityTitle)) brand = 'Gà Spa';
      else if (/\bhasaki\s*(?:clinic(?:\s*(?:&|and|và)\s*spa)?|spa)\b/iu.test(identityTitle))
        brand = 'Hasaki Clinic & Spa';
      else if (/\bshynh\s*house\b/i.test(identityTitle)) brand = 'Shynh House';
      else if (/\bmenard\b/i.test(identityTitle)) brand = 'Menard';
      else if (/\bapollo\s*english\b/i.test(identityTitle)) brand = 'Apollo English';
      else if (/\bbritish\s*council\b/i.test(identityTitle)) brand = 'British Council';
      else if (/\bwall\s*street\s*english\b/i.test(identityTitle)) brand = 'Wall Street English';
      else if (/\bielts\s*fighter\b/i.test(identityTitle)) brand = 'IELTS Fighter';
      else if (/\bdol\s*english\b/i.test(identityTitle)) brand = 'DOL English';
      else if (/\blanguage\s*link\b/i.test(identityTitle)) brand = 'Language Link';
      else if (/\bapax(?:\s*(?:english|leaders?))?\b/i.test(identityTitle)) brand = 'Apax';
      else if (/(?<![\p{L}\d])ms\.?\s*hoa(?![\p{L}\d])/iu.test(identityTitle)) brand = 'Ms Hoa';
      else if (
        categorySlug === 'english-centers' &&
        /(?<![\p{L}\d])ila(?![\p{L}\d])/iu.test(identityTitle)
      )
        brand = 'ILA';
      else if (
        categorySlug === 'english-centers' &&
        (/(?<![\p{L}\d])vus(?![\p{L}\d])/iu.test(identityTitle) ||
          /anh\s*văn\s*hội\s*việt\s*mỹ/iu.test(identityTitle))
      )
        brand = 'VUS';
      else if (
        categorySlug === 'english-centers' &&
        /(?<![\p{L}\d])acet(?![\p{L}\d])/iu.test(identityTitle)
      )
        brand = 'ACET';
      else if (
        categorySlug === 'english-centers' &&
        /(?<![\p{L}\d])yola(?![\p{L}\d])/iu.test(identityTitle)
      )
        brand = 'YOLA';
      else if (
        categorySlug === 'english-centers' &&
        /(?<![\p{L}\d])zim(?![\p{L}\d])/iu.test(identityTitle)
      )
        brand = 'ZIM';
      else if (
        categorySlug === 'english-centers' &&
        /(?<![\p{L}\d])ames(?![\p{L}\d])/iu.test(identityTitle)
      )
        brand = 'AMES';
    } else if (ORGANIZATION_CATEGORY_SLUGS.has(categorySlug)) {
      const cleanBrandHint =
        typeof safeRaw.brand === 'string'
          ? stripControlChars(safeRaw.brand)
              .normalize('NFC')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 100)
          : '';
      if (cleanBrandHint) {
        brand = cleanBrandHint;
      } else if (identityTitle) {
        brand = identityTitle.slice(0, 100);
      }
    }
    if (
      brand === 'Khác' &&
      !SERVICE_CATEGORY_SLUGS.has(categorySlug) &&
      !WAVE_E1_CATEGORY_SLUGS.has(categorySlug) &&
      !WAVE_E3_CATEGORY_SLUGS.has(categorySlug) &&
      !PLACE_CATEGORY_SLUGS.has(categorySlug) &&
      !ORGANIZATION_CATEGORY_SLUGS.has(categorySlug) &&
      !WAVE_E6_PRODUCT_CATEGORY_SLUGS.has(categorySlug)
    ) {
      // An iPhone or iPad named as what the product fits is not its brand: "Tai nghe Samsung
      // Galaxy Buds3 Pro ... cho Android iPhone" is Samsung's, not Apple's (DOS/Rate#3676).
      const compatAt = identityTitle.search(
        /(?<![\p{L}\d])(?:cho|for|tương\s*thích(?:\s*với)?|dùng\s*cho|compatible\s*with)\s+(?:android\s*(?:[/,&]|và|and)?\s*)?(?:iphone|ipad|ios)(?![\p{L}\d])/iu
      );
      const ownBrandTitle =
        compatAt > 0 &&
        /samsung|galaxy|xiaomi|redmi|poco|\bsony\b|w[fh]-1000|xperia|oppo|vivo|realme|lenovo|garmin/i.test(
          identityTitle.slice(0, compatAt)
        )
          ? identityTitle.slice(0, compatAt)
          : identityTitle;
      // Not the "ipad" in Xiaomi's "Mipad" (DOS/Rate#826).
      if (/apple|iphone|(?<![a-z])ipad|macbook|airpods/i.test(ownBrandTitle)) brand = 'Apple';
      else if (/samsung|galaxy/i.test(identityTitle)) brand = 'Samsung';
      else if (/xiaomi|redmi|poco|\bmi\s*pad\b/i.test(identityTitle)) brand = 'Xiaomi';
      else if (/\bsony\b|w[fh]-1000|w[fh]1000xm|xperia/i.test(identityTitle)) brand = 'Sony';
      else if (
        /\bgarmin\b|forerunner|fenix|venu|vivo(?:active|smart|move|fit|sport|life)/i.test(
          identityTitle
        )
      )
        brand = 'Garmin';
      else if (
        /\blenovo\b|thinkpad|ideapad|legion|\bthinkbook\b|\byoga\s*(?:(?:smart\s*)?tab\d*|pad)\b|\btab\s*yoga\b|\bloq[\s-]{0,2}(?:(?:2[2-9]|3[0-9])(?:g\d{1,2}[a-z]?|-\d{1,2})|tower)\b/i.test(
          identityTitle
        ) ||
        hasLoqLaptopMention(identityTitle) ||
        hasLenovoYogaLaptopMention(identityTitle)
      )
        brand = 'Lenovo';
      else if (/oppo|\benco\s{0,2}(?:air|buds|free|w\d|x\d)/i.test(identityTitle)) brand = 'OPPO';
      // Not "Vivobook" / "Vivo Book" (Asus) (DOS/Rate#761); Garmin's Vivo lines are matched above.
      else if (/\bvivo(?!\s*book)/i.test(identityTitle)) brand = 'Vivo';
      else if (/realme/i.test(identityTitle)) brand = 'Realme';
      // Not "Google TV" / "Google Ti vi": the TV OS is no brand (DOS/Rate#3607, Coocaa 55V75).
      else if (/google[\s-]*pixel|(?<![\p{L}\d])pixel(?![\p{L}\d])/iu.test(identityTitle))
        brand = 'Google';
      else if (
        /\basus\b|\brog\b|zenbook|vivo\s*book|tuf\s*(?:gaming|dash)|\bexpertbook\b/i.test(
          identityTitle
        )
      )
        brand = 'Asus';
      else if (/\bdell\b|inspiron|\bxps\b|alienware|latitude|\bvostro\b/i.test(identityTitle))
        brand = 'Dell';
      // "Omen" as a word: Sennheiser "Momentum" is not HP; skip horsepower like "1 HP".
      else if (
        /\bhp\b/i.test(identityTitle.replace(/\b(?:0?[.,]\d+|[1-9](?:[.,]\d+)?)\s*hp\b/gi, ' ')) ||
        /pavilion|victus|\bomen\b|elitebook|\bprobook\b|\bomnibook\b|envy/i.test(identityTitle)
      )
        brand = 'HP';
      else if (
        /\bacer\b|nitro\s*(?:v\b|\d)|swift|predator|\btravelmate\b/i.test(identityTitle) ||
        hasAspireLaptopMention(identityTitle)
      )
        brand = 'Acer';
      else if (
        /\bmsi\b|katana|cyborg|stealth/i.test(identityTitle) ||
        hasMsiPrestigeLaptopMention(identityTitle) ||
        hasMsiModernLaptopMention(identityTitle)
      )
        brand = 'MSI';
      else if (/\bhuawei\b|matepad|\bmatebook\b|freebuds|watch\s*gt/i.test(identityTitle))
        brand = 'Huawei';
      else if (/\bbose\b/i.test(identityTitle)) brand = 'Bose';
      else if (/\bjbl\b/i.test(identityTitle)) brand = 'JBL';
      else if (/\bsennheiser\b/i.test(identityTitle)) brand = 'Sennheiser';
      else if (/oneplus/i.test(identityTitle)) brand = 'OnePlus';
      // Nothing and its CMF line, only with a product line after the name: "nothing" alone
      // is an English word. "Nothing Phone (3)", "CMF by Nothing Phone 2 Pro", "CMF Phone 1".
      // Read from the product's own part, so "Honor X9c kèm tai nghe Nothing Ear (a)" stays
      // the Honor (DOS/Rate#1446).
      else if (NOTHING_BRAND.test(ownProductPart(identityTitle))) brand = 'Nothing';
      else if (/\bhonor\b|magicbook/i.test(identityTitle)) brand = 'Honor';
      else {
        const ownIdentity = ownProductPart(identityTitle);
        const audioMatch =
          categorySlug === 'earbuds'
            ? AUDIO_BRAND_PATTERNS.find(([pattern]) => pattern.test(ownIdentity))
            : undefined;
        if (audioMatch) {
          brand = audioMatch[1];
        } else if (categorySlug === 'earbuds' && /\bbeats\b/i.test(ownIdentity)) {
          brand = 'Beats';
        } else if (/quietcomfort/i.test(identityTitle)) {
          brand = 'Bose';
        } else if (
          /tour\s*pro|tune\s*\d+|\b(?:live|tune|wave)\s{0,2}(?:beam|buds|flex)\b|\blive\s{0,2}pro\b/i.test(
            identityTitle
          )
        ) {
          brand = 'JBL';
        } else if (/momentum/i.test(identityTitle)) {
          brand = 'Sennheiser';
        } else {
          const applianceBrand = detectApplianceBrand(identityTitle, {
            includeAmbiguousWaveE1Brands: false,
          });
          if (applianceBrand) {
            brand = applianceBrand;
          } else if (
            /\bimac\b|\bmac\s*(?:mini|studio)\b|homepod|\bvision\s*pro\b/i.test(identityTitle) &&
            !/\b(?:cho|for|giống)\s+(?:imac|mac|homepod|vision)/i.test(identityTitle)
          ) {
            // Apple's desktops and speakers, last so another brand wins, and not when the title
            // only names what it fits or looks like ("Bàn phím cho Mac mini") (DOS/Rate#819).
            brand = 'Apple';
          }
        }
      }
    }

    // 2. Extract Model
    let model = '';
    let appleSize = '';
    let appleProled = false;
    // Spellings that split a tier word from its model number read like the joined ones
    // (DOS/Rate#1090). `title` has single spaces, so each gap is one optional space.
    // Each rewrite applies only where the name ends right after it: the title ends, or a
    // separator, a size ("256GB"), a RAM/ROM pair ("8/256"), a network or "Chính hãng"
    // follows, so "Tab S9 - Ultra slim case", "Tab S9 - Ultra 2-in-1 case" and "A55 + Tặng"
    // keep their keys.
    // Nothing writes the generation in brackets: "Phone (3a)" keys like "Phone 3a", "Ear
    // (a)" like "Ear a" and "Ear (open)" like "Ear open", as the bracketed generations of
    // #1194 do; before the tier rewrites, so "Phone (3a) (Pro)" keeps its Pro. "CMF by
    // Nothing" is its CMF line (DOS/Rate#1446).
    let modelTitle = (
      brand === 'Nothing'
        ? identityTitle
            .replace(/\bcmf by nothing\b/gi, 'Nothing CMF')
            // "Nothing - Phone (3)" and "NothingPhone (3)" are "Nothing Phone (3)".
            .replace(/\bnothing ?(?:- ?)?(?=phone|ear|headphone|cmf)/gi, 'Nothing ')
            .replace(
              /\b(phone|ear|headphone|watch|buds) ?\( ?(\d{1,2}[a-z]?|[a-z]|open|stick) ?\)/gi,
              '$1 $2'
            )
        : identityTitle
    )
      // "15 - ProMax", "S24-Ultra" and "15 (ProMax)" are "15 ProMax" and "S24 Ultra".
      .replace(
        /(?<=\d[a-z]?) ?- ?(pro ?max|pro|plus|ultra|mini|lite|fe)\b(?= ?(?:$|[-,(]|\d+(?:[.,]\d+)? ?(?:gb|tb)\b|\d+ ?\/ ?\d+|[45]g\b|lte\b|chính\b))/gi,
        ' $1'
      )
      .replace(
        /(?<=\d[a-z]?) ?\( ?(pro ?max|pro|plus|ultra|mini|lite|fe) ?\)(?= ?(?:$|[-,(]|\d+(?:[.,]\d+)? ?(?:gb|tb)\b|\d+ ?\/ ?\d+|[45]g\b|lte\b|chính\b))/gi,
        ' $1 '
      )
      // A "+" set apart after a model number or its "Pro" ("S24 +", "iPhone 15 +", "Note
      // 13 Pro +") is the Plus. "A55 8 + 256GB" is a RAM/ROM pair and keeps its key. The
      // text before the "+" is checked on a bounded slice rather than by a variable-length
      // lookbehind (CodeQL js/polynomial-redos).
      .replace(
        / \+(?= ?(?:$|[-,]|\d+(?:[.,]\d+)? ?(?:gb|tb)\b|[45]g\b|lte\b|chính\b))/gi,
        (plus: string, at: number, text: string) =>
          /(?:\b[a-z]+ ?\d+[a-z]?|\d[a-z]? pro)$/i.test(text.slice(Math.max(0, at - 32), at))
            ? '+ '
            : plus
      )
      .replace(/ {2,}/g, ' ')
      .trim();
    // Samsung's "Galaxy S 24" and "Tab S 9" are the S24 and the Tab S9; spaced
    // "Galaxy Buds 4" / "Galaxy Buds 4 Pro" / "Galaxy Buds 4Pro" normalize to
    // "Galaxy Buds4" / "Galaxy Buds4 Pro", and "Galaxy Watch 8/9" to "Galaxy Watch8/9",
    // to match Wave 1 and Wave 2 seed keys (DOS/Rate#2030, #2048).
    if (brand === 'Samsung') {
      modelTitle = modelTitle
        .replace(/\b(galaxy|tab) s (\d{1,2})\b/gi, '$1 S$2')
        .replace(/\b(galaxy\s{1,2}buds)\s{0,2}(\d{1,2})\s{0,2}(pro|fe|plus)\b/gi, '$1$2 $3')
        .replace(
          /\b(galaxy\s+buds)\s+(\d{1,2})(?![\d.\p{L}]|,\d|\s*(?:\/\s*\d|GB|TB|inch|in\b|"))/giu,
          '$1$2'
        )
        .replace(
          /\b(galaxy\s+watch)\s+([89])(?![\d./\p{L}]|,\d|\s*(?:\/|GB|TB|inch|in\b|"))/giu,
          '$1$2'
        );
    } else {
      if (brand === 'Anker') {
        modelTitle = modelTitle.replace(/\bsoundcore\s+by\s+anker\b/gi, 'Anker Soundcore');
      }
      if (brand === 'Honor') {
        // Honor MagicPad tablets key as "honor:magicpad-*" whether written spaced or joined (DOS/Rate#2048).
        modelTitle = modelTitle.replace(/\bmagic\s+pad\b/gi, 'MagicPad');
      }
      // Non-Samsung earbuds such as "OPPO Enco Buds2" normalize unspaced Buds<N>
      // to spaced "Buds <N>" to match their seeded keys (DOS/Rate#2048).
      modelTitle = modelTitle
        .replace(/\b(buds)\s{0,2}(\d{1,2})\s{0,2}(pro|plus|lite|active|se)\b/gi, '$1 $2 $3')
        .replace(/\b(buds)(\d{1,2})(?![\d./\p{L}]|,\d|\s*(?:\/|GB|TB|inch|in\b|"))/giu, '$1 $2');
    }
    if (brand === 'Apple' && !WAVE_E6_PRODUCT_CATEGORY_SLUGS.has(categorySlug)) {
      // "(2nd generation)" is the generation number: "Watch Ultra (2nd generation)" is
      // "Watch Ultra 2", "AirPods Pro (2nd generation)" is "AirPods Pro 2" (DOS/Rate#817).
      // One optional space before the "(" keeps a single space in the name; a leading
      // `\s*` would be quadratic on long whitespace (CodeQL js/polynomial-redos).
      let appleTitle = modelTitle
        .replace(/ ?\(\s*(\d{1,2})(?:st|nd|rd|th)\s*gen(?:eration)?\s*\)/gi, ' $1')
        // Generation words read as the number: "Apple TV 4K thế hệ 3", "Gen 3", "3rd Gen"
        // and "II" are the 3rd and 2nd generation, in parentheses too: "AirPods (thế hệ
        // thứ 3)" is the "AirPods 3" (DOS/Rate#1194).
        .replace(/ ?\(\s*(?:thế\s*hệ\s*(?:thứ\s*)?|gen(?:eration)?\s*)(\d{1,2})\s*\)/gi, ' $1')
        .replace(/\bthế\s*hệ\s*(?:thứ\s*)?(\d{1,2})\b/gi, '$1')
        .replace(/\b(\d{1,2})(?:st|nd|rd|th)\s*gen(?:eration)?\b/gi, '$1')
        .replace(/\bgen(?:eration)?\s*(\d{1,2})\b/gi, '$1')
        .replace(
          /\b(pro|ultra|se|4k|homepod|airpods|pencil|max|mini|air) (ii|iii|iv)\b/gi,
          (_: string, line: string, roman: string) =>
            `${line} ${ROMAN_GENERATIONS[roman.toLowerCase()]}`
        );
      // An iPhone or iPad named after another Apple product as what it fits is not the
      // product: "AirPods Pro 2 cho iPhone Air" is the AirPods (DOS/Rate#819).
      const fitsAt = appleTitle.search(/ (?:cho|for) (?:iphone|ipad)\b/i);
      // Only another family counts: "Ốp lưng iPhone cho iPhone 15" is still the iPhone 15.
      if (
        fitsAt > 0 &&
        /airpods|\bwatch\b|macbook|apple\s*pencil/i.test(appleTitle.slice(0, fitsAt))
      )
        appleTitle = appleTitle.slice(0, fitsAt);
      // An Apple line in a gift or bundle after another Apple product is not the product:
      // "HomePod mini tặng dây Apple Watch Series 10" is the HomePod mini, "Apple TV 4K tặng
      // AirPods Pro 2" the Apple TV (DOS/Rate#1407), "AirPods Pro 2 tặng ốp iPhone 16" the
      // AirPods (DOS/Rate#1422).
      const ownAppleTitle = ownProductPart(appleTitle);
      const rawOwnAppleTitle = ownProductPart(rawIdentityTitle);
      const lineTitle = (line: string) =>
        namesAppleFamilyOtherThan(ownAppleTitle, line) ? ownAppleTitle : appleTitle;
      const iphoneMatch = lineTitle('iPhone').match(
        /iphone\s*(\d+e\b|(?:1[6-9]|[2-9]\d) e(?= ?\d+ ?(?:gb|tb)\b)|\d+(?:\s*(?:pro\s*max|pro|plus|mini|air)|\+(?= ?(?:$|[-,]|\d+(?:[.,]\d+)? ?(?:gb|tb)\b|[45]g\b|lte\b|chính\b)))?|air\b|duo\b|se(?:\s*(?:\(\s*(?:2020|2022|2025)\s*\)|(?:2020|2022|2025)\b|(?:gen\s*)?[234]\b))?)/i
      );
      // The base iPad by its chip, "iPad A16" or "iPad (A16)", and "iPad Gen 10" like
      // "iPad 10" (DOS/Rate#817).
      const ipadMatch = lineTitle('iPad').match(
        // A screen size before the line ("iPad 11 Pro M4") is skipped (DOS/Rate#819).
        /ipad\s*(?:\(\s*)?(?:\d{2}(?:[.,]\d)?\s*(?:inch\s*)?(?=pro|air|mini))?(pro\s*m\d+|air\s*m\d+|air\s*[1-9](?!\d|[.,]\d|g\b|\s*(?:gb|tb|inch\b|in\b|"|''))|pro|air|mini(?:\s*[1-9](?!\d|[.,]\d|g\b|\s*(?:gb|tb|inch\b|in\b|"|'')))?|gen\s*\d+|a\d{2}\b|\d+(?!\d|\s*(?:pro|air|mini)\b))/i
      );
      const macbookMatch = lineTitle('MacBook').match(
        /macbook\s*(pro\s*m\d+(?:\s*(?:pro|max))?|air\s*m\d+|air|pro|neo\b)/i
      );
      const watchMatch = lineTitle('Watch').match(
        // "Ultra 49mm" is the case size, not a generation (DOS/Rate#819). "Watch S10" is
        // the Series 10; only a generation (1 to 19) right after "Watch", with no unit or
        // letter after it, counts, so an "S 42mm" size, a "S 16cm" or "S 14-16cm" band
        // length or a "S/M" band is no series (DOS/Rate#1402).
        /(?:apple\s*)?watch\s*(ultra(?:\s*\d+(?!\d|\s*mm\b))?|series\s*\d+|se(?:\s*\d+(?!\d|\s*(?:mm|gb|tb)\b)|(?![a-z]))|s ?(?:1\d|[1-9])(?![\d.,a-z]|\s*(?:mm|cm|gb|tb|inch)\b| ?[-–] ?\d+(?:[.,]\d+)? ?cm\b))/i
      );
      const airpodsMatch = lineTitle('AirPods').match(
        // Each run of spaces has exactly one `\s*` that can match it, so long
        // whitespace cannot backtrack polynomially (CodeQL js/polynomial-redos).
        /airpods\s*(?:(pro)(?:\s*(?:(?:gen|thế\s*hệ)\s*|\(\s*)?(\d+))?|(max)|(?:(?:gen|thế\s*hệ)\s*)?(\d+))/i
      );

      // True when no Apple line is named and the model fell back to the iPhone.
      let noLine = false;
      // Retail titles often put the chip after the screen size ("iPad Pro 11 inch M4",
      // "MacBook Air 13 inch M3"); pick it up wherever it sits.
      const chipMatch = modelTitle.match(/\b(M\d)(?:\s+(Pro|Max))?\b/i);
      const chip = chipMatch ? chipMatch[1].toUpperCase() : '';

      if (iphoneMatch && iphoneMatch[1]) {
        const normalizedIphoneSuffix = iphoneMatch[1]
          .replace(/[()]/g, ' ')
          .replace(/\bgen\s*/i, '')
          .replace(/\s+/g, ' ')
          .trim()
          // "17 E 256GB" is the 17e: a spaced "e" counts only for an e-line generation (16 on)
          // right before a storage, so a stray "E" never makes an "iPhone 13e".
          .replace(/^(\d+) ?E\b/i, '$1e')
          .replace(/^se\b/i, 'SE')
          // The 2020 and 2022 iPhone SE are the 2nd and 3rd generation (DOS/Rate#819).
          .replace(/^SE 2020$/, 'SE 2')
          .replace(/^SE 2022$/, 'SE 3')
          // "iPhone Air" and "iPhone Duo" have no number (DOS/Rate#817).
          .replace(
            /^(air|duo)$/i,
            (line: string) => line[0]!.toUpperCase() + line.slice(1).toLowerCase()
          )
          // "15+" is "15 Plus" (DOS/Rate#1090).
          .replace(/^(\d+)\+$/, '$1 Plus')
          // "16ProMax" and "16 ProMax" are "16 Pro Max" (DOS/Rate#815).
          .replace(/^(\d+)(?=pro|plus|mini|air)/i, '$1 ')
          .replace(/\b(pro)(max)\b/i, '$1 $2');
        model = `iPhone ${normalizedIphoneSuffix}`;
      } else if (ipadMatch && ipadMatch[1]) {
        // Apple names the base iPad by its chip from the A16 on, so an A16 or later chip
        // after the screen size or generation is the model: "iPad 11 inch (A16)" and
        // "iPad 11 2025 A16" are the iPad (A16). Earlier ones go by generation: "iPad 10" and
        // "iPad Gen 10 (A14 Bionic)" stay the 10th (DOS/Rate#817, #819).
        // The first A-chip counts, and only up to another iPad or a comparison: "iPad 10
        // so sánh với iPad A16" and "iPad 9 chip A13 - A16 sắp về" keep their generation.
        const chipAfter = /^(?:gen\s*)?\d+$/i.test(ipadMatch[1])
          ? appleTitle
              .slice((ipadMatch.index ?? 0) + ipadMatch[0].length)
              .split(/\bipad\b|so sánh|\bvs\b/i)[0]!
              .match(/\ba(\d{2})\b/i)
          : null;
        let line =
          chipAfter && Number(chipAfter[1]) >= 16
            ? `A${chipAfter[1]}`
            : ipadMatch[1]
                .trim()
                .replace(/^gen\s*/i, '')
                .replace(/^a(\d{2})$/i, 'A$1')
                // The 11th generation is the iPad (A16) (DOS/Rate#819).
                .replace(/^11$/, 'A16');
        // An iPad Air generation without a chip is its own model; the 6th and 7th are the M2
        // and M3 Airs, keyed like titles that name the chip, and a named M chip wins: "iPad
        // Air 5 M1" is the "iPad Air M1" (DOS/Rate#819). The chip is read only from the Air's
        // own part of the title, before a "+" bundle or a "cho/for" accessory phrase.
        const air = line.match(/^air\s*([1-9])$/i);
        const airChip = air
          ? appleTitle
              .slice(ipadMatch.index ?? 0)
              .split(/ ?\+ | (?:cho|for) /i)[0]!
              .match(/\b(M\d)\b/i)?.[1]
              ?.toUpperCase()
          : undefined;
        if (air)
          line = airChip
            ? `Air ${airChip}`
            : air[1] === '6'
              ? 'Air M2'
              : air[1] === '7'
                ? 'Air M3'
                : `Air ${air[1]}`;
        // "iPad mini 6" and "iPad mini 7" are two models, not one "iPad mini"; Apple calls the
        // 7th "iPad mini (A17 Pro)", and "8.3 inch" or "8,3 inch" is the screen (DOS/Rate#819).
        // One digit, not a "5G" or "4G" network or a storage ("mini 64 Wifi").
        // "iPad mini (2026)" is the mini 8, so the chains that write the year key like the
        // ones that write the number (DOS/Rate#1491). The older years keep their stored
        // "ipad-mini" key ("iPad mini 2024", DOS/Rate#819) until a re-key decides otherwise.
        // Its chip names it too: FPT Shop and TGDD write "iPad mini A20 Pro", as A17 Pro
        // names the mini 7 (DOS/Rate#1502). Only the chip in the product's own part counts,
        // the first one: not a gift or bundle ("tặng ốp Galaxy A20", "+ Galaxy A20") nor
        // what a comparison names ("A20 Pro so sánh A17 Pro").
        // The own part ends at a "+" (but "+ Cellular" is the iPad's own), a gift or fit
        // word after any non-letter ("(Tặng"), a gift written without diacritics before
        // what is given ("tang op", "kem but"; a lone "Kem" is a colour), another iPad or
        // a comparison. A "|" is a spec separator and does not end it. Its first A-chip
        // counts, and a Galaxy model ("Galaxy A20") is none; "A15/A20" is the A15, no
        // mini 8 (DOS/Rate#1510).
        const mini = line.match(/^mini\s*([1-9])?$/i);
        const ownPart = mini
          ? appleTitle
              .slice((ipadMatch.index ?? 0) + ipadMatch[0].length)
              .normalize('NFC')
              .split(
                /\s*\+(?!\s*(?:cellular|lte|5g|4g)\b)|(?<![\p{L}\d])(?:kèm|tặng)(?!\p{L})|(?<![\p{L}\d])(?:tương thích|dùng cho)(?:\s+(?:với|cho))?\s+(?:ipad|iphone|galaxy|samsung|apple|macbook|xiaomi|oppo|vivo|huawei|máy)(?!\p{L})|(?<![\p{L}\d])(?:tang|kem|qua tang)\s+(?:op|but|sac|cap|tai|day|bao|kinh|cuong luc|phu kien)\b|\bipad\b|so sánh|\bvs\b/iu
              )[0]!
          : '';
        const chipMatch_ = /(?<!galaxy\s{0,3})\ba(\d{2})(\s*pro)?\b/iu.exec(ownPart);
        const miniChip =
          chipMatch_?.[1] === '20'
            ? '20'
            : chipMatch_?.[1] === '17' && chipMatch_[2]
              ? '17'
              : undefined;
        // The A17 Pro names the mini 7 whatever year is written. A launch year other than
        // 2026 overrules only an A20: "iPad mini 2019 A20" is no mini 8 (DOS/Rate#1510).
        const miniYear = /^\s*\(?\s*(20\d\d)\s*\)?(?![\d\p{L}])/iu.exec(ownPart)?.[1];
        if (mini)
          line = `mini${
            mini[1]
              ? ` ${mini[1]}`
              : miniChip === '17'
                ? ' 7'
                : miniChip === '20'
                  ? miniYear && miniYear !== '2026'
                    ? ''
                    : ' 8'
                  : miniYear === '2026'
                    ? ' 8'
                    : ''
          }`;
        model = /^(pro|air)$/i.test(line) && chip ? `iPad ${line} ${chip}` : `iPad ${line}`;
      } else if (macbookMatch && macbookMatch[1]) {
        const line = macbookMatch[1].trim().replace(/^neo$/i, 'Neo');
        model =
          /^(pro|air)$/i.test(line) && chip
            ? `MacBook ${line} ${chip}${chipMatch?.[2] ? ` ${chipMatch[2]}` : ''}`
            : `MacBook ${line}`;
      } else if (watchMatch && watchMatch[1]) {
        // "S10" keys like "Series 10" (DOS/Rate#1402).
        model = `Watch ${watchMatch[1].trim().replace(/^s ?(?=\d)/i, 'Series ')}`;
      } else if (airpodsMatch) {
        if (airpodsMatch[1]) {
          const rawGen = airpodsMatch[2];
          // FPT Shop names 2nd-gen AirPods Pro by release/USB-C refresh year ("AirPods Pro 2022",
          // "AirPods Pro 2023") (DOS/Rate#643).
          const proGen = rawGen === '2022' || rawGen === '2023' ? '2' : rawGen;
          model = `AirPods Pro${proGen ? ` ${proGen}` : ''}`;
        } else if (airpodsMatch[3]) {
          model = 'AirPods Max';
        } else if (airpodsMatch[4]) {
          model =
            airpodsMatch[4] === '4' && isAirpods4AncTitle(rawOwnAppleTitle)
              ? 'AirPods 4 ANC'
              : `AirPods ${airpodsMatch[4]}`;
        } else {
          model = 'AirPods';
        }
      } else {
        // No line matched: keep the family the title names first rather than call it an
        // iPhone ("MacBook M4", "Apple \"iPad\" 256GB") (DOS/Rate#817).
        let first = Infinity;
        let familyEnd = 0;
        model = 'iPhone';
        for (const [family, name] of APPLE_FAMILIES) {
          const found = appleTitle.match(family);
          const at = found?.index ?? -1;
          if (at >= 0 && at < first) [first, model, familyEnd] = [at, name, at + found![0].length];
        }
        // Desktop Macs go by their chip like the MacBooks; otherwise a generation or year right
        // after the line keeps "HomePod 2" and "Apple TV 4K 2022" apart (DOS/Rate#819).
        const generation = appleTitle
          .slice(familyEnd)
          .match(/^ ?\(? ?([1-9]|20\d{2})\b(?! ?(?:gb|tb)\b)/i);
        if (/^(?:Mac mini|Mac Studio|iMac)$/.test(model) && chip)
          model = `${model} ${chip}${chipMatch?.[2] ? ` ${chipMatch[2]}` : ''}`;
        else if (
          /^(?:TV|TV 4K|HomePod|HomePod mini|Mac mini|Mac Studio|iMac|Pencil)$/.test(model) &&
          generation
        )
          // Retailers name an Apple TV 4K or HomePod by its year as often as by its generation.
          model = `${model} ${APPLE_GENERATION_BY_YEAR[`${model} ${generation[1]}`] ?? generation[1]}`;
        else if (model === 'Pencil') {
          const pencil = appleTitle.slice(familyEnd).match(/^ ?\(? ?(pro|usb-?c)\b/i);
          if (pencil) model = /^pro$/i.test(pencil[1]!) ? 'Pencil Pro' : 'Pencil USB-C';
        }
        noLine = first === Infinity;
      }
      // A part number or chip names the generation a title leaves out: "Apple TV 4K
      // MN873SA/A" and "Apple TV 4K (A15)" are the 3rd (2022). A part number also names a
      // title with no line. A stated generation always wins, and only the product's own
      // part of the title counts, before a "+" bundle or what it fits (DOS/Rate#1194).
      const ownTitle = appleTitle.split(/ ?\+ | (?:cho|for|tương thích|dùng cho|kèm|tặng) /i)[0]!;
      const part = Array.from(
        ownTitle.matchAll(/\b(m[a-z0-9]{4})(?:[a-z]{1,2}(?:\/a)?)?\b/gi),
        m => {
          const partNumber = m[1]!.toUpperCase();
          return Object.hasOwn(APPLE_PART_NUMBERS, partNumber)
            ? APPLE_PART_NUMBERS[partNumber]
            : undefined;
        }
      ).find(Boolean);
      if (part && (model === part[0] || noLine)) model = part[1];
      else {
        const chipGeneration = APPLE_CHIP_GENERATIONS.find(
          ([line, chipPattern]) => model === line && chipPattern.test(ownTitle)
        );
        if (chipGeneration) model = chipGeneration[2];
      }
      if (model === 'AirPods 4' && isAirpods4AncTitle(rawOwnAppleTitle)) {
        model = 'AirPods 4 ANC';
      }
      // A line Apple sells in more than one size keys each size apart: the 11 and 13 inch
      // iPad Pro, or the 42 and 46mm Watch Series, are two products at two prices. A title
      // without its size keeps the size-less key, and one-size lines (Watch Ultra 49mm,
      // iPad mini, MacBook Neo) never carry one (DOS/Rate#1113).
      appleSize = readAppleSize(model, appleTitle);
      if (appleSize) model = `${model} ${appleSize}`;
      if (/^MacBook\s+Pro\b/i.test(model) && /\bproled(?:\s+xdr)?\b/i.test(ownAppleTitle)) {
        model = `${model} PROLED`;
        appleProled = true;
      }
    } else if (brand === 'Sony' && /w([fh])-?1000xm(\d+)/i.test(modelTitle)) {
      // "WF1000XM5" without the hyphen is the same model (DOS/Rate#815).
      const m = modelTitle.match(/w([fh])-?1000xm(\d+)/i);
      model = `W${m?.[1]?.toUpperCase()}-1000XM${m?.[2]}`;
    } else if (brand === 'Asus' && /zenbook\s*s\s*14/i.test(modelTitle)) {
      model = 'Zenbook S 14';
    } else if (brand === 'Lenovo' && /thinkpad\s*x1\s*carbon\s*gen\s*12/i.test(modelTitle)) {
      model = 'ThinkPad X1 Carbon Gen 12';
    } else if (
      brand === 'Garmin' &&
      /forerunner\s*265[ -]?s(?![\p{L}\p{M}])(?! ?[/-] ?[a-z])/iu.test(modelTitle)
    ) {
      // The 265S is the 42mm model, not the 46mm 265 (DOS/Rate#1222): "265S", "265 S",
      // "265-S", "265S42mm", but not a "265 S/M" band size or a word ("265 Sport", and
      // "265 Sạc nhanh", whose next letter is not ASCII, DOS/Rate#1262).
      model = 'Forerunner 265S';
    } else if (brand === 'Garmin' && /forerunner\s*265/i.test(modelTitle)) {
      model = 'Forerunner 265';
    } else if (brand === 'Samsung' && /galaxy\s*watch\s*ultra/i.test(modelTitle)) {
      model = 'Galaxy Watch Ultra';
    } else if (brand === 'Samsung' && /galaxy\s*buds\s*3\s*pro/i.test(modelTitle)) {
      model = 'Galaxy Buds3 Pro';
    } else if (brand === 'Samsung' && /galaxy\s*tab\s*s10\s*ultra/i.test(modelTitle)) {
      model = 'Galaxy Tab S10 Ultra';
    } else if (
      brand === 'Samsung' &&
      /galaxy\s*tab\s*a11(?![\p{L}\d+])(?!\s*(?:\+|plus))/iu.test(modelTitle) &&
      /(?<![\p{L}\d])wi[\s-]?fi(?![\p{L}\d])|(?<![\p{L}\d])x133n?(?![\p{L}\d])/iu.test(
        modelTitle
      ) &&
      !/(?<![\p{L}\d])(?:4g|5g|lte|sim|cellular|x135g?)(?![\p{L}\d])/iu.test(modelTitle)
    ) {
      // The Tab A11 sells as a Wi-Fi model (SM-X133N) and an LTE model (SM-X135G) with different
      // prices and weights; the LTE master already exists as `galaxy-tab-a11`, so the Wi-Fi
      // one keys apart (DOS/Rate#3514). Other tablets keep one key for both (DOS/Rate#2027).
      model = 'Galaxy Tab A11 Wi-Fi';
    } else if (
      brand === 'Samsung' &&
      categorySlug === 'tablets' &&
      resolveSamsungTabS10FeVariant(modelTitle) === '5g'
    ) {
      // The Tab S10 FE sells as a Wi-Fi model (SM-X520) and a 5G model (SM-X526) at distinct
      // prices and weights (497 g vs 500 g); the Wi-Fi master already exists as
      // `samsung:galaxy-tab-s10-fe:128gb`, so the 5G model keys apart (DOS/Rate-Services#1782).
      model = 'Galaxy Tab S10 FE 5G';
    } else if (
      brand === 'Xiaomi' &&
      categorySlug === 'tablets' &&
      resolveRedmiPad2Variant(modelTitle) !== null
    ) {
      // Redmi Pad 2 sells in Vietnam as Wi-Fi 4GB/128GB (base), Wi-Fi 6GB/128GB, and 4G 128GB
      // at distinct prices (DOS/Rate-Services#1782).
      const pad2Variant = resolveRedmiPad2Variant(modelTitle);
      if (pad2Variant === '4g') {
        model = 'Redmi Pad 2 4G';
      } else if (pad2Variant === 'wifi-6gb') {
        model = 'Redmi Pad 2 WiFi 6GB';
      } else {
        model = 'Redmi Pad 2';
      }
    } else if (brand === 'Xiaomi' && /pad\s*6s\s*pro/i.test(modelTitle)) {
      model = 'Pad 6S Pro';
    } else if (brand === 'Xiaomi' && /pad\s*7\s*pro/i.test(modelTitle)) {
      model = 'Pad 7 Pro';
    } else if (WAVE_E1_CATEGORY_SLUGS.has(categorySlug)) {
      const ownModelTitle = ownProductPart(
        withoutLeadingPromoWords(modelTitle.replace(LEADING_PROMO_GROUPS, '').trim(), brand)
      );
      let extractedSku: string | null = null;
      for (const rawTok of ownModelTitle.split(/\s+/)) {
        const cleanTok = trimModelCodeToken(rawTok);
        if (cleanTok.length < 5 || isIgnoredWaveE1SkuToken(cleanTok)) continue;
        if (!/[a-z]/i.test(cleanTok) || !/\d/.test(cleanTok)) continue;
        const digitCount = (cleanTok.match(/\d/g) ?? []).length;
        if (/[a-z0-9]-[a-z0-9]/i.test(cleanTok) || digitCount >= 2 || cleanTok.length >= 6) {
          extractedSku = stripParenthesisedColourCode(cleanTok.replace(/\//g, '-'));
          break;
        }
      }
      if (extractedSku && categorySlug === 'tvs' && brand === 'Samsung') {
        extractedSku = addSamsungTvCodePrefix(stripSamsungTvRegionSuffix(extractedSku));
      } else if (extractedSku && categorySlug === 'air-purifiers' && brand === 'Philips') {
        extractedSku = stripPhilipsPurifierVersionSuffix(extractedSku);
      } else if (extractedSku && brand === 'LG') {
        extractedSku = stripLgMarketSuffix(extractedSku);
      } else if (extractedSku && brand === 'Sharp') {
        extractedSku = foldSharpColourList(extractedSku);
      }
      if (extractedSku) {
        model = extractedSku;
      } else {
        let cleanedAppliance: string;
        const allowlistStripRe = APPLIANCE_BRAND_STRIP_PATTERNS.get(brand);
        if (allowlistStripRe) {
          cleanedAppliance = ownModelTitle.replace(allowlistStripRe, ' ');
        } else if (brand !== 'Khác') {
          const brandAliases: string[] = [brand];
          const foldedBrand = foldAccentsPreservingCase(brand);
          if (foldedBrand && foldedBrand !== brand) brandAliases.push(foldedBrand);
          cleanedAppliance = stripWordBoundedAliases(ownModelTitle, brandAliases);
        } else {
          cleanedAppliance = ownModelTitle;
        }
        cleanedAppliance = cleanedAppliance.replace(/ {2,}/g, ' ').trim();
        if (categorySlug !== 'tvs') {
          const withoutCatPrefix = cleanedAppliance
            .replace(
              /^(?:hàng\s+)?(?:chính\s+hãng\s+)?(?:máy\s*lọc\s*(?:không\s*)?khí|air\s*purifier|máy\s*giặt(?:\s*sấy)?|tủ\s*lạnh|điều\s*hòa|điều\s*hoà|máy\s*lạnh)\s+/iu,
              ''
            )
            .trim();
          if (
            withoutCatPrefix &&
            /^[a-z]/i.test(withoutCatPrefix) &&
            !/^(?:inverter|wifi|1|2)\b/i.test(withoutCatPrefix)
          ) {
            cleanedAppliance = withoutCatPrefix;
          }
        }
        const tokens: string[] = [];
        for (const tok of cleanedAppliance.split(/\s+/).filter(Boolean)) {
          if (tokens.length >= 5) break;
          if (
            /^(?:inch|hỗ|tích|có|tặng|kèm|quà|\+|\(|\[|-|chính|mới|inverter|wifi|netflix|youtube|4k|8k)$/iu.test(
              tok.normalize('NFC')
            )
          ) {
            break;
          }
          tokens.push(trimTrailingCharSet(tok, ',;'));
        }
        model = dropUnclosedParenthesis(tokens.join(' '));
      }
    } else if (SERVICE_CATEGORY_SLUGS.has(categorySlug)) {
      const ownServiceTitle = ownProductPart(
        withoutLeadingPromoWords(modelTitle.replace(LEADING_PROMO_GROUPS, '').trim(), brand)
      );
      const brandVariants = [
        brand,
        ...(brand === 'FPT Telecom' ? ['FPT'] : []),
        ...(brand === 'Shinhan Bank' ? ['Shinhan'] : []),
        ...(brand === 'MB Bank' ? ['MBBank'] : []),
        ...(brand === 'HDBank' ? ['HD Bank'] : []),
        ...(brand === 'SeABank' ? ['Sea Bank'] : []),
        ...(brand === 'Nhân Hòa' ? ['Nhan Hoa', 'NhanHoa'] : []),
        ...(brand === 'P.A Việt Nam' ? ['PA Viet Nam', 'P.A Viet Nam', 'PAVietNam'] : []),
        ...(brand === 'Long Vân' ? ['Long Van', 'LongVan'] : []),
      ];
      const brandRe =
        brand !== 'Khác'
          ? new RegExp(
              `(?<![\\p{L}\\d])(?:${brandVariants.map(escapeRegExp).join('|')})(?![\\p{L}\\d])`,
              'giu'
            )
          : null;
      const cleanedService = (brandRe ? ownServiceTitle.replace(brandRe, ' ') : ownServiceTitle)
        .replace(/ {2,}/g, ' ')
        .trim();
      const tokens: string[] = [];
      for (const tok of cleanedService.split(/\s+/).filter(Boolean)) {
        if (tokens.length >= 8) break;
        if (/^(?:\(|\[|-|tặng|kèm|\+)$/iu.test(tok.normalize('NFC'))) break;
        tokens.push(trimTrailingCharSet(tok, ',;'));
      }
      model = dropUnclosedParenthesis(tokens.join(' '));
    } else if (WAVE_E6_PRODUCT_CATEGORY_SLUGS.has(categorySlug)) {
      const preOwnWaveE6Title = withoutLeadingPromoWords(
        modelTitle.replace(LEADING_PROMO_GROUPS, '').trim(),
        brand
      );
      const ownWaveE6Title = ownProductPart(
        categorySlug === 'cameras' ? normalizeCameraKitPrefix(preOwnWaveE6Title) : preOwnWaveE6Title
      );
      const brandAliases: string[] = [];
      if (brand !== 'Khác') {
        brandAliases.push(brand);
        if (brand === 'Fujifilm') brandAliases.push('Fuji');
        const foldedBrand = foldAccentsPreservingCase(brand);
        if (foldedBrand && foldedBrand !== brand) brandAliases.push(foldedBrand);
      }
      let cleanedE6 = (
        brandAliases.length > 0
          ? stripWordBoundedAliases(ownWaveE6Title, brandAliases)
          : ownWaveE6Title
      )
        .replace(/\[[^[\]]*\]/g, ' ')
        .replace(
          /\(\s*(?:tặng|kèm|quà|km|khuyến\s*mãi|free|chính\s*hãng|bảo\s*hành)[^()]*\)/giu,
          ' '
        )
        .replace(/ {2,}/g, ' ')
        .trim();
      if (categorySlug === 'monitors') {
        cleanedE6 = cleanedE6
          // A parenthesised spec list ("(27 inch/FHD/IPS/144Hz/1ms)", "(Full HD/ IPS/
          // 144Hz)") describes the panel and is no part of the model (DOS/Rate#3519).
          .replace(
            /\(\s*(?:\d{2}(?:[.,]\d{1,2})?(?:\s{0,2}(?:"|''|″)|[\s-]{0,3}inch(?:es)?(?![\p{L}\d]))|(?:full\s*hd|fhd|qhd|wqhd|uhd|2k|4k|led|lcd|ips|va|tn|oled|\d{3,4}\s*x\s*\d{3,4})(?![\p{L}\d-]))(?:[^()]|\([^()]*\))*\)/giu,
            ' '
          )
          // The list may nest one parenthesis ("1ms (MPRT)") and a colour in parentheses is no
          // part of the model (DOS/Rate#3688).
          .replace(/\(\s*(?:đen|trắng|bạc|xám|black|white|silver|grey|gray)\s*\)/giu, ' ');
        const isMonitorSizeTok = (val: string, nextVal?: string): boolean =>
          /^\d{2}(?:[.,]\d{1,2})?(?:"|''|″|-?inch(?:es)?)?$/i.test(val) &&
          (/(?:"|''|″|-?inch(?:es)?)$/i.test(val) ||
            (nextVal !== undefined && /^(?:inch(?:es)?|in)[,;|]?$/i.test(nextVal)));
        // A monitor model code: letters and digits together, five characters or more ("U2424H",
        // "LS27HG400EEXXV"), not a spec such as "144Hz" or "1920x1080".
        const isMonitorModelCodeTok = (val: string): boolean => {
          const bare = val.replace(/^[([]+|[)\],;]+$/g, '');
          return (
            /^(?=[^\s]*\d)(?=[^\s]*\p{L})[\p{L}\d][\p{L}\d-]{4,}$/u.test(bare) &&
            !/^\d+(?:[.,]\d+)?(?:hz|ms|w|bit|gb|mp)$/iu.test(bare) &&
            !/^\d{3,4}x\d{3,4}/iu.test(bare) &&
            // Glued spec words (HDR400, 2K165Hz, FHD75Hz, 1440p) are no model code.
            !/^(?:hdr\d*|[248]k\d*hz|(?:fhd|qhd|uhd|hd)\d+hz|\d{3,4}p)$/iu.test(bare)
          );
        };
        const collectMonitorTokens = (src: string): string[] => {
          const cleanedSrc = src
            .replace(/ {2,}/g, ' ')
            .replace(
              /^(?:(?:màn\s*hình|man\s*hinh)(?:\s+(?:máy\s*tính|may\s*tinh|vi\s*tính|vi\s*tinh|pc|gaming|cong|phẳng|đồ\s*họa|đồ\s*hoạ|văn\s*phòng|rời|di\s*động|chuyên\s*đồ\s*họa|chơi\s*game|led|lcd|ips|oled|va|mini\s*led|ultrawide)){0,3}|(?:gaming|ultrawide|computer|pc|curved|oled|4k|2k|portable|ips)\s+monitors?)\s+/iu,
              ''
            )
            .replace(/^(?:[24-8]k|gaming|ultrawide|curved|portable)\s+monitors?\s+/iu, '')
            .replace(/^[-:|/,\s]+/, '')
            .trim();
          const collected: string[] = [];
          const rawTokens = cleanedSrc.split(/\s+/).filter(Boolean);
          const hasMonitorModelCodeSoon = (startIdx: number): boolean => {
            for (let j = startIdx; j < Math.min(rawTokens.length, startIdx + 4); j += 1) {
              const look = rawTokens[j]!.normalize('NFC');
              if (isMonitorModelCodeTok(look)) return true;
              const bare = look.replace(/^[([]+|[)\],;]+$/g, '');
              if (
                !MONITOR_SPEC_SKIP_RE.test(bare) &&
                !isMonitorSizeTok(look, rawTokens[j + 1]) &&
                !/^(?:inch(?:es)?|in)$/iu.test(bare)
              ) {
                return false;
              }
            }
            return false;
          };
          const hasUpcomingMonitorModelCode = (startIdx: number): boolean => {
            for (let j = startIdx; j < rawTokens.length; j += 1) {
              const look = rawTokens[j]!.normalize('NFC');
              if (/^(?:chính|bảo|tặng|kèm|\+|\(|\[|-)$/iu.test(look)) break;
              if (isMonitorSizeTok(look, rawTokens[j + 1])) continue;
              if (/^(?:inch|in|4k|2k|5k|8k|\d+hz|\d+(?:[.,]\d+)?ms|\d+w|\d+bit)$/iu.test(look)) {
                continue;
              }
              if (/\d/.test(look)) return true;
            }
            return false;
          };
          for (let idx = 0; idx < rawTokens.length; idx += 1) {
            const tok = rawTokens[idx]!;
            const normTok = tok.normalize('NFC');
            if (collected.length >= 6) break;
            if (collected.length === 0) {
              // Skip leading bare screen size before model code ("27 inch P2725H", "27-inch U2724D").
              if (idx + 1 < rawTokens.length && isMonitorSizeTok(normTok, rawTokens[idx + 1])) {
                if (/^(?:inch(?:es)?|in)$/i.test(rawTokens[idx + 1]!)) idx += 1;
                continue;
              }
              if (/^(?:inch|in)$/i.test(normTok)) continue;
              // Skip leading panel/spec word right before a model code ("27\" OLED GO27Q24" ->
              // "GO27Q24") while leaving series-prefixed panel lines ("Odyssey OLED G9 ...") intact.
              const leadSpecTok = normTok.replace(/^[([]+|[)\],;]+$/g, '');
              if (
                (MONITOR_SPEC_SKIP_RE.test(leadSpecTok) ||
                  /^(?:oled|qd-?oled|w-?oled|mini-?led|qled)$/iu.test(leadSpecTok)) &&
                hasMonitorModelCodeSoon(idx + 1)
              ) {
                continue;
              }
            } else {
              // A size or a panel spec between the series and the model code ("Dell Pro 21.5"
              // E2225HM", "Odyssey G4 G40H FHD LS27HG400EEXXV") is skipped, so a title that
              // states the same model in another order keys the same (DOS/Rate#3688).
              const specTok = normTok.replace(/^[([]+|[)\],;]+$/g, '');
              if (
                !collected.some(isMonitorModelCodeTok) &&
                (isMonitorSizeTok(normTok, rawTokens[idx + 1]) ||
                  MONITOR_SPEC_SKIP_RE.test(specTok)) &&
                hasMonitorModelCodeSoon(idx + 1)
              ) {
                if (/^(?:inch(?:es)?|in)$/i.test(rawTokens[idx + 1] ?? '')) idx += 1;
                continue;
              }
              if (isMonitorSizeTok(normTok, rawTokens[idx + 1])) {
                break;
              }
              // Once the model code is in, a size glued to a separator ('27"|DisplayPort') ends it.
              if (
                collected.some(isMonitorModelCodeTok) &&
                (/\|/.test(normTok) || /^\d{2}(?:[.,]\d{1,2})?(?:"|''|″)/.test(normTok))
              ) {
                break;
              }
              if (
                /^(?:oled|qd-?oled|w-?oled|mini-?led|qled)$/iu.test(normTok) &&
                !/\d/.test(collected.join('')) &&
                hasUpcomingMonitorModelCode(idx + 1)
              ) {
                const cleanPanelTok = trimTrailingCharSet(tok, ',;()[]').replace(/^[([ ]+/g, '');
                if (cleanPanelTok) collected.push(cleanPanelTok);
                continue;
              }
              // Once a monitor model code has been collected, a parenthesised or bracketed group
              // (e.g. "(Chân xoay)", "(2560x1440/Fast IPS/300Hz)", "[Tặng cáp]") ends the model,
              // unless it is a closed parenthesised model code like "(ELA6568EU)" or model year
              // like "(2026)" (DOS/Rate-Services#1782).
              const trimmedParenTok = trimTrailingCharSet(normTok, ',;');
              if (
                collected.some(isMonitorModelCodeTok) &&
                /^[([]/.test(trimmedParenTok) &&
                !(
                  trimmedParenTok.startsWith('(') &&
                  trimmedParenTok.endsWith(')') &&
                  (isMonitorModelCodeTok(trimmedParenTok) || /^\(20\d{2}\)$/.test(trimmedParenTok))
                )
              ) {
                break;
              }
              // Trailing descriptor words after a model code ("GS25F2A Gaming", "LS32HG806ESXXV
              // Fast IPS") end the model rather than leaking into the key (DOS/Rate#3688).
              const bareAfterCode = normTok.replace(/^[([]+|[)\],;]+$/g, '');
              if (
                collected.some(isMonitorModelCodeTok) &&
                (/^(?:gaming|fast-(?:ips|va|tn|oled))$/iu.test(bareAfterCode) ||
                  (/^fast$/iu.test(bareAfterCode) &&
                    /^(?:ips|va|tn|oled)$/iu.test(
                      (rawTokens[idx + 1] ?? '').replace(/^[([]+|[)\],;]+$/g, '')
                    )))
              ) {
                break;
              }
              if (
                /^(?:inch|ips|va|tn|oled|qd-?oled|w-?oled|mini-?led|qled|fhd|full|hd|qhd|wqhd|uwqhd|dqhd|uhd|4k|2k|5k|6k|8k|\d+hz|\d+(?:[.,]\d+)?ms|led|wled|lcd|hdmi|displayport|type-?c|usb-?c|đen|trắng|bạc|xám|chính|bảo|tặng|kèm|\+|\(|\[|\||-)$/iu.test(
                  normTok.replace(/^[([]+|[)\],;]+$/g, '') || normTok
                ) ||
                (/^mini$/iu.test(normTok) && /^led$/iu.test(rawTokens[idx + 1] ?? ''))
              ) {
                break;
              }
            }
            const cleanTok = trimTrailingCharSet(tok, ',;()[]').replace(/^[([ ]+/g, '');
            // "LS27D300GAEXXV/27inch" or "U2424H/23.8 inch/FullHD": the code ends at the slash.
            const slashAt = cleanTok.indexOf('/');
            const afterSlash = slashAt > 0 ? cleanTok.slice(slashAt + 1) : '';
            const nextTokAfterSlash = rawTokens[idx + 1]?.normalize('NFC') ?? '';
            // Only a size after the slash ends it: "27E1N1300AE/74" is one Philips code.
            if (
              slashAt > 0 &&
              isMonitorModelCodeTok(cleanTok.slice(0, slashAt)) &&
              (/^\d{2}(?:[.,]\d{1,2})?(?:-?inch(?:es)?|in|"|''|″)(?:[/,;|]|$)/iu.test(afterSlash) ||
                (/^\d{2}(?:[.,]\d{1,2})?$/u.test(afterSlash) &&
                  /^inch(?:es)?(?:[/,;|]|$)/iu.test(nextTokAfterSlash)))
            ) {
              collected.push(cleanTok.slice(0, slashAt));
              break;
            }
            if (cleanTok) collected.push(cleanTok);
          }
          return collected;
        };
        let tokens = collectMonitorTokens(cleanedE6);
        if (brand === 'Asus') {
          // Strip Asus monitor factory MPNs (`90LM...`, `90LA...`), parenthesised or bare
          // hyphenated, only when the collector still retains another monitor model code so
          // MPN-only listings keep distinct MPN keys (DOS/Rate-Services#1782).
          const withoutAsusMpn = cleanedE6
            .replace(/\(\s*90l[ma][a-z0-9-]{4,}\s*\)/giu, ' ')
            .replace(/(?<![\p{L}\d])90l[ma][a-z0-9]{2,}-[a-z0-9]{4,}(?![\p{L}\d])/giu, ' ');
          if (withoutAsusMpn !== cleanedE6) {
            const strippedTokens = collectMonitorTokens(withoutAsusMpn);
            if (strippedTokens.some(isMonitorModelCodeTok)) {
              tokens = strippedTokens;
            }
          }
        }
        // Asus titles state the series or leave it out for one monitor ("TUF Gaming VG27AQM5A",
        // "TUF VG27AQM5A", "VG27AQM5A"; "ProArt Display PA329CRV", "ProArt PA329CRV"): the model
        // code alone names it, so the series words are no part of the key (DOS/Rate#3688).
        if (brand === 'Asus' && tokens.some(isMonitorModelCodeTok)) {
          for (let t = tokens.length - 1; t >= 0; t -= 1) {
            const lower = tokens[t]!.toLowerCase();
            const prev = (tokens[t - 1] ?? '').toLowerCase();
            if (
              lower === 'tuf' ||
              (lower === 'gaming' && prev === 'tuf') ||
              (lower === 'display' && prev === 'proart')
            ) {
              tokens.splice(t, 1);
            }
          }
        }
        model = tokens.join(' ');
      } else {
        cleanedE6 = cleanedE6
          .replace(
            /^(?:(?:bộ|bo)\s+)?(?:(?:máy\s*ảnh|may\s*anh)(?:\s+(?:mirrorless|dslr|kỹ\s*thuật\s*số|du\s*lịch|chụp\s*lấy\s*liền|lấy\s*liền|compact|film|chuyên\s*nghiệp|quay\s*vlog)){0,2}|(?:camera|máy\s*quay)(?:\s+(?:hành\s*động|hanh\s*dong|hành\s*trình|kỹ\s*thuật\s*số|cầm\s*tay|thể\s*thao|vlog|360|phim|mini|4k|8k|chống\s*rung|action\s*cam(?:era)?)){0,4}|action\s*cam(?:era)?)\s+/iu,
            ''
          )
          .replace(/\(\s*(?:body(?:\s+only)?|thân\s*máy)\s*\)/giu, ' ')
          // A retailer's SKU after the name is no model word: "Osmo Pocket 4P Standard
          // Combo_PP-041STD" and "Combo PP-041STDW" are the Standard Combo; DJI writes its
          // order codes as two letters, a dash and three digits (DOS/Rate#3519).
          .replace(/(?<=[\p{L}\d]) {0,2}_[A-Z]{1,3}-?\d{3}[A-Z0-9&+-]*(?![\p{L}\d])/gu, code =>
            brand === 'DJI' ? ' ' : code
          )
          .replace(
            /(?<![\p{L}\d])[A-Z]{2}-\d{3}[A-Z]{0,4}(?:&[A-Z]{2,4}\d{0,2})?(?![\p{L}\d])/gu,
            code => (brand === 'DJI' ? ' ' : code)
          )
          // DJI's Osmo Nano order codes have no dash ("ON001&OD001"), and a colour in
          // parentheses is no part of the model (DOS/Rate#3688).
          .replace(/(?<![\p{L}\d])[A-Z]{2}\d{3}(?:&[A-Z]{2}\d{3})(?![\p{L}\d])/gu, code =>
            brand === 'DJI' ? ' ' : code
          )
          .replace(/\(\s*(?:đen|trắng|bạc|xám|black|white|silver|grey|gray)\s*\)/giu, ' ')
          // GoPro writes "Hero13" and "Hero 13" for one camera.
          .replace(/(?<![\p{L}\d])hero(?=\d{1,2}(?![\p{L}\d]))/giu, code =>
            brand === 'GoPro' ? `${code} ` : code
          )
          // DJI's own titles join the combo with a separator: "Osmo Action 4 | Standard Combo".
          // The model would stop at the separator and key the body alone (DOS/Rate#3557).
          .replace(
            /\s*[|/–—-]\s*(?=(?:standard|adventure|creator|vlog|travel|diving|motorcycling|cycling)\s+combo(?![\p{L}\d]))/giu,
            separator => (brand === 'DJI' ? ' ' : separator)
          )
          .replace(
            /(?<![\p{L}\d])(?:body(?:\s+only)?|thân\s*máy|mirrorless|dslr)(?![\p{L}\d])/giu,
            ' '
          )
          .replace(/(?<![\p{L}\d])(?:h[aà]ng\s+)?ch[ií]nh\s+h[aã]ng(?![\p{L}\d])/giu, ' ')
          .replace(/\s+/g, ' ')
          .replace(/^[-:|/,\s]+/, '')
          .trim();
        const tokens: string[] = [];
        const cameraTokens = cleanedE6.split(/\s+/).filter(Boolean);
        for (let idx = 0; idx < cameraTokens.length; idx += 1) {
          const tok = cameraTokens[idx]!;
          if (tokens.length >= 7) break;
          const normTok = tok.normalize('NFC');
          if (tokens.length > 0) {
            const nextNormTok = (cameraTokens[idx + 1] ?? '').normalize('NFC');
            if (
              /^(?:chính|bảo|bh|tặng|kèm|\(|\[|-|\||\/|4k|8k|full-?frame|aps-?c|\d+(?:[.,]\d+)?mp|hàng|mới|camera|máy|quay|chống|\d{1,2}th[aá]ng)$/iu.test(
                normTok
              ) ||
              (/^\d{1,2}$/.test(normTok) && /^th[aá]ng[,;.)\]]*$/iu.test(nextNormTok))
            ) {
              break;
            }
          }
          const cleanTok = trimTrailingCharSet(tok, ',;()[]').replace(/^[([ ]+/g, '');
          if (cleanTok) tokens.push(cleanTok);
        }
        model = tokens.join(' ');
        // DJI sells the Osmo Action 4 as the Standard Combo by default, so a plain "Osmo Action
        // 4" (or "... Standard") title is that master, not a separate one (DOS/Rate#3519).
        // The model stops at a separator ("Action 4 | Adventure Combo"), so the whole title
        // must name no other combo or variant for the fold to apply.
        if (
          brand === 'DJI' &&
          /^osmo\s+action\s+4(?:\s+standard)?$/iu.test(model) &&
          !/(?<![\p{L}\d])(?:adventure|vlog|creator|diving|motorcycling|cycling|combo|pro|plus|max)(?![\p{L}\d])/iu.test(
            modelTitle
          )
        ) {
          model = 'Osmo Action 4 Standard Combo';
        }
      }
      if (!slugify(model)) {
        model = ownWaveE6Title || title;
      }
    } else if (WAVE_E3_CATEGORY_SLUGS.has(categorySlug)) {
      const baseE3Title = withoutLeadingPromoWords(
        modelTitle.replace(LEADING_PROMO_GROUPS, '').trim(),
        brand
      );
      const brandAliases: string[] = [];
      if (brand !== 'Khác') {
        brandAliases.push(brand);
        const foldedBrand = foldAccentsPreservingCase(brand);
        if (foldedBrand && foldedBrand !== brand) brandAliases.push(foldedBrand);
        if (brand.includes('-')) brandAliases.push(brand.replace(/-/g, ' '));
        if (brand === "L'Oréal") brandAliases.push('Loreal');
        if (brand === 'Nestlé NAN') brandAliases.push('NAN');
        if (brand === 'Philips Avent') brandAliases.push('Avent');
        if (brand === 'Rascal + Friends') brandAliases.push('Rascal and Friends');
        if (brand === 'Romand') brandAliases.push('Rom&nd', 'Romnd');
        if (brand === "Dr. Brown's") {
          brandAliases.push('Dr. Browns', "Dr Brown's", 'Dr Browns', "Dr.Brown's", 'Dr.Browns');
        }
      }
      const packSizeRe =
        /\d+(?:[.,]\d+)?\s*(?:ml|l|g|kg|mg|mcg|iu|viên|gói|miếng|chai|tuýp|hộp|lon|túi|ống|lốc|thùng|vỉ)(?![\p{L}\d])|\bcombo\s*\d+\b/giu;
      const cleanedE3 = (
        brandAliases.length > 0 ? stripWordBoundedAliases(baseE3Title, brandAliases) : baseE3Title
      )
        .replace(/\[[^[\]]*\]/g, ' ')
        .replace(/\(\s*(?:tặng|kèm|quà|km|khuyến\s*mãi|free)[^()]*\)/giu, ' ')
        // "Hàng chính hãng" is the seller's claim, not the product (DOS/Rate#3527).
        .replace(SELLER_CLAIM_RE, ' ')
        .replace(/\(([^()]*)\)/g, (_, inner: string) =>
          /\d+(?:[.,]\d+)?\s*(?:ml|l|g|kg|mg|mcg|iu|viên|gói|miếng|chai|tuýp|hộp|lon|túi|ống|lốc|thùng|vỉ)(?![\p{L}\d])|\bcombo\s*\d+\b/iu.test(
            inner
          )
            ? ` ${inner} `
            : ' '
        )
        .replace(/^[-:|/,\s]+/, '')
        .replace(/ {2,}/g, ' ')
        .trim();
      const bodyTokens: string[] = [];
      for (const tok of cleanedE3.split(/\s+/).filter(Boolean)) {
        const normTok = tok.normalize('NFC');
        if (normTok.startsWith('(') || normTok.startsWith('[')) break;
        if (/^(?:-|tặng|kèm)$/iu.test(normTok)) break;
        const cleanTok = trimTrailingCharSet(tok, ',;)');
        if (cleanTok) bodyTokens.push(cleanTok);
      }
      const headTokens = bodyTokens.slice(0, 10);
      if (bodyTokens.length > 10) {
        const tailText = bodyTokens.slice(10).join(' ');
        const tailPacks = tailText.match(packSizeRe) ?? [];
        const headJoined = headTokens.join(' ').toLowerCase();
        for (const pack of tailPacks) {
          const normalizedPack = pack.replace(/\s+/g, ' ').trim();
          if (normalizedPack && !headJoined.includes(normalizedPack.toLowerCase())) {
            headTokens.push(normalizedPack);
          }
        }
      }
      model = supplementLineModel(categorySlug, brand, title) ?? headTokens.join(' ');
      if (!slugify(model)) {
        model = baseE3Title || title;
      }
    } else if (
      PLACE_CATEGORY_SLUGS.has(categorySlug) ||
      ORGANIZATION_CATEGORY_SLUGS.has(categorySlug)
    ) {
      const basePlaceTitle = modelTitle.replace(LEADING_PROMO_GROUPS, '').trim();
      const brandAliases: string[] = [brand];
      if (brand === 'Phúc Long') brandAliases.push('Phuc Long');
      if (brand === 'Trung Nguyên') brandAliases.push('Trung Nguyen', 'Trung Nguyên Legend');
      if (brand === 'Phê La') brandAliases.push('Phe La');
      if (brand === 'Cộng Cà Phê') brandAliases.push('Cong Ca Phe');
      if (brand === 'Mường Thanh') brandAliases.push('Muong Thanh');
      if (brand === 'Meliá') brandAliases.push('Melia');
      if (brand === 'CitiGym') brandAliases.push('Citi Gym');
      if (brand === 'California Fitness & Yoga') brandAliases.push('California Fitness');
      if (brand === 'Getfit Gym') brandAliases.push('Get Fit Gym', 'GetFit Gym');
      if (brand === 'Thu Cúc') brandAliases.push('Thu Cuc');
      if (brand === 'Ngọc Dung') brandAliases.push('Ngoc Dung');
      if (brand === 'Gà Spa') brandAliases.push('Ga Spa');
      if (brand === 'Hasaki Clinic & Spa')
        brandAliases.push(
          'Hasaki Clinic and Spa',
          'Hasaki Clinic và Spa',
          'Hasaki Clinic',
          'Hasaki Spa'
        );
      if (brand === 'Ms Hoa') brandAliases.push('Ms. Hoa');
      const brandRe =
        brand !== 'Khác'
          ? new RegExp(
              `(?<![\\p{L}\\d])(?:${brandAliases.map(escapeRegExp).join('|')})(?![\\p{L}\\d])`,
              'giu'
            )
          : null;
      const cleanedPlace = (brandRe ? basePlaceTitle.replace(brandRe, ' ') : basePlaceTitle)
        .replace(/\[[^[\]]*\]/g, ' ')
        .replace(/\(\s*(?:tặng|kèm|ưu\s*đãi|free)[^()]*\)/giu, ' ')
        .replace(/[()]/g, ' ')
        .replace(/^[-:|/,\s]+/, '')
        .replace(/ {2,}/g, ' ')
        .trim();
      const tokens: string[] = [];
      for (const tok of cleanedPlace.split(/\s+/).filter(Boolean)) {
        if (tokens.length >= 12) break;
        const cleanedTok = trimTrailingCharSet(tok, ',;');
        if (cleanedTok === '-' && tokens.length === 0) continue;
        tokens.push(cleanedTok);
      }
      model = tokens.join(' ');
      if (!slugify(model)) {
        model = basePlaceTitle || title;
      }
    } else {
      const withoutLeadingPromo = withoutLeadingPromoWords(
        modelTitle.replace(LEADING_PROMO_GROUPS, '').trim(),
        brand
      );
      const withoutLeadingEarbud = stripLeadingEarbudPrefixes(
        withoutLeadingPromo,
        categorySlug === 'earbuds'
      );
      const escapedBrand = escapeRegExp(brand);
      const brandStrip = brandStripPattern(brand);
      const rawCleaned = withoutLeadingEarbud
        .replace(
          new RegExp(
            `^(?:(?:Hàng\\s+)?Chính\\s+hãng\\s+)?(?:(?:Điện\\s+thoại(?:\\s+thông\\s+minh|\\s+di\\s+động)?|Smartphone|Máy\\s+tính\\s+bảng|Tablet|Laptop(?:\\s+(?:Gaming|AI))?|Máy\\s+tính\\s+xách\\s+tay(?:\\s+(?:Gaming|AI))?|Đồng\\s+hồ(?:\\s+đeo\\s+tay)?(?:\\s+thông\\s+minh)?|Vòng\\s+đeo\\s+tay(?:\\s+thông\\s+minh)?|Vòng\\s+tay\\s+thông\\s+minh|Smartwatch|Tai\\s+nghe(?:\\s+Bluetooth|\\s+chống\\s+ồn|\\s+không\\s+dây)?|Earbuds|(?:Máy|Thiết\\s+bị)\\s+định\\s+vị(?:\\s+GPS(?=\\s+(?:cầm\\s+tay\\s+)?(?:(?:Hàng\\s+)?Chính\\s+hãng\\s+)?${escapedBrand}\\b))?(?:\\s+cầm\\s+tay)?(?:\\s+GPS(?=\\s+(?:(?:Hàng\\s+)?Chính\\s+hãng\\s+)?${escapedBrand}\\b))?)\\s+(?:(?:Hàng\\s+)?Chính\\s+hãng\\s+)?)?(?:${brandStrip}\\b\\s*)?`,
            'iu'
          ),
          ''
        )
        .replace(LEADING_PROMO_GROUPS, '')
        // "Vivo Book 15" is the Asus Vivobook line: key it like "Vivobook 15" (DOS/Rate#774).
        .replace(/\bvivo\s+book\b/gi, 'Vivobook')
        // "17 ProMax" keys like "17 Pro Max" (DOS/Rate#815).
        .replace(/\b(pro)(max)\b/gi, '$1 $2')
        // "Z Fold 8 Ultra" and "Z Flip 8" key like "Z Fold8 Ultra" and "Z Flip8", the way
        // Samsung and most chains write them (DOS/Rate#1491). Only after "Z": the older
        // "Galaxy Fold 2" and "Galaxy Flip 3" keep their keys, and "Fold 5G" is a network.
        .replace(
          /\b(Z\s+(?:Fold|Flip))\s+(\d{1,2})(?![\d./\p{L}]|,\d|\s*(?:\/|GB|TB|inch|in\b|"))/giu,
          '$1$2'
        )
        // So does a current Fold or Flip written glued but without its "Z" ("Galaxy
        // Fold8 Ultra").
        .replace(/\bGalaxy\s+(?=(?:Fold|Flip)(?:[5-9]|1\d)(?!\d))/gi, 'Galaxy Z ')
        .trim();
      const hasDellTrailingSku =
        categorySlug === 'laptops' &&
        brand === 'Dell' &&
        extractTrailingWindowsLaptopSku(
          ownProductPart(
            withoutLeadingEarbud.replace(
              /(\d{1,3}\s?gb)\s?\+\s?(\d{1,4}\s?(?:gb|tb))\b/giu,
              '$1/$2'
            )
          ),
          'Dell'
        ) !== null;
      const cleaned =
        categorySlug === 'laptops'
          ? normalizeWindowsLaptopCleanedTitle(rawCleaned, brand, hasDellTrailingSku)
          : rawCleaned;
      const trailingFactorySku =
        categorySlug === 'laptops'
          ? extractTrailingWindowsLaptopSku(ownProductPart(cleaned), brand)
          : null;
      const rawTokens = cleaned.split(/\s+/).filter(Boolean);
      // Only the lines Titan or Titanium names: Lenovo's ThinkPad X1 Titanium and MSI's
      // GT and Titan laptops. Elsewhere ("Dell Latitude 7440 Titan Xám/") it is a colour.
      const titanIsModelWord =
        (brand === 'Lenovo' && /\bX1\b/i.test(modelTitle)) ||
        (brand === 'MSI' && /\b(?:GT\d{2,3}|Titan\s+\d{2})\b/i.test(modelTitle));
      // A title that opens with a generic product noun and names no model in its first four
      // words ("Máy Tăm Nước Không Dây Philips HX3806") keeps its words up to the model
      // code, not four: the four-word cut made every such title the same "may-tam-nuoc-khong"
      // key (DOS/Rate#3656). A title with a digit in its first four words, or with the brand
      // right after the noun ("Máy Samsung Galaxy S24", "Bộ Samsung Galaxy Buds2 Pro"), keys
      // as before.
      const genericShape =
        categorySlug !== 'earbuds' &&
        GENERIC_PRODUCT_NOUN_RE.test((rawTokens[0] ?? '').normalize('NFC')) &&
        !rawTokens.slice(0, 4).some(t => /\d/.test(t)) &&
        (brand === 'Khác' ||
          (rawTokens[1] ?? '').normalize('NFC').toLowerCase() !==
            brand.normalize('NFC').toLowerCase());
      // The tokens from `from` that spell the brand (as the brand detection reads it: its
      // aliases, also across spaces), or 0.
      const brandAliases =
        brand === 'Khác'
          ? []
          : [...AUDIO_BRAND_PATTERNS, ...ALL_APPLIANCE_BRAND_PATTERNS, ...WAVE_E3_BRAND_PATTERNS]
              .filter(([, name]) => name === brand)
              .map(([pattern]) => pattern);
      const brandSpanAt = (from: number): number => {
        if (brand === 'Khác') return 0;
        for (let words = 3; words >= 1; words--) {
          const text = rawTokens
            .slice(from, from + words)
            .join(' ')
            .replace(/[,;]+$/, '');
          if (!text) continue;
          if (text.normalize('NFC').toLowerCase() === brand.normalize('NFC').toLowerCase()) {
            return words;
          }
          if (
            brandAliases.some(pattern => {
              const m = pattern.exec(text);
              return m !== null && m[0].length === text.length;
            })
          ) {
            return words;
          }
        }
        return 0;
      };
      const collectModelTokens = (genericNounTitle: boolean): string[] => {
        const modelTokens: string[] = [];
        let hasProductCode = false;
        // A model whose first word only starts with a stop word ("GPSMAP") keeps two
        // words, as it keyed before (DOS/Rate#1429): "GPSMAP 67", not its description.
        let maxModelTokens = Infinity;
        for (let i = 0; i < rawTokens.length; i++) {
          if (modelTokens.length >= maxModelTokens) break;
          let tok = rawTokens[i];
          // "Samsung, Galaxy S25 Ultra": the brand's comma is not the end of the model.
          if (modelTokens.length === 0 && /^[,;]+$/.test(tok)) continue;
          // "Samsung -Galaxy S24": a dash glued to the model's first word is no separator.
          if (modelTokens.length === 0) tok = tok.replace(/^[-–|/]+(?=[\p{L}\d])/u, '');
          // Nor does a size, RAM, a case size, a network, GPS, a dash or the shop's own
          // "Chính hãng" / "Mới 100%" before the model has begun: "Samsung 256GB Galaxy
          // S24 Ultra", "Samsung - Galaxy A55", "Xiaomi 16GB/512GB 15 Ultra" (DOS/Rate#1429).
          if (modelTokens.length === 0) {
            // A Garmin "GPS" before a model number is the model's own word: "Garmin GPS 73",
            // "Garmin GPS 64s" key as "gps-73" and "gps-64s", as before DOS/Rate#1429. Other
            // brands' "GPS 5G" or "GPS 44 mm" stay options (DOS/Rate#1457). A storage ("GPS
            // 32 GB", "GPS 64 GB Edge") is no model number, and a number before another
            // Garmin line is that watch's case size: "GPS 42 Venu 3S" is the Venu 3S
            // (DOS/Rate#1467).
            const gpsNumber =
              brand === 'Garmin' &&
              /^GPS$/i.test(tok) &&
              /^\d{2,3}[a-z]{0,3}[,;]?$/i.test(rawTokens[i + 1] ?? '') &&
              !/\d(?:mm|gb|tb|g)[,;]?$/i.test(rawTokens[i + 1] ?? '') &&
              !/^(?:mm|GB|TB)\b/i.test(rawTokens[i + 2] ?? '');
            if (
              gpsNumber &&
              /^\d{2}$/.test(rawTokens[i + 1] ?? '') &&
              GARMIN_LINES.test(rawTokens[i + 2] ?? '')
            ) {
              i++;
              continue;
            }
            if (gpsNumber) {
              modelTokens.push(tok);
              maxModelTokens = 2;
              continue;
            }
            if (
              /^(?:\d+(?:[.,]\d+)?(?:GB|TB)|\d+(?:GB)?[-/]\d+(?:GB|TB)?|\d{2}(?:[.,]\d{1,2})?mm|[45]G|LTE|GPS|RAM|ROM|Chính|Hãng|Hàng|Mới|New|Fullbox|\d{1,3}%)?[-\u2013|/]*$/iu.test(
                tok
              )
            ) {
              continue;
            }
            if (
              isSpacedStoragePair(tok, rawTokens[i + 1]) ||
              isSpacedCaseMmPair(tok, rawTokens[i + 1])
            ) {
              i++;
              continue;
            }
          }
          // A standalone "|" or "/" separator (or leading "|..." / "/...") ends the model once
          // at least one model token has been collected. Trailing "|" or "/" boundaries are
          // stripped before token-cap and stop checks while recording termination, so tokens
          // such as "Max/" or "Bluetooth/" evaluate cleanly and intra-token slashes such as
          // "8GB/256GB", "5G/Wi-Fi", or "ATH-M50x/BT" stay intact (DOS/Rate#2054).
          let endsAfterBoundary = false;
          const pipeIndex = tok.indexOf('|');
          if (pipeIndex !== -1) {
            if (pipeIndex === 0) {
              if (modelTokens.length > 0) break;
              continue;
            }
            tok = tok.slice(0, pipeIndex);
            endsAfterBoundary = true;
          }
          if (modelTokens.length > 0 && /^\//u.test(tok)) {
            break;
          }
          if (tok.endsWith('/')) {
            const withoutTrailingSlash = tok.replace(/\/+$/u, '');
            if (!withoutTrailingSlash) {
              if (modelTokens.length > 0) break;
              continue;
            }
            tok = withoutTrailingSlash;
            endsAfterBoundary = true;
          }
          const startsGeneration =
            /^gen$/i.test(tok) && /^\d{1,2}[,;]?$/.test(rawTokens[i + 1] ?? '');
          // A product code already names the generation: "IdeaPad Slim 3 15IAH8 Gen 8" and
          // "Legion 5 15IRX9 Gen 9" key as their code, like the titles without "Gen".
          if (hasProductCode && startsGeneration) break;
          // Otherwise a generation ("Gen 13") is part of the model even past the 4-token
          // cap, so "ThinkPad X1 Carbon Gen 13" and "Gen 11" key apart (DOS/Rate#762).
          const generation =
            startsGeneration ||
            (/^gen$/i.test(modelTokens[modelTokens.length - 1] ?? '') &&
              /^\d{1,2}[,;]?$/.test(tok));
          // A trailing "Plus" word is part of the model even past the 4-token cap,
          // so "Redmi Note 13 Pro Plus" keys like "Redmi Note 13 Pro+" (#597); so is
          // "Max" after "Pro": "Redmi Note 17 Pro Max" is not the Pro (DOS/Rate#815).
          // A generic noun title keeps eight words (see genericNounTitle), and a "không" is
          // never cut from the word that completes it ("không dây", "không chổi than").
          const tokenCap = genericNounTitle
            ? GENERIC_PRODUCT_MODEL_CAP
            : categorySlug === 'earbuds'
              ? 6
              : 4;
          const lastModelToken = (modelTokens[modelTokens.length - 1] ?? '').normalize('NFC');
          const completesNegation =
            genericNounTitle &&
            ((/^kh[oô]ng$/iu.test(lastModelToken) && /^(?:d[aâ]y|ch[oổ]i)[,;]?$/iu.test(tok)) ||
              (/^ch[oổ]i$/iu.test(lastModelToken) && /^than[,;]?$/iu.test(tok)));
          if (
            modelTokens.length >= tokenCap &&
            !completesNegation &&
            !(modelTokens.length === tokenCap && /^plus(?:[,;]?$|\/)/i.test(tok)) &&
            // A glued colour past the cap still takes its first word back out
            // ("S24 Ultra Titan Gray/256GB", DOS/Rate#1481).
            !isGluedColour(GLUED_HEAD.exec(tok.normalize('NFC'))?.[1]) &&
            !(
              /^pro$/i.test(modelTokens[modelTokens.length - 1] ?? '') && /^max[,;]?$/i.test(tok)
            ) &&
            !generation &&
            !(
              categorySlug === 'laptops' &&
              modelTokens.length === tokenCap &&
              namesLaptopSkuCode(trimTrailingCharSet(tok.split('/', 1)[0] ?? tok, ',;'))
            )
          ) {
            break;
          }
          if (
            trailingFactorySku !== null &&
            (hasProductCode ||
              (modelTokens.length >= 2 &&
                (/^\d{1,4}$/.test(lastModelToken) || /^[a-z]\d{2}$/i.test(lastModelToken)))) &&
            /^(?:intel|amd|pentium|celeron|athlon|snapdragon|i[3579]|core(?:i[3579]|[3579])?|ultra[579]?|ryzen[3579]?|r[3579])(?:[-/]|[,;]?$)/i.test(
              tok
            )
          ) {
            break;
          }
          // A gift or bundle ends the model: "Xiaomi - 15T tặng ốp lưng" (DOS/Rate#1429).
          // A "+" before "Plus" is the Plus written twice ("Galaxy S24 + Plus"), no bundle.
          if (tok === '+' && /^plus[,;]?$/i.test(rawTokens[i + 1] ?? '')) continue;
          if (/^(?:tặng|kèm|quà|\+)$/iu.test(tok.normalize('NFC'))) break;
          // A numbered Galaxy Fold or Flip ends after its number and an "Ultra" or "FE": a
          // colour, RAM, year, size or shop word after it ("Z Fold8 Xanh", "Z Flip8 8 256GB")
          // is none of the model (DOS/Rate#1491).
          if (
            /^(?:fold|flip)\d{1,2}$/i.test(modelTokens[modelTokens.length - 1] ?? '') &&
            /^z$/i.test(modelTokens[modelTokens.length - 2] ?? '') &&
            // "Ultra/12GB/256GB" glued to its run goes on to the glued-word rule below.
            !/^(?:ultra|fe)(?:[,;]?$|\/)/i.test(tok)
          ) {
            break;
          }
          if (
            /^(?:ultra|fe)$/i.test(modelTokens[modelTokens.length - 1] ?? '') &&
            /^(?:fold|flip)\d{1,2}$/i.test(modelTokens[modelTokens.length - 2] ?? '')
          ) {
            break;
          }
          // A model number glued to a RAM/ROM pair ("Redmi 13/8GB/256GB", "Redmi 13C/…",
          // "Honor X9/…") is the model's when the model has none yet; after a numbered model
          // ("Galaxy Tab S9 11/8GB/128GB") or as a decimal ("15.6/8GB/512GB") it is a screen
          // size. Either way the chain ends the model. Only a RAM (one or two digits) then a
          // storage with GB or TB count, so "Redmi 8/256GB/5G" is no "Redmi 8" (DOS/Rate#1448).
          const chainHead =
            /^([a-z]?\d{1,2}[a-z]?|\d{1,2}[.,]\d)\/\d{1,2}(?:GB)?\/\d+(?:[.,]\d+)?(?:GB|TB)(?![a-z\d])/i.exec(
              tok
            );
          if (chainHead) {
            // Right after the brand a lettered head is the model itself ("Honor X9/8GB/256GB");
            // a bare number there names no model ("Samsung 13/…" stays unkeyable).
            const head = chainHead[1]!;
            // A network ("5G/8GB/256GB") is no model number either.
            if (
              !/[.,]/.test(head) &&
              !/^[2-5]G$/i.test(head) &&
              (modelTokens.length > 0 ? !modelTokens.some(t => /\d/.test(t)) : /[a-z]/i.test(head))
            ) {
              modelTokens.push(head);
            }
            break;
          }
          // A word glued to the chain ("Redmi Note 13 Pro/12GB/512GB") is the model's last
          // word, and the chain ends the model; a stop word there ("RAM/8GB/256GB",
          // "Mới/…") is not (DOS/Rate#1457).
          // So is one glued to a storage alone ("Pro Plus/256GB") or to a shop word
          // ("Plus/Mới 100%"), and "S24+" keeps its plus; a shop word itself
          // ("ChínhHãng/8GB/256GB") is no model word (DOS/Rate#1467).
          const wordHead = GLUED_HEAD.exec(tok.normalize('NFC'));
          if (wordHead && modelTokens.length > 0) {
            if (
              !/^(?:(?:LTE|GPS|RAM|ROM|OLED|WiFi)(?:\d\w*|DDR\w*)?|Chính\p{L}*|Hàng\p{L}*|Quốc\p{L}*|Bản|Mới|Fullbox|Likenew|Like|Cũ|VNA)$/iu.test(
                wordHead[1]!
              ) &&
              !isSamsungEarbudSkuToken(wordHead[1]!, categorySlug, brand) &&
              // Nor is a colour: "Galaxy A55 Đen/256GB" is the A55 (DOS/Rate#1481).
              // Nor is "Titanium" after a colour word ("Black Titanium/", "Natural Titanium/").
              (!GLUED_COLOURS.test(wordHead[1]!) ||
                (titanIsModelWord &&
                  LAPTOP_TITAN_WORD.test(wordHead[1]!) &&
                  !/^(?:natural|desert)$/i.test(modelTokens[modelTokens.length - 1] ?? '') &&
                  !GLUED_COLOURS.test(
                    (modelTokens[modelTokens.length - 1] ?? '').normalize('NFC')
                  ))) &&
              !(
                GLUED_COLOUR_SECOND_WORDS.test(wordHead[1]!) &&
                GLUED_COLOUR_FIRST_WORDS.test(
                  (modelTokens[modelTokens.length - 1] ?? '').normalize('NFC')
                )
              )
            ) {
              modelTokens.push(wordHead[1]!);
            } else if (
              isGluedColour(wordHead[1]) &&
              modelTokens.length > 1 &&
              (GLUED_COLOUR_FIRST_WORDS.test(
                modelTokens[modelTokens.length - 1]!.normalize('NFC')
              ) ||
                GLUED_COLOUR_PAIRS.test(`${modelTokens[modelTokens.length - 1]} ${wordHead[1]}`) ||
                isPhantomColour(modelTokens[modelTokens.length - 1]!, wordHead[1]!, brand)) &&
              // A laptop's "Titanium Bạc/" or "Titan Đen/" keeps its model word, but "Titan
              // Gray/" is Dell's and Lenovo's colour name: Titan leaves with it.
              !(
                titanIsModelWord &&
                LAPTOP_TITAN_WORD.test(modelTokens[modelTokens.length - 1]!) &&
                !ENGLISH_GLUED_COLOURS.test(wordHead[1]!)
              )
            ) {
              // "Titan Gray/256GB": the colour's first word leaves the model too.
              modelTokens.pop();
            }
            break;
          }
          const stop =
            /^(?:\d+(?:[.,]\d+)?(?:GB|TB)|\d+\/\d+(?:GB|TB)?|\d{2}(?:[.,]\d{1,2})?mm(?![\p{L}\d])|5G|4G|LTE|GPS|RAM|ROM|OLED|WiFi|Chính|Quốc|Bản|Mới|Fullbox|Likenew|Like|Cũ|99%|98%|VN\/A|VNA|LL\/A|\(|\[|-)/iu.exec(
              tok
            ) ??
            // A bare `512G` or `1T` right after the model name is the storage, not part of the
            // slug ("Xiaomi 15 512G"); only on a storage axis: "12T" in a savings term and "24g" of
            // a lipstick are not sizes (DOS/Rate#3574).
            (BARE_SIZE_MODEL_CATEGORIES.has(categorySlug)
              ? BARE_SIZE_MODEL_STOP_RE.exec(tok)
              : null);
          // As the model's first word, a stop word only counts whole: "Garmin GPSMAP 67"
          // is the GPSMAP, not a "GPS" option (DOS/Rate#1429).
          const startsWithStopWord =
            modelTokens.length === 0 &&
            stop !== null &&
            /^[a-z]/i.test(stop[0]) &&
            /^[\p{L}\d]/u.test(tok.slice(stop[0].length));
          if (startsWithStopWord) maxModelTokens = 2;
          const normTok = tok.normalize('NFC');
          const bareNormTok = normTok.replace(/[,;/]+$/g, '');
          const nextNormTok = (rawTokens[i + 1] ?? '').normalize('NFC');
          const bareNextNormTok = nextNormTok.replace(/[,;/]+$/g, '');
          const hasNumberToken = modelTokens.some(t => /\d/.test(t));
          const sharedSpecStop =
            modelTokens.length > 0 &&
            (categorySlug === 'earbuds' || (categorySlug === 'smartwatches' && hasNumberToken)) &&
            isSharedAccessoryOrRetailStop(
              bareNormTok,
              bareNextNormTok,
              normTok,
              nextNormTok,
              brand
            );
          const earbudSpecStop =
            categorySlug === 'earbuds' &&
            modelTokens.length > 0 &&
            (/^(?:bluetooth|tws|\d+(?:h|hrs|giờ|db))$/iu.test(bareNormTok) ||
              isSamsungEarbudSkuToken(
                bareNormTok.split('/', 1)[0] ?? bareNormTok,
                categorySlug,
                brand
              ) ||
              (brand !== 'Sennheiser' &&
                hasNumberToken &&
                /^true$/i.test(bareNormTok) &&
                /^wireless$/i.test(bareNextNormTok)));
          const smartwatchSpecStop =
            categorySlug === 'smartwatches' &&
            modelTokens.length > 0 &&
            (WATCH_CONNECTIVITY_STOP_RE.test(normTok) ||
              WATCH_STRAP_STOP_RE.test(bareNormTok) ||
              (/^day$/iu.test(bareNormTok) &&
                WATCH_UNACCENTED_STRAP_NEXT_RE.test(bareNextNormTok)) ||
              (/^kh[oô]ng$/iu.test(bareNormTok) && /^d[aâ]y$/iu.test(bareNextNormTok)) ||
              (hasNumberToken &&
                (/^(?:band|viền|vỏ|mặt|khung|nhôm|nhom)[,;]?$/iu.test(bareNormTok) ||
                  (/^sport$/iu.test(bareNormTok) && /^(?:band|loop)$/iu.test(bareNextNormTok)))));
          const spacedMobileGenStop =
            (categorySlug === 'smartphones' || categorySlug === 'tablets') &&
            hasNumberToken &&
            /^[45]$/u.test(bareNormTok) &&
            /^g$/iu.test(bareNextNormTok);
          if (
            sharedSpecStop ||
            earbudSpecStop ||
            smartwatchSpecStop ||
            spacedMobileGenStop ||
            (stop && !startsWithStopWord) ||
            // A size written apart, "256 GB" or "42.9 mm", ends the model (DOS/Rate#815, #2048).
            isSpacedStoragePair(tok, rawTokens[i + 1]) ||
            isSpacedCaseMmPair(tok, rawTokens[i + 1])
          ) {
            break;
          }
          // A comma or semicolon ends the model: "Garmin Epix Gen 2, Black, Gray Carbon" is
          // "Epix Gen 2" (DOS/Rate#774: "Redmi Note 13 Pro Plus; 8GB" too).
          if (/[,;]$/.test(tok)) {
            if (tok.length > 1) modelTokens.push(tok.slice(0, -1));
            break;
          }
          // The brand is the key's own first part: a generic noun title that names it again
          // ("... Không Dây Philips HX3806") does not repeat it in the model (DOS/Rate#3656).
          const brandWords = genericNounTitle && modelTokens.length > 0 ? brandSpanAt(i) : 0;
          if (brandWords > 0) {
            // Every spelling of the brand goes, also the spaced "Lock & Lock" (three tokens).
            i += brandWords - 1;
            if (endsAfterBoundary) break;
            continue;
          }
          modelTokens.push(tok);
          hasProductCode ||= isProductCodeToken(tok);
          if (endsAfterBoundary) break;
          if (categorySlug === 'laptops' && modelTokens.length >= 2 && namesLaptopSkuCode(tok)) {
            break;
          }
          // The model code ends a generic noun title ("... Philips HX3806"): what follows it
          // (colour, packaging, shop words) names no other model (DOS/Rate#3656).
          if (genericNounTitle && modelTokens.length > 1 && /\d/.test(tok) && /\p{L}/u.test(tok)) {
            break;
          }
        }
        return modelTokens;
      };
      const oldTokens = collectModelTokens(false);
      let modelTokens = oldTokens;
      if (genericShape && oldTokens.length > 0) {
        // The wider key replaces the old one only where the old key was cut before the model:
        // it holds no digit, and what follows holds one or the cut falls inside a
        // "không dây" / "không chổi than". A key that already reached its code, or ended
        // with its title, stays as it was keyed (DOS/Rate#3656).
        const wider = collectModelTokens(true);
        const hasDigit = (t: string) => /\d/.test(t);
        const cutInNegation = /^(?:kh[oô]ng|ch[oổ]i)$/iu.test(
          (oldTokens[oldTokens.length - 1] ?? '').normalize('NFC')
        );
        if (!oldTokens.some(hasDigit) && (wider.some(hasDigit) || cutInNegation)) {
          modelTokens = wider;
        }
      }
      // No model token is no model: the title is unkeyable (DOS/Rate#1151) rather than
      // keyed on whatever came first, which linked different phones to one master
      // (DOS/Rate#1429).
      model = modelTokens.join(' ');
      if (
        trailingFactorySku !== null &&
        model.length > 0 &&
        modelTokens.length <= 4 &&
        !namesLaptopSkuCode(model)
      ) {
        model = `${model} ${trailingFactorySku}`;
      }
    }
    model = model.replace(/\s+/g, ' ').trim().slice(0, 120).trim();
    // A cellular or titanium watch keys apart from the GPS aluminium one; the registry below
    // still finds the line by the model without the qualifier (DOS/Rate#2535).
    const watchQualifier =
      categorySlug === 'smartwatches'
        ? watchVariantQualifier(brand, model, ownProductPart(title))
        : '';
    if (watchQualifier) model = `${model} ${watchQualifier}`.slice(0, 120).trim();
    // A MacBook Pro with a Pro or Max chip keys apart a non-base configuration (DOS/Rate#3498).
    const macQualifier =
      categorySlug === 'laptops'
        ? macbookVariantQualifier(brand, model, ownProductPart(title))
        : '';
    if (macQualifier) model = `${model} ${macQualifier}`.slice(0, 120).trim();
    // A formula tin takes its pack from the listing data when the title names none (DOS/Rate#2543).
    const formulaPack = formulaPackQualifier(categorySlug, title, safeRawRecord.metadata);
    if (formulaPack) model = `${model} ${formulaPack}`.slice(0, 120).trim();
    const candidateItemKey = `${slugify(brand)}:${slugify(model)}`;
    if (
      categorySlug === 'smartphones' &&
      DUAL_4G_5G_PHONE_ITEM_KEYS.has(candidateItemKey) &&
      !/\b5g$/i.test(model) &&
      hasOwnProduct5gToken(modelTitle)
    ) {
      model = `${model} 5G`.slice(0, 120).trim();
    }

    // 3. Extract Storage - RAM-aware (plan v7 §5.2, Codex-reproduced bug:
    // "Samsung Galaxy A55 8GB RAM 256GB" must be 256GB, not the first GB token).
    // Decimal separator: dot or comma (Vietnamese titles use "1,5TB").
    // (?<!\d): a match never starts inside a digit run, so a long run with no
    // unit costs one pass instead of one per digit (CodeQL polynomial regex).
    // The matches are unchanged: the leftmost one always starts at the run's
    // first digit.
    // A bare `G` or `T` (`128G`, `16G/1T`) also names a size when it is glued to a whole number,
    // no letter follows, and the number is one a memory comes in (G: 8 to 512, T: 1 and 2). It
    // counts only when the title has no `GB`/`TB` size at all, or when it sits next to one of the
    // title's sizes (`4GB+64G`, `16G/1T`): a lone `8G` after a graphics card ("RTX 4060 8G") is
    // VRAM, and `10GPU`, `5G`, `10G`, `15T` and `8T` (a model name) are no storage (DOS/Rate#3495).
    const BARE_G_SIZES = new Set([8, 12, 16, 24, 32, 48, 64, 128, 256, 512]);
    const BARE_T_SIZES = new Set([1, 2]);
    // The storage and RAM scan reads the product's own part: a gifted or bundled item's size
    // ("Tặng thẻ nhớ 64G", "kèm USB 32G") is not the product's (DOS/Rate#3574).
    const sizeTitle = BARE_SIZE_MODEL_CATEGORIES.has(categorySlug)
      ? withoutGiftSizes(title)
      : title;
    const explicitSizeTokens = [...sizeTitle.matchAll(/(?<!\d)(\d+(?:[.,]\d+)?)\s*(TB|GB)/gi)].map(
      m => ({
        value: parseFloat(m[1].replace(',', '.')) * (m[2].toUpperCase() === 'TB' ? 1024 : 1),
        index: m.index ?? 0,
        raw: m[0],
      })
    );
    const bareCandidates = [
      ...sizeTitle.matchAll(/(?<![\p{L}\d.,])(\d{1,4})([GT])(?![\p{L}\d])/giu),
    ]
      .filter(m =>
        (m[2]!.toUpperCase() === 'T' ? BARE_T_SIZES : BARE_G_SIZES).has(parseInt(m[1]!, 10))
      )
      .map(m => ({
        value: parseInt(m[1]!, 10) * (m[2]!.toUpperCase() === 'T' ? 1024 : 1),
        index: m.index ?? 0,
        raw: m[0],
      }));
    const BARE_SIZE_JOIN = /^[\s/,+|-]{0,4}$/;
    const bareSizeTokens: typeof bareCandidates = [];
    if (explicitSizeTokens.length === 0) {
      bareSizeTokens.push(...bareCandidates);
    } else {
      // Grow the set from the explicit sizes: a bare size joins when a separator alone links it
      // to a size already in (a chain such as `4GB+64G`, `12GB/256G/1T`).
      const placed = [...explicitSizeTokens];
      for (let grew = true; grew;) {
        grew = false;
        for (const c of bareCandidates) {
          if (bareSizeTokens.includes(c)) continue;
          const linked = placed.some(p =>
            c.index >= p.index + p.raw.length
              ? BARE_SIZE_JOIN.test(sizeTitle.slice(p.index + p.raw.length, c.index))
              : p.index >= c.index + c.raw.length &&
                BARE_SIZE_JOIN.test(sizeTitle.slice(c.index + c.raw.length, p.index))
          );
          if (linked) {
            bareSizeTokens.push(c);
            placed.push(c);
            grew = true;
          }
        }
      }
    }
    const sizeTokens = [...explicitSizeTokens, ...bareSizeTokens]
      .filter(t => Number.isFinite(t.value) && t.value > 0)
      .sort((a, b) => a.index - b.index);

    const ramPhrases = [...sizeTitle.matchAll(/bộ\s*nhớ\s*RAM|dung\s*lượng\s*RAM|RAM\b/gi)].map(
      m => m.index ?? 0
    );
    const claimable = sizeTokens.map(t => ({ ...t, claimed: false }));
    for (const p of ramPhrases) {
      const before = [...claimable]
        .filter(
          t =>
            !t.claimed &&
            t.index + t.raw.length <= p &&
            /^\s*$/.test(sizeTitle.slice(t.index + t.raw.length, p))
        )
        .sort((a, b) => b.index - a.index)[0];
      const after = [...claimable]
        .filter(t => !t.claimed && t.index > p)
        .sort((a, b) => a.index - b.index)[0];
      const pick = before ?? after;
      if (pick) pick.claimed = true;
    }

    // Also support slash shorthand ("12GB/256GB", "8/256GB") and CellphoneS/TGDD
    // adjacent RAM+ROM pairs ("12GB 256GB", laptop spec lists "32GB, 1TB") when no
    // explicit RAM keyword is present.
    // `\s*(?:X\s*)?` rather than `\s*X?\s*` (here and in the ROM patterns
    // below): the same strings, without the two adjacent \s* that made long
    // whitespace runs quadratic (CodeQL polynomial regex, DOS/Rate#537).
    const romExplicit = sizeTitle.match(
      /(?:ROM|bộ nhớ trong)\s*(?:[:-]\s*)?(\d+(?:[.,]\d+)?)\s*(TB|GB)/i
    );
    const romLoose = sizeTitle.match(
      /dung lượng\s*(?:[:-]\s*)?(\d+(?:[.,]\d+)?)\s*(TB|GB)(?!\s*(?:RAM|bộ\s*nhớ\s*RAM|dung\s*lượng\s*RAM))/i
    );

    // The pair is the first one that ends on a storage (32GB or more): "Redmi 13/8GB/256GB"
    // and "Realme GT 6 16/12GB/512GB" are 8GB and 12GB RAM, not a 13 or 16 before them, and
    // a list of variants ("6GB/128GB/8GB/256GB") keys as its first, as before. With no such
    // pair, the chain's last link (DOS/Rate#1438). A pair that starts on a stated storage
    // ("64GB/4GB/128GB/8GB") is that storage first, so the list keys as its first variant,
    // 64GB, not the 128GB of the next pair (DOS/Rate#1457). A three- or four-digit storage
    // only starts a pair before a RAM under 30GB ("128GB/4GB/256GB/8GB" is 128GB), never
    // before another storage ("128GB/256GB" lists two) or a workstation RAM ("RAM
    // 128GB/32GB") (DOS/Rate#1467).
    const slashPairs = [
      ...sizeTitle.matchAll(
        /(?=(\b(\d{1,2}|\d{3,4}(?=\s*GB\s*\/\s*(?:[1-9]|[12]\d)\s*GB\b))\s*(GB\s*)?\/\s*(\d+(?:[.,]\d+)?)\s*(TB|GB)\b))/gi
      ),
    ].filter(
      m =>
        m[2]!.length < 3 ||
        !/\bRAM(?:\s*[:\-–]?\s*(?:LP)?DDR\w*(?:\s+\d+\s*MHz)?)?\s*[:\-–]?\s*$/i.test(
          sizeTitle.slice(0, m.index)
        )
    );
    const lastSlashPair =
      slashPairs.find(
        m =>
          /^TB$/i.test(m[5]!) ||
          parseFloat(m[4]!.replace(',', '.')) >= 32 ||
          // A storage first, unless a RAM word names it ("RAM 32GB/16GB/512GB", "RAM DDR4
          // 32GB/…").
          (Boolean(m[3]) &&
            !/\bRAM(?:\s*[:\-–]?\s*(?:LP)?DDR\w*(?:\s+\d+\s*MHz)?)?\s*[:\-–]?\s*$/i.test(
              sizeTitle.slice(0, m.index)
            ) &&
            parseInt(m[2]!, 10) >= 32 &&
            parseInt(m[2]!, 10) > parseFloat(m[4]!.replace(',', '.')))
      ) ??
      slashPairs.find(m => !/^\s*\/\s*\d/.test(sizeTitle.slice(m.index + m[1]!.length))) ??
      slashPairs[0];
    // "16/2GB RAM": the RAM word names the second number, so the first is the storage.
    const ramAfterSlashPair =
      lastSlashPair !== undefined &&
      /^\s*RAM\b/i.test(sizeTitle.slice(lastSlashPair.index + lastSlashPair[1]!.length));
    const slashRamRom = lastSlashPair
      ? ([lastSlashPair[1]!, lastSlashPair[2]!, lastSlashPair[4]!, lastSlashPair[5]!] as const)
      : null;
    // Storage first ("64GB/4GB") reads the same pair the other way round (DOS/Rate#1421), but
    // only when the first number is a storage: it states GB, or it is 32 or more. A bare
    // screen size or model number before a pair ("Vivobook 14/8GB") is no storage.
    const slashSecondGb = slashRamRom
      ? parseFloat(slashRamRom[2].replace(',', '.')) *
        (slashRamRom[3].toUpperCase() === 'TB' ? 1024 : 1)
      : 0;
    const slashFirst = slashRamRom ? parseInt(slashRamRom[1], 10) : 0;
    const slashReversed =
      slashRamRom !== null &&
      slashFirst > slashSecondGb &&
      (Boolean(lastSlashPair?.[3]) || slashFirst >= 32 || ramAfterSlashPair);
    // A bare number before a smaller RAM ("Vivobook 14/8GB") names no storage at all.
    const slashNoStorage = slashRamRom !== null && slashFirst > slashSecondGb && !slashReversed;
    if (slashRamRom && ramPhrases.length === 0) {
      const slashRam = slashReversed || slashNoStorage ? slashSecondGb : slashFirst;
      for (const c of claimable) {
        if (!c.claimed && c.value === slashRam) {
          c.claimed = true;
          break;
        }
      }
    } else if (ramPhrases.length === 0 && claimable.filter(t => !t.claimed).length === 2) {
      const [first, second] = claimable.filter(t => !t.claimed);
      const between = sizeTitle.slice(first.index + first.raw.length, second.index);
      // The RAM and the storage may join by `+` or `|`, with the disk word before the storage
      // ("24GB | SSD 512GB"). A RAM above 32GB is the first when a TB storage follows it
      // ("36GB 2TB", "128GB 2TB"): a TB is never a RAM (DOS/Rate#3495).
      if (
        /^[\s/,+|-]+(?:(?:4G|5G)\s+)?(?:(?:SSD|ROM|NVMe|eMMC)\s+)?$/i.test(between) &&
        second.value >= 64 &&
        (first.value <= 32 ||
          (categorySlug === 'laptops' &&
            first.value <= 128 &&
            second.value >= 1024 &&
            first.value < second.value) ||
          // A MacBook sells no storage that small below a RAM size: "48GB 512GB" is 48GB RAM
          // and 512GB storage, as "48GB/512GB" is (DOS/Rate#3627).
          (categorySlug === 'laptops' &&
            /macbook/i.test(model) &&
            LAPTOP_RAM_SIZES.includes(first.value) &&
            first.value < second.value &&
            second.value >= 256))
      ) {
        first.claimed = true;
      } else if (first.value >= 64 && second.value <= 32 && /^\s*\/\s*$/.test(between)) {
        // Storage first, RAM second: "256GB/12GB" is 256GB with 12GB RAM (DOS/Rate#1421).
        second.claimed = true;
      }
    } else if (
      ramPhrases.length === 0 &&
      !romExplicit &&
      !romLoose &&
      claimable.filter(t => !t.claimed).length === 1
    ) {
      const [only] = claimable.filter(t => !t.claimed);
      // Retailers such as FPT Shop name iPads/laptops by their RAM ("iPad Pro 11 M5 2025 WiFi 12GB"):
      // tablets start at >=32GB storage and laptops at >=64GB, and non-power-of-two GB values
      // (6/12/18/24/36/48GB) are always RAM rather than storage (DOS/Rate#643).
      const isTabletOrLaptopRamOnly =
        (categorySlug === 'tablets' && only.value <= 24) ||
        (categorySlug === 'laptops' && only.value <= 48);
      const isNonPowerOfTwoRamSize = [3, 6, 12, 18, 24, 36, 48].includes(only.value);
      if (isTabletOrLaptopRamOnly || isNonPowerOfTwoRamSize) {
        only.claimed = true;
      }
    }

    const storageCandidates = claimable.filter(
      t => !t.claimed && Number.isInteger(t.value) && t.value > 0 && t.value <= MAX_VALID_STORAGE_GB
    );

    const baseKey = `${slugify(brand)}:${slugify(model)}`;
    // The registry holds one entry per line, not per size.
    let registryModel = watchQualifier ? model.slice(0, -(watchQualifier.length + 1)) : model;
    if (macQualifier && registryModel.endsWith(` ${macQualifier}`)) {
      registryModel = registryModel.slice(0, -(macQualifier.length + 1));
    }
    if (appleProled && registryModel.endsWith(' PROLED')) {
      registryModel = registryModel.slice(0, -' PROLED'.length);
    }
    const registryKey = appleSize
      ? `${slugify(brand)}:${slugify(registryModel.slice(0, -appleSize.length))}`
      : watchQualifier || macQualifier || appleProled
        ? `${slugify(brand)}:${slugify(registryModel)}`
        : baseKey;
    const benchmark = Object.hasOwn(CANONICAL_PHONE_REGISTRY, registryKey)
      ? CANONICAL_PHONE_REGISTRY[registryKey]
      : undefined;

    const toValidStorageGb = (val: number): number | null =>
      Number.isFinite(val) && Number.isInteger(val) && val > 0 && val <= MAX_VALID_STORAGE_GB
        ? val
        : null;

    const isSizeless = SIZELESS_CATEGORY_SLUGS.has(categorySlug);
    const isWaveE1 = WAVE_E1_CATEGORY_SLUGS.has(categorySlug);
    // Wave E2, Wave E5, and Wave E6 services share the service pipeline (entity_type = 'service').
    const isWaveE2 = SERVICE_CATEGORY_SLUGS.has(categorySlug);
    const isWaveE3 = WAVE_E3_CATEGORY_SLUGS.has(categorySlug);
    // Wave E4, Wave E5, and Real Estate projects share the place pipeline (entity_type = 'place').
    const isWaveE4 = PLACE_CATEGORY_SLUGS.has(categorySlug);
    // Real Estate organizations share the organization pipeline (entity_type = 'organization').
    const isOrganization = ORGANIZATION_CATEGORY_SLUGS.has(categorySlug);
    // Wave E6 hardware products (monitors, cameras) are sizeless products (entity_type = 'product').
    const isWaveE6Product = WAVE_E6_PRODUCT_CATEGORY_SLUGS.has(categorySlug);
    const isWaveE1OrE2 = isWaveE1 || isWaveE2;
    const isNonDeviceWave =
      isWaveE1OrE2 || isWaveE3 || isWaveE4 || isOrganization || isWaveE6Product;

    let storageGb: number | null = null;
    let storageConfident = false;
    let variantSource: NormalizedProductCandidate['variant_source'] = null;
    const marker = romExplicit ?? romLoose;
    const singleStorageGb =
      benchmark?.only_storage_gb ??
      (Object.hasOwn(SINGLE_STORAGE_GB_BY_ITEM_KEY, registryKey)
        ? SINGLE_STORAGE_GB_BY_ITEM_KEY[registryKey]
        : undefined);
    // A phone or tablet title that states no size takes it from the product URL's last segment
    // ("xiaomi-18-pro-12gb-512gb"): a RAM-ROM pair, or a lone size of 32GB or more (DOS/Rate#3495).
    const urlStorageGb =
      categorySlug === 'smartphones' || categorySlug === 'tablets'
        ? storageFromProductUrl(safeRaw.url)
        : null;
    if (isSizeless) {
      // Earbuds, Wave E1 appliances, and Wave E2 services have no storage axis
      // and key as :unknown with null storage.
      storageGb = null;
      storageConfident = true;
      variantSource = 'single_variant';
    } else if (marker) {
      const candidateStorage = toValidStorageGb(
        parseFloat(marker[1].replace(',', '.')) * (marker[2].toUpperCase() === 'TB' ? 1024 : 1)
      );
      if (candidateStorage !== null) {
        storageGb = candidateStorage;
        storageConfident = true;
      }
    } else if (slashRamRom && !slashNoStorage) {
      const candidateStorage = toValidStorageGb(slashReversed ? slashFirst : slashSecondGb);
      if (candidateStorage !== null) {
        storageGb = candidateStorage;
        storageConfident = true;
      }
    } else if (storageCandidates.length === 1) {
      storageGb = storageCandidates[0].value;
      storageConfident = true;
    } else if (storageCandidates.length === 0 && urlStorageGb !== null) {
      storageGb = urlStorageGb;
      storageConfident = true;
    } else if (storageCandidates.length === 0 && singleStorageGb != null) {
      storageGb = singleStorageGb;
      storageConfident = true;
      variantSource = 'single_size';
    }
    // A storage the model is not sold in is not a variant of it: the listing keys as
    // ':unknown' and needs review, so a Tier 3 upsert never creates a sized phantom master
    // such as 'apple:iphone-17e:128gb' (DOS/Rate#1739).
    let unsoldStorageGb: number | null = null;
    if (
      storageGb !== null &&
      benchmark?.storages_gb !== undefined &&
      !benchmark.storages_gb.includes(storageGb)
    ) {
      unsoldStorageGb = storageGb;
      storageGb = null;
      storageConfident = false;
      variantSource = null;
    }
    const storageKnown = storageGb !== null;
    if (storageKnown && variantSource === null) variantSource = 'title';

    // 4. Extract Colors from models / variations
    const colors: string[] = [];
    if (Array.isArray(safeRaw.models)) {
      for (const m of safeRaw.models) {
        if (colors.length >= MAX_NORMALIZED_COLOR_COUNT) break;
        const normalizedColor =
          typeof m?.name === 'string'
            ? stripControlChars(m.name)
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, MAX_NORMALIZED_COLOR_LENGTH)
                .trim()
            : '';
        if (normalizedColor.length > 0 && !colors.includes(normalizedColor)) {
          colors.push(normalizedColor);
        }
      }
    }

    const images: string[] = [];
    if (Array.isArray(safeRaw.images)) {
      for (const img of safeRaw.images) {
        if (images.length >= MAX_NORMALIZED_IMAGE_COUNT) break;
        const normalizedImg = normalizeHttpAssetUrl(img);
        if (normalizedImg && !images.includes(normalizedImg)) {
          images.push(normalizedImg);
        }
      }
    }

    // 5. Construct keys & slugs. Unknown storage keeps identity space explicit
    // (':unknown') instead of guessing a default (plan v7 §5.2).
    // An empty key segment ("samsung::unknown") is never emitted: a title with no
    // model keys on a placeholder and is marked unkeyable (DOS/Rate#1151).
    // An accessory for a device is not the device: it gets no key, so it never joins the
    // device's master or Item (DOS/Rate#1505).
    const cleanExplicitText = (value: unknown, maxLen: number): string | undefined => {
      if (typeof value !== 'string') return undefined;
      const cleaned = stripControlChars(value).replace(/\s+/g, ' ').trim();
      if (!cleaned || cleaned.length > maxLen) return undefined;
      if (/[\uD800-\uDFFF]/.test(cleaned)) {
        // Reject lone UTF-16 surrogates while keeping valid astral pairs.
        const strippedPairs = cleaned.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '');
        if (/[\uD800-\uDFFF]/.test(strippedPairs)) return undefined;
      }
      return cleaned;
    };
    const explicitKeyParts =
      EXPLICIT_KEY_CATEGORY_SLUGS.has(categorySlug) &&
      isExplicitServiceModelKey(safeRaw.explicitModelKey)
        ? splitModelKey(safeRaw.explicitModelKey)
        : null;
    const isAccessory = isAccessoryTitle(title, categorySlug);
    const hasExplicitServiceKey = explicitKeyParts !== null && !isAccessory;
    const explicitVariantName = hasExplicitServiceKey
      ? cleanExplicitText(safeRaw.explicitVariantName, 80)
      : undefined;
    const explicitItemName = hasExplicitServiceKey
      ? cleanExplicitText(safeRaw.explicitItemName, 200)
      : undefined;
    const explicitSortOrder =
      hasExplicitServiceKey &&
      typeof safeRaw.explicitSortOrder === 'number' &&
      Number.isInteger(safeRaw.explicitSortOrder) &&
      safeRaw.explicitSortOrder >= 0 &&
      safeRaw.explicitSortOrder <= 9999
        ? safeRaw.explicitSortOrder
        : undefined;

    if (hasExplicitServiceKey) {
      if (brand === 'Khác') {
        const hintBrand = cleanExplicitText(safeRaw.brand, 100);
        if (hintBrand) brand = hintBrand;
      }
      if (!model) {
        const [, modelSegment = ''] = explicitKeyParts.itemKey.split(':');
        model = modelSegment || explicitItemName || 'Standard';
      }
    }

    // A laptop keys apart by the RAM its title states: another RAM is another SKU at 1.3 to 1.6
    // times the price (DOS/Rate#3608). A title that states none keeps the base key, and a MacBook
    // Pro with a Pro or Max chip keeps its own rule (a RAM that departs from the line's base).
    // A base-chip MacBook keys by RAM only when it departs from the line's base (Air M4 16GB is
    // the Air M4), the way a Pro or Max chip does.
    const statedLaptopRam =
      categorySlug === 'laptops' && !hasExplicitServiceKey && !isMacbookProWithProChip(model)
        ? readLaptopRam(
            // "8GB + 512GB" is one pair; the gift cut would stop at the spaced plus.
            ownProductPart(title.replace(/(\d{1,3}\s?gb)\s?\+\s?(\d{1,4}\s?(?:gb|tb))/giu, '$1/$2'))
          )
        : null;
    const laptopRam =
      statedLaptopRam !== null &&
      (macbookBaseRams(model).includes(statedLaptopRam) ||
        namesLaptopSkuCode(model) ||
        // The RAM the seeded line ships with is its base: the key already means it.
        statedLaptopRam === benchmark?.ram_gb ||
        (storageGb !== null && statedLaptopRam === benchmark?.ram_by_storage_gb?.[storageGb]))
        ? null
        : statedLaptopRam;
    // The RAM suffix is added after the cut, so a long model never loses it and re-merges RAMs.
    // RAM alone is no model: a title with no model stays unkeyable.
    if (laptopRam !== null && slugify(model)) {
      model = withLaptopRamSuffix(model, laptopRam);
    }
    const keyable = hasExplicitServiceKey
      ? true
      : Boolean(slugify(brand) && slugify(model)) && !isAccessory;
    const itemKey = hasExplicitServiceKey
      ? explicitKeyParts.itemKey
      : keyable
        ? laptopRam !== null
          ? `${slugify(brand)}:${slugify(model)}`
          : baseKey
        : `${slugify(brand) || 'khac'}:${UNKEYED_MODEL_SEGMENT}`;
    const variantKey = hasExplicitServiceKey
      ? explicitKeyParts.variantKey
      : storageKnown
        ? `${storageGb}gb`
        : UNKNOWN_VARIANT_KEY;
    const modelKey = hasExplicitServiceKey
      ? (safeRaw.explicitModelKey as string)
      : `${itemKey}:${variantKey}`;
    if (hasExplicitServiceKey) {
      variantSource = 'sku';
    }
    const isRealEstateOrOrg =
      REAL_ESTATE_PLACE_CATEGORY_SLUGS.has(categorySlug) ||
      BANK_BRANCH_PLACE_CATEGORY_SLUGS.has(categorySlug) ||
      HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS.has(categorySlug) ||
      SCHOOL_PLACE_CATEGORY_SLUGS.has(categorySlug) ||
      ORGANIZATION_CATEGORY_SLUGS.has(categorySlug);
    const baseBrandModelName =
      isRealEstateOrOrg &&
      (model.toLowerCase() === brand.toLowerCase() ||
        model.toLowerCase().startsWith(`${brand.toLowerCase()} `))
        ? model
        : `${brand} ${model}`.trim();
    const itemName = explicitItemName ?? baseBrandModelName;
    const explicitItemSlug = hasExplicitServiceKey
      ? trimOuterDashes(
          itemKey
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/-+/g, '-')
        ).slice(0, 200)
      : '';
    const itemSlug = explicitItemSlug || slugify(itemName);
    const storageDisplay = hasExplicitServiceKey
      ? (explicitVariantName ?? variantKey)
      : isSizeless
        ? 'Standard'
        : storageGb === null
          ? 'Không rõ dung lượng'
          : storageGb >= 1024 && storageGb % 512 === 0
            ? `${storageGb / 1024}TB`
            : `${storageGb}GB`;
    const canonicalName = hasExplicitServiceKey
      ? explicitItemName
        ? explicitVariantName &&
          !explicitItemName.toLowerCase().includes(explicitVariantName.toLowerCase())
          ? `${explicitItemName} ${explicitVariantName}`.slice(0, 300)
          : explicitItemName.slice(0, 300)
        : baseBrandModelName || title.slice(0, 300)
      : isSizeless
        ? baseBrandModelName
        : storageKnown
          ? `${baseBrandModelName} ${storageDisplay}`
          : baseBrandModelName;
    const slug = hasExplicitServiceKey
      ? `${itemSlug}-${variantKey}`.slice(0, 200)
      : slugify(canonicalName);

    // 6. Enrich with 10 Field Groups (PhoneArena structure + GSMArena depth)
    const isApple = brand === 'Apple';
    // 'smartphones' is also the category of a title that names no category ("Loa JBL Charge
    // 5", an air purifier): only a title that names a phone gets phone hardware text
    // (DOS/Rate#1761).
    const isSmartphone =
      categorySlug === 'smartphones' && (benchmark !== undefined || namesPhone(title, model));
    // An iPhone outside the registry gets the iPhone-only text its generation's Apple Tech
    // Specs state, or none; a registry iPhone keeps its entry and the generic iPhone text
    // (DOS/Rate#1754).
    const iphoneSpecs =
      isApple && isSmartphone && benchmark === undefined ? iphoneGenerationSpecs(model) : undefined;
    const appleIphoneText = <
      K extends Exclude<keyof ReturnType<typeof iphoneGenerationSpecs>, 'nfc'>,
    >(
      field: K,
      generic: string
    ): string | undefined => (iphoneSpecs ? iphoneSpecs[field] : generic);

    const hasScreenAxis = !isSizeless || categorySlug === 'tvs' || categorySlug === 'monitors';
    const ownTitleForScreen =
      categorySlug === 'tvs'
        ? ownProductPart(title)
        : categorySlug === 'monitors'
          ? prepareMonitorOwnTitle(title)
          : title;
    const titleScreenMatch = !hasScreenAxis
      ? null
      : categorySlug === 'tvs'
        ? ownTitleForScreen.match(/\b(\d{2,3}(?:[.,]\d)?)\s*(?:inch(?:es)?|in\b|"|''|″)/i)
        : categorySlug === 'monitors'
          ? null
          : title.match(/\b(\d{1,2}(?:[.,]\d)?)\s*(?:inch|in\b|"|''|″)/i);
    const parsedTitleScreen = titleScreenMatch
      ? parseFloat(titleScreenMatch[1].replace(',', '.'))
      : null;
    const titleScreenSize =
      categorySlug === 'monitors'
        ? extractMonitorScreenSizeFromOwnTitle(ownTitleForScreen)
        : parsedTitleScreen !== null &&
            Number.isFinite(parsedTitleScreen) &&
            (categorySlug === 'tvs'
              ? parsedTitleScreen >= 20 && parsedTitleScreen <= 120
              : parsedTitleScreen >= 0.8 && parsedTitleScreen <= 20)
          ? parsedTitleScreen
          : categorySlug === 'tvs'
            ? extractTvScreenSizeFromModelCode(title)
            : null;

    const claimedRamValue = claimable.find(t => t.claimed)?.value ?? null;
    const validClaimedRam =
      claimedRamValue !== null &&
      Number.isFinite(claimedRamValue) &&
      Number.isInteger(claimedRamValue) &&
      claimedRamValue > 0 &&
      claimedRamValue <= MAX_VALID_RAM_GB
        ? claimedRamValue
        : null;
    // Title-stated RAM takes precedence over benchmark RAM; earbuds, smartwatches,
    // and Wave E1/E2 categories have no GB RAM spec (DOS/Rate#657).
    const ramGb =
      isSizeless || categorySlug === 'smartwatches'
        ? null
        : (validClaimedRam ??
          (storageGb !== null ? benchmark?.ram_by_storage_gb?.[storageGb] : undefined) ??
          benchmark?.ram_gb ??
          null);
    // The registry describes one size of a line: its screen and battery do not describe
    // the other size ("iPad Pro M4 13" is not the 11 inch entry) (DOS/Rate#1113).
    const appleInches = appleSize && !appleSize.endsWith('mm') ? parseFloat(appleSize) : null;
    // A watch registry entry pinned to one case does not describe another one.
    const caseMismatch =
      benchmark?.case_mm !== undefined &&
      appleSize.endsWith('mm') &&
      parseInt(appleSize, 10) !== benchmark.case_mm;
    const benchmarkSized =
      benchmark &&
      !caseMismatch &&
      (appleInches === null ||
        Math.floor(benchmark.screen_size_inch ?? NaN) === Math.floor(appleInches))
        ? benchmark
        : undefined;
    const screenSize = !hasScreenAxis
      ? null
      : (benchmarkSized?.screen_size_inch ??
        titleScreenSize ??
        (isNonDeviceWave ? null : appleInches));
    const batteryMah = isNonDeviceWave ? null : benchmarkSized ? benchmarkSized.battery_mah : null;
    // A phone or tablet title that names no 5G does not say it lacks it: unknown, not
    // false (and not true for every phone). Laptops, watches, earbuds and E1/E2/E3/E4 have no 5G
    // (DOS/Rate#1196). If a registry entry leaves has_5g null (dual-variant tablet), fall back
    // to title detection so 5G listings are marked true while non-5G titles stay unknown.
    const inferred5g: boolean | null = hasOwnProduct5gToken(title)
      ? true
      : categorySlug === 'smartphones' || categorySlug === 'tablets'
        ? null
        : false;
    const has5g: boolean | null = isNonDeviceWave ? false : (benchmark?.has_5g ?? inferred5g);

    // OS, screen, chip, battery and charging come from a registry entry or the title only:
    // a category guess ("Android 14", "IPS / OLED Anti-Glare", "Snapdragon / Dimensity",
    // "5000 mAh", a 45 W charger) describes no listing a source checked (DOS/Rate#1790).
    // Earbuds have no screen: a driver, ANC or status LED is no display type (DOS/Rate#1792).
    const screenType = isSizeless ? undefined : benchmark?.screen_type || undefined;

    // Camera text comes only from a registry entry: no category guess (a laptop's "1080p
    // FHD Webcam", an earbud's microphones, a watch's heart sensor, a phone's "50 MP") is a
    // camera a source checked (DOS/Rate#1787).
    const rearCameras = [
      benchmark?.rear_camera,
      benchmark?.second_camera,
      benchmark?.third_camera,
      benchmark?.fourth_camera,
    ].filter((camera): camera is string => Boolean(camera));

    // A registry model whose sources state no wattage gets none (DOS/Rate#1790).
    const chargingW = benchmark?.charging_w;

    const cameraCount = rearCameras.length;
    // A device no rear camera is known for (a watch, earbuds, a laptop, a listing outside
    // the registry) gets no rear setup label.
    const rearSetupLabel =
      cameraCount >= 4
        ? 'Quad Camera'
        : cameraCount === 3
          ? 'Triple Camera'
          : cameraCount === 2
            ? 'Dual Camera'
            : cameraCount === 1
              ? 'Single Camera'
              : undefined;

    const rawPriceMinInput: unknown = safeRaw.priceMin;
    const rawPriceMin = typeof rawPriceMinInput === 'boolean' ? NaN : Number(rawPriceMinInput);
    const safePriceMin =
      Number.isFinite(rawPriceMin) && rawPriceMin > 0 && rawPriceMin <= MAX_VALID_VND_PRICE
        ? rawPriceMin
        : 0;

    const monitorDisplaySpecs =
      categorySlug === 'monitors' ? extractMonitorDisplaySpecs(title, screenSize) : undefined;

    const specifications: ProductSpecifications =
      isWaveE2 || isWaveE4 || isOrganization
        ? {
            category_slug: categorySlug,
            availability: {
              status: 'Available',
            },
          }
        : isWaveE1 || isWaveE3 || isWaveE6Product
          ? {
              category_slug: categorySlug,
              availability: {
                status: 'Available',
                ...(safePriceMin > 0
                  ? { prices_msrp: `${safePriceMin.toLocaleString('vi-VN')}₫` }
                  : {}),
              },
              ...((isWaveE1 || isWaveE6Product) && colors.length > 0 ? { design: { colors } } : {}),
              ...(categorySlug === 'tvs' && screenSize
                ? { display: { size_inch: screenSize } }
                : monitorDisplaySpecs?.display
                  ? { display: monitorDisplaySpecs.display }
                  : {}),
            }
          : {
              category_slug: categorySlug,
              availability: {
                // No year guess for a listing outside the registry (DOS/Rate#1790).
                announced: benchmark?.release_date || undefined,
                status: 'Available',
                prices_msrp: `${storageDisplay}: ${safePriceMin.toLocaleString('vi-VN')}₫`,
              },
              design: {
                dimensions: (caseMismatch ? undefined : benchmark?.dimensions) || undefined,
                weight_g: (caseMismatch ? undefined : benchmark?.weight_g) || undefined,
                // Materials, water resistance and biometrics differ by phone (an IP67 iPhone SE, a
                // side-key fingerprint reader, a plastic back): a non-Apple phone gets only what
                // its registry entry states, and no listing outside the registry gets an IP rating
                // (DOS/Rate#1787). An iPhone outside the registry gets no Apple materials text: the
                // SE and older models have no Ceramic Shield (DOS/Rate#1790).
                materials: isSmartphone
                  ? (benchmark?.materials ??
                    (isApple && benchmark
                      ? 'Ceramic Shield front, glass back, metal frame'
                      : undefined))
                  : undefined,
                resistance: benchmark?.ip_rating || undefined,
                biometrics: isSmartphone
                  ? (benchmark?.biometrics ??
                    (isApple ? (/^iPhone SE\b/i.test(model) ? 'Touch ID' : 'Face ID') : undefined))
                  : undefined,
                // Keys, glass, pixel density and refresh rate differ by phone: a non-Apple phone gets
                // only what its registry entry states (DOS/Rate#1790).
                keys: isSmartphone
                  ? (benchmark?.keys ??
                    (isApple
                      ? appleIphoneText('keys', 'Action Button, Camera Control, Volume, Power')
                      : undefined))
                  : undefined,
                colors: colors.length > 0 ? colors : ['Tiêu chuẩn'],
              },
              display: {
                size_inch: categorySlug === 'earbuds' ? undefined : screenSize || undefined,
                type: screenType,
                resolution:
                  (caseMismatch || categorySlug === 'earbuds'
                    ? undefined
                    : benchmark?.resolution) || undefined,
                refresh_rate_hz:
                  categorySlug === 'earbuds'
                    ? undefined
                    : // A registry model whose sources state no refresh rate gets none (DOS/Rate#1739),
                      // and so does a phone outside the registry (a ProMotion iPhone is not 60 Hz).
                      benchmark?.refresh_rate_hz,
                // The density the registry resolution states (DOS/Rate#1790).
                ppi: isSmartphone ? ppiFromResolution(benchmark?.resolution) : undefined,
                // An iPhone 11 or SE has no Ceramic Shield: only a registry iPhone gets Apple's text.
                protection: isSmartphone
                  ? (benchmark?.protection ?? (isApple && benchmark ? 'Ceramic Shield' : undefined))
                  : undefined,
                features: isSmartphone
                  ? (benchmark?.display_features ??
                    (isApple
                      ? appleIphoneText(
                          'display_features',
                          'Dynamic Island, True Tone, Wide color (P3), Haptic Touch'
                        )
                      : undefined))
                  : undefined,
              },
              hardware: {
                chipset: benchmark?.chipset || undefined,
                cpu: benchmark?.cpu || undefined,
                gpu: benchmark?.gpu || undefined,
                ram_gb: ramGb || undefined,
                storage_gb: storageGb !== null && storageGb > 0 ? storageGb : undefined,
                // Many Android phones and tablets take a microSD card (DOS/Rate#1790).
                storage_expansion: benchmark?.storage_expansion ?? undefined,
                os: benchmark?.os || undefined,
              },
              battery: {
                capacity_mah: batteryMah || undefined,
                // Battery chemistry and reverse charging differ by model (DOS/Rate#1790).
                type: benchmark?.battery_type ?? undefined,
                // MagSafe/Qi2 and the satellite and UWB line below describe an iPhone, not an
                // Apple laptop, tablet, watch or earbuds (DOS/Rate#1748); a non-Apple phone gets the
                // charging its registry entry states, not generic USB-C PD/PPS text (DOS/Rate#1790).
                charging:
                  benchmark?.charging ??
                  (isSmartphone && isApple
                    ? appleIphoneText('charging', 'Sạc nhanh PD, Sạc không dây MagSafe/Qi2')
                    : undefined),
                fast_charging_w: chargingW,
                reverse_charging: benchmark?.reverse_charging ?? undefined,
              },
              camera: {
                rear_setup: rearSetupLabel,
                // A benchmark phone with one rear camera (iPhone 16e) gets no invented ultrawide
                // (DOS/Rate#1718): its 'Single Camera' label already exempts it from the audit.
                main_camera: benchmark?.rear_camera || undefined,
                second_camera: benchmark?.second_camera || undefined,
                third_camera: benchmark?.third_camera || undefined,
                fourth_camera: benchmark?.fourth_camera || undefined,
                front_camera: benchmark?.front_camera || undefined,
                // Flash and video differ by model (the iPad Air has no flash; no checked Apple page
                // states "Dual-LED"): a device gets the ones its registry entry states, or none
                // (DOS/Rate#1754, #1761, #1787).
                flash: benchmark?.flash ?? undefined,
                video_recording: benchmark?.video_recording ?? undefined,
              },
              connectivity: {
                // Bluetooth and Wi-Fi versions differ by model: only a registry entry states them.
                // USB-C with OTG is Android phone text: an iPhone before the 15 has Lightning, an
                // Apple Watch no port (DOS/Rate#1761).
                bluetooth: benchmark?.bluetooth ?? undefined,
                wlan: benchmark?.wlan ?? undefined,
                // A non-Apple phone gets no generic USB-C/OTG text either (DOS/Rate#1790).
                usb: benchmark?.usb ?? undefined,
                // An iPhone outside the registry gets no Apple sensor list: the SE has Touch ID, not
                // Face ID (DOS/Rate#1790).
                sensors: isSmartphone
                  ? (benchmark?.sensors ??
                    (isApple && benchmark
                      ? 'Face ID, gia tốc kế, con quay hồi chuyển, tiệm cận, la bàn, khí áp kế'
                      : undefined))
                  : undefined,
                // A device gets the GNSS list its registry entry states or none: the systems
                // differ by model (NavIC, dual-frequency GPS, BDS) (DOS/Rate#1754, #1761, #1787).
                location: benchmark?.location ?? undefined,
                // Not every phone or watch has NFC, and a laptop, tablet or earbuds gets none unless
                // a source states it (DOS/Rate#1754): a device gets the value its registry entry
                // states. A registry iPhone without an `nfc` field, or an iPhone 11 to 17 outside the
                // registry, keeps NFC, which every iPhone from the XS on has (DOS/Rate#1790).
                nfc:
                  benchmark?.nfc ??
                  (isSmartphone && isApple ? (iphoneSpecs ? iphoneSpecs.nfc : true) : undefined),
                other:
                  benchmark?.connectivity_other ??
                  (isSmartphone && isApple
                    ? appleIphoneText('connectivity_other', 'Ultra Wideband (UWB), SOS vệ tinh')
                    : undefined),
              },
              // Nothing is known about the network of a phone or tablet whose 5G is unknown. A
              // laptop, watch, earbuds or tablet without 5G gets no "Wi-Fi / Bluetooth", "No SIM",
              // VoLTE or Wi-Fi calling guess: an LTE watch or tablet has a SIM (DOS/Rate#1790).
              cellular:
                has5g === null
                  ? {}
                  : !has5g && categorySlug !== 'smartphones'
                    ? {
                        has_5g: false,
                        technology: benchmark?.cellular_technology ?? undefined,
                        sim_type: benchmark?.sim_type ?? undefined,
                      }
                    : {
                        has_5g: has5g,
                        // Only a registry entry states 5G bands, not "SA/NSA/Sub6" (DOS/Rate#1790).
                        bands_5g: has5g ? (benchmark?.bands_5g ?? undefined) : undefined,
                        // LTE bands, SIM slots, VoLTE and Wi-Fi calling differ by model and market:
                        // only a registry entry states them (DOS/Rate#1787).
                        bands_4g: benchmark?.bands_4g ?? undefined,
                        // The network technologies differ by model (CDMA, no 2G, a watch's LTE): only a
                        // registry entry states them, not "GSM / HSPA / LTE / 5G" (DOS/Rate#1790).
                        technology: benchmark?.cellular_technology ?? undefined,
                        sim_type: benchmark?.sim_type ?? undefined,
                      },
              multimedia: {
                // A device gets only the loudspeaker and SAR its sources state (DOS/Rate#1748,
                // #1754); `null` in the registry means none is stated.
                loudspeaker: benchmark?.loudspeaker ?? undefined,
                // A device gets a jack value, audio features and certifications only from its
                // registry entry: many phones, tablets and most laptops have a jack, and no
                // source states "Dolby Atmos, Hi-Res Audio" or "CE, FCC, RoHS" for every device
                // (DOS/Rate#1754, #1761).
                headphone_jack_35mm: benchmark?.headphone_jack_35mm ?? undefined,
                audio_features: benchmark?.audio_features ?? undefined,
              },
              regulatory: {
                certifications: benchmark?.certifications ?? undefined,
                sar_head: isSmartphone ? (benchmark?.sar_head ?? undefined) : undefined,
                sar_body: isSmartphone ? (benchmark?.sar_body ?? undefined) : undefined,
              },
            };

    const keySpecs: KeySpecs =
      isWaveE2 || isWaveE3 || isWaveE4 || isOrganization
        ? {}
        : isWaveE1 || isWaveE6Product
          ? categorySlug === 'tvs' && screenSize
            ? { screen: `${screenSize}"` }
            : monitorDisplaySpecs?.keySpecScreen
              ? { screen: monitorDisplaySpecs.keySpecScreen }
              : {}
          : {
              // Only the size and type a registry entry or the title states (DOS/Rate#1790).
              screen:
                [screenSize ? `${screenSize}"` : undefined, screenType?.split(',')[0]]
                  .filter(Boolean)
                  .join(' ') || undefined,
              chip: benchmark?.chipset?.split('(')[0]?.trim() || undefined,
              // The main rear camera, or a laptop's webcam, as its registry entry states it.
              camera:
                (benchmark?.rear_camera ?? benchmark?.front_camera)?.split(',')[0] || undefined,
              battery: batteryMah
                ? `${batteryMah} mAh${chargingW ? ` (${chargingW}W)` : ''}`
                : undefined,
              storage: storageDisplay,
              ram: ramGb ? `${ramGb}GB` : undefined,
            };

    const sanitizedDescription =
      typeof safeRaw.description === 'string'
        ? stripControlChars(safeRaw.description).trim().slice(0, MAX_NORMALIZED_DESCRIPTION_LENGTH)
        : undefined;
    const condition = detectProductCondition(title, sanitizedDescription);
    const origin = detectProductOrigin(title, sanitizedDescription);
    const entityType: 'product' | 'service' | 'place' | 'organization' =
      explicitEntityType ??
      (isWaveE2 ? 'service' : isWaveE4 ? 'place' : isOrganization ? 'organization' : 'product');
    const normalizedMetadata =
      safeRaw.metadata && typeof safeRaw.metadata === 'object' && !Array.isArray(safeRaw.metadata)
        ? safeRaw.metadata
        : undefined;
    const isWaveE4OrE5Place =
      WAVE_E4_PLACE_CATEGORY_SLUGS.has(categorySlug) ||
      WAVE_E5_PLACE_CATEGORY_SLUGS.has(categorySlug);
    const isBankBranchPlace = BANK_BRANCH_PLACE_CATEGORY_SLUGS.has(categorySlug);
    const extractedWaveE1CustomFields = isWaveE1
      ? extractWaveE1CustomFields(categorySlug, title, screenSize)
      : undefined;
    const extractedServiceCustomFields = isWaveE2
      ? extractServiceCustomFields(categorySlug, title)
      : undefined;
    const extractedConsumableCustomFields = isWaveE3
      ? extractConsumableCustomFields(categorySlug, title)
      : undefined;
    const extractedHardwareCustomFields = isWaveE6Product
      ? extractHardwareCustomFields(categorySlug, title, screenSize)
      : undefined;
    const extractedRealEstateAndOrgCustomFields =
      categorySlug === 'real-estate-projects' || isOrganization
        ? extractRealEstateAndOrgCustomFields(categorySlug, title)
        : undefined;
    const extractedPlaceCustomFields = isWaveE4OrE5Place
      ? extractPlaceCustomFields(categorySlug, title, sanitizedDescription)
      : undefined;
    const extractedBankBranchCustomFields = isBankBranchPlace
      ? extractBankBranchCustomFields(categorySlug, title, sanitizedDescription)
      : undefined;
    const extractedTitleCustomFields =
      extractedWaveE1CustomFields ??
      (extractedServiceCustomFields && Object.keys(extractedServiceCustomFields).length > 0
        ? extractedServiceCustomFields
        : undefined) ??
      (extractedConsumableCustomFields && Object.keys(extractedConsumableCustomFields).length > 0
        ? extractedConsumableCustomFields
        : undefined) ??
      (extractedHardwareCustomFields && Object.keys(extractedHardwareCustomFields).length > 0
        ? extractedHardwareCustomFields
        : undefined) ??
      (extractedRealEstateAndOrgCustomFields &&
      Object.keys(extractedRealEstateAndOrgCustomFields).length > 0
        ? extractedRealEstateAndOrgCustomFields
        : undefined) ??
      (extractedPlaceCustomFields && Object.keys(extractedPlaceCustomFields).length > 0
        ? extractedPlaceCustomFields
        : undefined) ??
      (extractedBankBranchCustomFields && Object.keys(extractedBankBranchCustomFields).length > 0
        ? extractedBankBranchCustomFields
        : undefined);
    // Deterministic per-category facts the crawler extracted travel in
    // `metadata.custom_fields`; they are stored with the specs so a new master gets
    // them without a post-ingest write (DOS/Rate#1923). Merged, never replaced, and
    // sanitized to the bounds of `CustomFieldsSchema`. Preserve caller-supplied
    // `metadata.custom_fields` keys first so extracted title fields never consume
    // `MAX_CUSTOM_FIELDS` capacity needed by caller entries.
    const specCustomFields = sanitizeCustomFields(
      (specifications as Record<string, unknown>).custom_fields
    );
    const callerCustomFields = sanitizeCustomFields(normalizedMetadata?.custom_fields);
    const preservedCustomFields = callerCustomFields
      ? mergeCustomFields(
          callerCustomFields,
          specCustomFields
            ? Object.fromEntries(
                Object.entries(specCustomFields).filter(
                  ([key]) => !Object.hasOwn(callerCustomFields, key)
                )
              )
            : undefined
        )
      : specCustomFields;
    // Marketplace retailer attributes (Wave E1/E3/E6) state specs explicitly, so they outrank
    // title guesses for the same canonical fact (DOS/Rate#2870, DOS/Rate#4240).
    const attributeCustomFields =
      isWaveE1 || isWaveE3 || isWaveE6Product
        ? extractMarketplaceAttributeCustomFields(categorySlug, safeRaw.attributes)
        : undefined;
    const hasAttributeCustomFields =
      Boolean(attributeCustomFields) && Object.keys(attributeCustomFields!).length > 0;
    const attrCanonicalKeys = hasAttributeCustomFields
      ? new Set(Object.keys(attributeCustomFields!).map(canonicalWaveECustomFieldKey))
      : undefined;
    const filteredTitleCustomFields =
      extractedTitleCustomFields && attrCanonicalKeys
        ? Object.fromEntries(
            Object.entries(extractedTitleCustomFields).filter(
              ([key]) => !attrCanonicalKeys.has(canonicalWaveECustomFieldKey(key))
            )
          )
        : extractedTitleCustomFields;
    const sourcedCustomFields =
      filteredTitleCustomFields || hasAttributeCustomFields
        ? { ...filteredTitleCustomFields, ...attributeCustomFields }
        : undefined;
    const preservedCanonicalKeys = preservedCustomFields
      ? new Set(Object.keys(preservedCustomFields).map(canonicalWaveECustomFieldKey))
      : undefined;
    const missingExtractedFields = sourcedCustomFields
      ? Object.fromEntries(
          Object.entries(sourcedCustomFields).filter(
            ([key]) =>
              !preservedCustomFields ||
              (!Object.hasOwn(preservedCustomFields, key) &&
                !preservedCanonicalKeys!.has(canonicalWaveECustomFieldKey(key)))
          )
        )
      : undefined;
    const customFields = mergeCustomFields(preservedCustomFields, missingExtractedFields);
    if (customFields) {
      specifications.custom_fields = customFields;
    }

    return {
      category_slug: categorySlug,
      entity_type: entityType,
      ...(normalizedMetadata ? { metadata: normalizedMetadata } : {}),
      brand,
      model,
      variant_name: storageDisplay,
      model_key: modelKey,
      item_key: itemKey,
      variant_key: variantKey,
      item_name: itemName,
      item_slug: itemSlug,
      variant_known: storageKnown || isSizeless,
      variant_source: variantSource,
      ...(explicitSortOrder !== undefined ? { sort_order: explicitSortOrder } : {}),
      ...(hasExplicitServiceKey ? { explicit_service_key: true } : {}),
      ...(explicitVariantName ? { explicit_variant_name: explicitVariantName } : {}),
      ...(explicitItemName ? { explicit_item_name: explicitItemName } : {}),
      keyable,
      name: canonicalName,
      slug,
      storage_gb: storageKnown ? storageGb : null,
      ...(unsoldStorageGb !== null ? { unsold_storage_gb: unsoldStorageGb } : {}),
      needs_review: !keyable || !storageConfident || condition !== 'new',
      condition,
      title_condition: detectProductCondition(title),
      origin,
      ram_gb: ramGb,
      screen_size_inch: screenSize,
      battery_mah: batteryMah,
      has_5g: has5g,
      colors,
      images,
      specifications,
      key_specs: keySpecs,
      description:
        sanitizedDescription && sanitizedDescription.length > 0 ? sanitizedDescription : undefined,
      is_benchmark_enriched: Boolean(benchmark) && !caseMismatch,
      spec_source: benchmark && !caseMismatch ? 'benchmark_registry' : 'crawled_title',
    };
  }
}
