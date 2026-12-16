/**
 * Typed Item <-> Item relationship catalog and shared payload shapes
 * (`rate.relation_types` & `rate.item_relations`, DOS/Rate#2082, DOS/DOS.Me#2074).
 *
 * Plain data, types, and functions only (no zod, no Supabase client), so
 * `@repo/shared-data/rules` stays client-safe.
 */

const RELATION_CODES = Object.freeze([
  'developed_by',
  'built_by',
  'managed_by',
  'issued_by',
  'part_of_chain',
  'made_by',
  'provided_by',
] as const);

type RelationTypeCode = (typeof RELATION_CODES)[number];

type RelationExpertScoreOrigin =
  'external_expert' | 'automated_benchmark' | 'mixed';

interface RelationLocalizedLabel {
  readonly vi: string;
  readonly en: string;
  readonly cs: string;
}

interface RelationTypeDefinition {
  readonly code: RelationTypeCode;
  readonly forwardLabel: RelationLocalizedLabel;
  readonly reverseLabel: RelationLocalizedLabel;
  readonly allowedSourceCategories: readonly string[];
  readonly allowedTargetCategories: readonly string[];
  readonly isClickableField: boolean;
  readonly displayOrder: number;
}

interface RelatedItemTargetSummary {
  readonly id: string;
  readonly item_key: string | null;
  readonly slug: string;
  readonly name: string;
  readonly brand: string | null;
  readonly category_slug: string | null;
  readonly category_name: string | null;
  readonly entity_type: string | null;
  readonly thumbnail: string | null;
  readonly expert_rating: number | null;
  readonly expert_score_origin?: RelationExpertScoreOrigin | null;
  readonly user_rating_weighted: number | null;
  readonly rating_score: number | null;
  readonly authentic_review_count: number;
}

interface RelatedItemSourceSummary extends RelatedItemTargetSummary {
  readonly min_price: number | null;
  readonly max_price: number | null;
}

interface ForwardItemRelation {
  readonly id: string;
  readonly relation_type: RelationTypeCode;
  readonly forward_label_vi: string;
  readonly forward_label_en: string;
  readonly is_clickable_field: boolean;
  readonly display_order: number;
  readonly role_label: string | null;
  readonly phase_or_scope: string | null;
  readonly is_primary: boolean;
  readonly sort_order: number;
  readonly confidence: number | null;
  readonly source_url: string | null;
  readonly item: RelatedItemTargetSummary;
}

interface ReverseItemRelation {
  readonly id: string;
  readonly relation_type: RelationTypeCode;
  readonly reverse_label_vi: string;
  readonly reverse_label_en: string;
  readonly display_order: number;
  readonly role_label: string | null;
  readonly phase_or_scope: string | null;
  readonly is_primary: boolean;
  readonly sort_order: number;
  readonly confidence: number | null;
  readonly source_url: string | null;
  readonly item: RelatedItemSourceSummary;
}

interface ReverseItemRelationStats {
  readonly relation_type: RelationTypeCode;
  readonly reverse_label_vi: string;
  readonly reverse_label_en: string;
  readonly display_order: number;
  readonly item_count: number;
  readonly relation_count: number;
  readonly avg_expert_rating: number | null;
  readonly expert_score_origin?: RelationExpertScoreOrigin | null;
  readonly avg_user_rating: number | null;
  readonly total_authentic_reviews: number;
}

interface ItemRelationsPayload {
  readonly forward: readonly ForwardItemRelation[];
  readonly reverse: readonly ReverseItemRelation[];
  readonly reverse_stats: readonly ReverseItemRelationStats[];
}

interface CategoryRelationFacetTarget {
  readonly item_id: string;
  readonly slug: string;
  readonly name: string;
  readonly category_slug: string | null;
  readonly expert_rating: number | null;
  readonly expert_score_origin?: RelationExpertScoreOrigin | null;
  readonly rating_score: number | null;
  readonly count: number;
}

interface CategoryRelationFacet {
  readonly relation_type: RelationTypeCode;
  readonly forward_label_vi: string;
  readonly forward_label_en: string;
  readonly display_order: number;
  readonly targets: readonly CategoryRelationFacetTarget[];
}

type ChainBranchSortOption =
  'rating_desc' | 'reviews_desc' | 'expert_desc' | 'name_asc';

interface LocationProvinceFacet {
  readonly code: string;
  readonly count: number;
}

interface LocationDistrictFacet {
  readonly code: string;
  readonly province_code: string;
  readonly count: number;
}

interface ChainBranchSummary {
  readonly item_id: string;
  readonly slug: string;
  readonly name: string;
  readonly category_slug: string | null;
  readonly thumbnail_url: string | null;
  readonly rating_score: number | null;
  readonly user_rating_weighted: number | null;
  readonly authentic_review_count: number;
  readonly expert_rating: number | null;
  readonly expert_source_count: number;
  readonly expert_score_origin?: RelationExpertScoreOrigin | null;
  readonly address: string | null;
  readonly province_code: string | null;
  readonly district_code: string | null;
  readonly price_min: number | null;
  readonly price_max: number | null;
  readonly price_tier: string | null;
  readonly price_unit: string | null;
  readonly opening_hours: string | null;
  readonly phone: string | null;
  readonly star_rating: number | null;
}

interface ChainBranchesPayload {
  readonly total: number;
  readonly filtered_total: number;
  readonly limit: number;
  readonly offset: number;
  readonly provinces: readonly LocationProvinceFacet[];
  readonly districts: readonly LocationDistrictFacet[];
  readonly branches: readonly ChainBranchSummary[];
}

interface PlaceLocationFacetsPayload {
  readonly provinces: readonly LocationProvinceFacet[];
  readonly districts: readonly LocationDistrictFacet[];
}

interface ChainSectorFacet {
  readonly sector_slug: string;
  readonly sector_name: string;
  readonly chain_count: number;
  readonly branch_count: number;
}

interface BankTypeFacet {
  readonly bank_type: string;
  readonly bank_count: number;
}

interface HostingProviderTypeFacet {
  readonly hosting_provider_type: string;
  readonly provider_count: number;
}

interface TelecomProviderTypeFacet {
  readonly telecom_provider_type: string;
  readonly provider_count: number;
}

const RELATION_FILTER_PARAM_PREFIX = 'rel_';

const RELATION_TYPES_CATALOG: Readonly<
  Record<RelationTypeCode, RelationTypeDefinition>
> = Object.freeze({
  developed_by: Object.freeze({
    code: 'developed_by',
    forwardLabel: Object.freeze({
      vi: 'Chủ đầu tư',
      en: 'Developer',
      cs: 'Developer',
    }),
    reverseLabel: Object.freeze({
      vi: 'Dự án đã phát triển',
      en: 'Developed Projects',
      cs: 'Realizované projekty',
    }),
    allowedSourceCategories: Object.freeze(['real-estate-projects']),
    allowedTargetCategories: Object.freeze(['real-estate-developers']),
    isClickableField: true,
    displayOrder: 1,
  }),
  built_by: Object.freeze({
    code: 'built_by',
    forwardLabel: Object.freeze({
      vi: 'Nhà thầu xây dựng',
      en: 'Contractor',
      cs: 'Dodavatel stavby',
    }),
    reverseLabel: Object.freeze({
      vi: 'Dự án đã thi công',
      en: 'Constructed Projects',
      cs: 'Postavené projekty',
    }),
    allowedSourceCategories: Object.freeze(['real-estate-projects']),
    allowedTargetCategories: Object.freeze(['real-estate-contractors']),
    isClickableField: true,
    displayOrder: 2,
  }),
  managed_by: Object.freeze({
    code: 'managed_by',
    forwardLabel: Object.freeze({
      vi: 'Đơn vị quản lý vận hành',
      en: 'Property Manager',
      cs: 'Správa nemovitosti',
    }),
    reverseLabel: Object.freeze({
      vi: 'Dự án đang quản lý',
      en: 'Managed Projects',
      cs: 'Spravované projekty',
    }),
    allowedSourceCategories: Object.freeze(['real-estate-projects']),
    allowedTargetCategories: Object.freeze(['property-management']),
    isClickableField: true,
    displayOrder: 3,
  }),
  issued_by: Object.freeze({
    code: 'issued_by',
    forwardLabel: Object.freeze({
      vi: 'Ngân hàng phát hành',
      en: 'Issued By',
      cs: 'Vydavatel',
    }),
    reverseLabel: Object.freeze({
      vi: 'Sản phẩm tài chính phát hành',
      en: 'Issued Financial Products',
      cs: 'Vydané finanční produkty',
    }),
    allowedSourceCategories: Object.freeze(['credit-cards', 'bank-savings']),
    allowedTargetCategories: Object.freeze(['banks']),
    isClickableField: true,
    displayOrder: 4,
  }),
  part_of_chain: Object.freeze({
    code: 'part_of_chain',
    forwardLabel: Object.freeze({
      vi: 'Thuộc chuỗi thương hiệu',
      en: 'Part of Chain',
      cs: 'Součást řetězce',
    }),
    reverseLabel: Object.freeze({
      vi: 'Chi nhánh thuộc chuỗi',
      en: 'Chain Branches',
      cs: 'Pobočky řetězce',
    }),
    allowedSourceCategories: Object.freeze([
      'restaurants',
      'cafes',
      'hotels',
      'homestays',
      'dental-clinics',
      'gyms-fitness',
      'spas-aesthetics',
      'english-centers',
      'bank-branches',
      'hospitals-clinics',
      'schools',
    ]),
    allowedTargetCategories: Object.freeze(['chains', 'banks']),
    isClickableField: true,
    displayOrder: 5,
  }),
  made_by: Object.freeze({
    code: 'made_by',
    forwardLabel: Object.freeze({
      vi: 'Hãng sản xuất',
      en: 'Manufacturer',
      cs: 'Výrobce',
    }),
    reverseLabel: Object.freeze({
      vi: 'Sản phẩm của hãng',
      en: 'Products by Manufacturer',
      cs: 'Produkty značky',
    }),
    allowedSourceCategories: Object.freeze([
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
      'monitors',
      'cameras',
    ]),
    allowedTargetCategories: Object.freeze([]),
    isClickableField: true,
    displayOrder: 6,
  }),
  provided_by: Object.freeze({
    code: 'provided_by',
    forwardLabel: Object.freeze({
      vi: 'Nhà cung cấp dịch vụ',
      en: 'Service Provider',
      cs: 'Poskytovatel',
    }),
    reverseLabel: Object.freeze({
      vi: 'Gói dịch vụ đang cung cấp',
      en: 'Services Provided',
      cs: 'Poskytované služby',
    }),
    allowedSourceCategories: Object.freeze(['vps-hosting', 'internet-telecom']),
    allowedTargetCategories: Object.freeze([
      'hosting-providers',
      'telecom-providers',
    ]),
    isClickableField: true,
    displayOrder: 7,
  }),
});

const REAL_ESTATE_RELATION_FILTER_TYPES: readonly RelationTypeCode[] =
  Object.freeze(['developed_by', 'built_by', 'managed_by'] as const);

const KNOWN_RELATION_CODE_SET: ReadonlySet<string> = new Set<string>(
  RELATION_CODES
);
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
// C0 and C1 control characters plus zero-width, bidi format, and BOM characters.
const CONTROL_CHARS_RE =
  /[\p{Cc}\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/gu;
// Unpaired UTF-16 surrogate halves (rejected by PostgreSQL JSONB/UTF-8).
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const MAX_CODE_INPUT_LENGTH = 128;
const MAX_LOCALE_INPUT_LENGTH = 128;
const MAX_FALLBACK_LABEL_LENGTH = 256;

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

function clipCodePoints(value: string, maxUnits: number): string {
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function cleanLabelText(
  value: string,
  maxLength: number = MAX_FALLBACK_LABEL_LENGTH
): string {
  const normalized = clipCodePoints(value, maxLength * 4)
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  return clipCodePoints(normalized, maxLength).trim();
}

function safeGetOwn(record: unknown, key: string): unknown {
  if (!isPlainRecord(record) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeOwnString(record: unknown, key: string): string {
  const value = safeGetOwn(record, key);
  return typeof value === 'string' ? cleanLabelText(value) : '';
}

function isRelationTypeCode(value: unknown): value is RelationTypeCode {
  return (
    typeof value === 'string' &&
    value.length <= MAX_CODE_INPUT_LENGTH &&
    !UNSAFE_KEYS.has(value) &&
    KNOWN_RELATION_CODE_SET.has(value)
  );
}

function getRelationTypeDefinition(
  code: string | null | undefined
): RelationTypeDefinition | null {
  if (typeof code !== 'string') return null;
  if (code.length > MAX_CODE_INPUT_LENGTH) return null;
  if (HAS_LONE_SURROGATE_RE.test(code)) return null;
  const cleaned = code.replace(CONTROL_CHARS_RE, '').trim().toLowerCase();
  if (!isRelationTypeCode(cleaned)) return null;
  if (!Object.hasOwn(RELATION_TYPES_CATALOG, cleaned)) return null;
  return RELATION_TYPES_CATALOG[cleaned];
}

function resolvePrimaryLocale(
  locale: string | null | undefined
): 'vi' | 'en' | 'cs' {
  if (typeof locale !== 'string') return 'vi';
  const cleaned = clipCodePoints(locale, MAX_LOCALE_INPUT_LENGTH)
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (cleaned.length === 0) return 'vi';
  const lower = clipCodePoints(cleaned, 32).toLowerCase();
  const sepIndex = lower.search(/[-_]/);
  const primary = sepIndex === -1 ? lower : lower.slice(0, sepIndex);
  if (primary === 'vi') return 'vi';
  if (primary === 'cs') return 'cs';
  return 'en';
}

function getRelationTypeLabel(
  code: string | null | undefined,
  direction: 'forward' | 'reverse',
  locale: string | null | undefined,
  fallback?: { readonly vi?: string | null; readonly en?: string | null }
): string {
  const lang = resolvePrimaryLocale(locale);
  const def = getRelationTypeDefinition(code);
  if (def) {
    const localized =
      direction === 'forward' ? def.forwardLabel : def.reverseLabel;
    return localized[lang];
  }
  const fbVi = safeOwnString(fallback, 'vi');
  const fbEn = safeOwnString(fallback, 'en');
  const safeCode = typeof code === 'string' ? cleanLabelText(code) : '';
  if (lang === 'vi') return fbVi || fbEn || safeCode;
  return fbEn || fbVi || safeCode;
}

function relationFilterParamName(code: RelationTypeCode): string {
  if (!isRelationTypeCode(code)) return '';
  return `${RELATION_FILTER_PARAM_PREFIX}${code}`;
}

function parseRelationFilterParamName(param: string): RelationTypeCode | null {
  if (
    typeof param !== 'string' ||
    param.length > MAX_CODE_INPUT_LENGTH ||
    HAS_LONE_SURROGATE_RE.test(param) ||
    !param.startsWith(RELATION_FILTER_PARAM_PREFIX)
  ) {
    return null;
  }
  const candidate = param.slice(RELATION_FILTER_PARAM_PREFIX.length);
  return isRelationTypeCode(candidate) ? candidate : null;
}

const RELATION_TYPE_CODES: readonly RelationTypeCode[] = RELATION_CODES;

// One export list: the rules test reads quoted text in export statements as import paths.
export {
  RELATION_TYPE_CODES,
  RELATION_TYPES_CATALOG,
  REAL_ESTATE_RELATION_FILTER_TYPES,
  RELATION_FILTER_PARAM_PREFIX,
  isRelationTypeCode,
  getRelationTypeDefinition,
  getRelationTypeLabel,
  relationFilterParamName,
  parseRelationFilterParamName,
};

export type {
  RelationTypeCode,
  RelationLocalizedLabel,
  RelationTypeDefinition,
  RelatedItemTargetSummary,
  RelatedItemSourceSummary,
  ForwardItemRelation,
  ReverseItemRelation,
  ReverseItemRelationStats,
  ItemRelationsPayload,
  CategoryRelationFacetTarget,
  CategoryRelationFacet,
  ChainBranchSortOption,
  LocationProvinceFacet,
  LocationDistrictFacet,
  ChainBranchSummary,
  ChainBranchesPayload,
  PlaceLocationFacetsPayload,
  ChainSectorFacet,
  BankTypeFacet,
  HostingProviderTypeFacet,
  TelecomProviderTypeFacet,
};
