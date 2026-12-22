import {
  filterExpertCriteriaScoresForOrigin,
  isRecordAutomatedBenchmarkOnly,
  isSubjectiveAutomatedBenchmarkCriterion,
  readExpertScoreOrigin,
  type ExpertScoreOrigin,
} from '@/lib/expert-citations';
import type { MasterProduct } from '@repo/shared-data';
import { DEALS_MAX_BUDGET_VND, type DealsPersonaKey } from '@/lib/deals-url';
import type {
  CrossPlatformDealRadarItem,
  CrossPlatformPriceSpreadItem,
  RadarSignal,
} from '@/lib/deal-radar-client';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
  type CanonicalCategorySlug,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  normalizeCompareFiveStarRating,
  resolveCompareEffectiveUserRating,
  resolveListingPriceCurrency,
  resolveProductImageUrl,
  resolveStoredRatingScore,
} from '@/lib/rate-domain-shell';
import {
  displayedScore5,
  formatScoreFixed,
  roundScore,
} from '@/lib/rating-display';
import {
  formatListingPrice,
  formatPriceVnd,
  hasListingUnitSuffix,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
  type FormatLocale,
} from '@/lib/locale-format';
import {
  forEachOwnArrayEntry,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import { cleanVariantKey } from '@/lib/variant-key';

export type PersonaKey = DealsPersonaKey;

export type SeasonalSaleFilterMode =
  'all' | 'genuine_sale_drops' | 'inflated_presale_warnings';

export type DealScoreCriterion =
  'screen' | 'performance' | 'camera' | 'battery' | 'value';

export interface DealCriteriaBreakdown {
  screen: number | null;
  performance: number | null;
  camera: number | null;
  battery: number | null;
  value: number | null;
}

export type DealCategoryCriteriaBreakdown = Partial<
  Record<string, number | null>
>;

export type ScoredDealRow = {
  slug: string;
  name: string;
  brand: string;
  model: string;
  categorySlug: CanonicalCategorySlug;
  categoryPath: string;
  productHref: string;
  thumbnail: string;
  userScore5: number;
  expertScore10: number | null;
  expertScoreOrigin?: ExpertScoreOrigin | null;
  combinedScore5: number;
  activeScore5: number;
  activeScore10: number;
  authenticReviewCount: number;
  filteredNoiseReviewCount: number;
  minPrice: number;
  maxPrice: number;
  merchantCount: number;
  criteria: DealCriteriaBreakdown;
  rankCriteria: DealCriteriaBreakdown;
  categoryCriteria: DealCategoryCriteriaBreakdown;
  rankCategoryCriteria: DealCategoryCriteriaBreakdown;
  product: MasterProduct;
};

export type RankedDealRow = ScoredDealRow & {
  rank: number;
  currency: 'VND' | 'PCT';
  personaScore5: number;
  spreadSavingsVnd: number;
  costPerStarVnd: number;
};

export const MAX_DEAL_PRODUCTS_SCAN = 5_000;
export const MAX_RADAR_ITEMS_SCAN = 1_000;
export const MAX_DEAL_SLUG_LEN = 160;

const MAX_DEAL_PATH_LEN = 512;
const MAX_DEAL_URL_LEN = 2_048;
const MAX_DEAL_SEARCH_LEN = 120;
const MAX_DEAL_MARKDOWN_CELL_LEN = 180;
const MAX_DEAL_EXPORT_COUNT = 1_000_000_000;
const MAX_DEAL_PERCENT = 1_000;
const MAX_DEAL_COUNT_CEILING = 10_000_000;
const MAX_RADAR_SLUG_LEN = 256;
const MAX_CAMPAIGN_DEALS_SCAN = 20_000;
const MAX_CAMPAIGN_SLUG_LEN = 512;
const MAX_TITLE_INPUT_LEN = 1_024;
const CRITERION_SHOW_WRITERS = 3;
const CRITERION_RANK_WRITERS = 5;

const SAFE_DEAL_SLUG_RE = /^[A-Za-z0-9._-]+$/;
const CONTROL_CHAR_GLOBAL_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CANONICAL_ITEM_SLUG_RE = /^(?=.*[a-zA-Z0-9])[a-zA-Z0-9._-]{1,256}$/;
const UNSAFE_CATALOG_SLUG_RE =
  /^(?:0|null|undefined|nan|none|na|-?infinity|false|true|__proto__|constructor|prototype|to(?:locale)?string|valueof|hasownproperty|isprototypeof|propertyisenumerable|__(?:define|lookup)[gs]etter__)$/;

const VALID_RADAR_VERDICTS: ReadonlySet<string> = new Set([
  'genuine_all_time_low',
  'best_market_deal',
  'inflated_fake_sale',
]);

const DEAL_SCORE_CRITERIA: readonly DealScoreCriterion[] = [
  'screen',
  'performance',
  'camera',
  'battery',
  'value',
];

const DEAL_CRITERION_SCORE_KEYS: Record<DealScoreCriterion, readonly string[]> =
  {
    screen: ['screen', 'display', 'man_hinh', 'design', 'comfort'],
    performance: ['performance', 'hardware', 'hieu_nang', 'connectivity'],
    camera: ['camera', 'audio', 'multimedia', 'sound', 'sensors'],
    battery: ['battery', 'pin', 'endurance'],
    value: ['value', 'price_value', 'dang_tien', 'price'],
  };

/**
 * Lightweight rules-free mirror of canonical category criterion keys used for
 * `combinedScore5` calculation (guarded by parity unit tests against
 * `@repo/shared-data/rules` `getRatingCriteria`).
 */
export const DEAL_CATEGORY_CRITERION_KEYS: Readonly<
  Record<string, readonly string[]>
> = {
  smartphones: [
    'camera',
    'battery',
    'display',
    'performance',
    'design',
    'software',
    'value',
  ],
  tablets: [
    'display',
    'performance',
    'battery',
    'design',
    'software',
    'camera',
    'value',
  ],
  laptops: [
    'performance',
    'battery',
    'display',
    'design',
    'keyboard',
    'connectivity',
    'value',
  ],
  smartwatches: ['health', 'battery', 'design', 'apps', 'display', 'value'],
  earbuds: [
    'sound',
    'anc',
    'comfort',
    'battery',
    'calls',
    'connectivity',
    'value',
  ],
  services: ['service_quality', 'price', 'attitude', 'speed', 'reliability'],
  tvs: [
    'display',
    'sound',
    'gaming',
    'software',
    'design',
    'connectivity',
    'value',
  ],
  'air-conditioners': [
    'cooling',
    'energy_efficiency',
    'noise',
    'ease_of_use',
    'features',
    'value',
  ],
  refrigerators: [
    'cooling',
    'energy_efficiency',
    'capacity',
    'ease_of_use',
    'noise',
    'value',
  ],
  'washing-machines': [
    'wash_quality',
    'energy_efficiency',
    'ease_of_use',
    'noise',
    'durability',
    'value',
  ],
  'air-purifiers': [
    'filtration',
    'noise',
    'filter_cost',
    'features',
    'design',
    'value',
  ],
  'bank-savings': [
    'interest_rate',
    'price',
    'ease_of_use',
    'service_quality',
    'safety',
  ],
  'internet-telecom': [
    'speed',
    'reliability',
    'price',
    'service_quality',
    'ease_of_use',
  ],
  supplements: ['effectiveness', 'ingredients', 'safety', 'tolerance', 'value'],
  cosmetics: [
    'effectiveness',
    'skin_feel',
    'ingredients',
    'tolerance',
    'packaging',
    'value',
  ],
  'mother-baby': ['safety', 'quality', 'ease_of_use', 'comfort', 'value'],
  restaurants: [
    'food_quality',
    'service_attitude',
    'ambiance',
    'hygiene',
    'price',
  ],
  cafes: [
    'food_quality',
    'ambiance',
    'service_attitude',
    'hygiene',
    'location',
    'price',
  ],
  hotels: [
    'cleanliness',
    'room_quality',
    'location',
    'service',
    'features',
    'value',
  ],
  homestays: ['cleanliness', 'room_quality', 'service', 'location', 'value'],
  'dental-clinics': [
    'service_quality',
    'hygiene',
    'service_attitude',
    'speed',
    'location',
    'price',
  ],
  'gyms-fitness': [
    'quality',
    'hygiene',
    'service_attitude',
    'ambiance',
    'location',
    'value',
  ],
  'spas-aesthetics': [
    'service_quality',
    'hygiene',
    'service_attitude',
    'ambiance',
    'speed',
    'price',
  ],
  'english-centers': [
    'service_quality',
    'effectiveness',
    'service_attitude',
    'quality',
    'location',
    'value',
  ],
  'credit-cards': [
    'rewards',
    'price',
    'features',
    'ease_of_use',
    'service_quality',
  ],
  monitors: [
    'color',
    'response_time',
    'brightness',
    'design',
    'connectivity',
    'value',
  ],
  cameras: ['camera', 'performance', 'video', 'design', 'battery', 'value'],
  'vps-hosting': [
    'performance',
    'reliability',
    'price',
    'service_quality',
    'features',
    'ease_of_use',
  ],
  'real-estate-projects': [
    'build_quality',
    'location',
    'legal_progress',
    'amenities',
    'management_ops',
    'value',
  ],
  'real-estate-developers': [
    'legal_track_record',
    'delivery_timeliness',
    'handover_quality',
    'transparency',
    'after_sales',
  ],
  'real-estate-contractors': [
    'structural_quality',
    'schedule_adherence',
    'safety_compliance',
    'finishing_me',
    'warranty',
  ],
  'property-management': [
    'security_hygiene',
    'response_attitude',
    'financial_transparency',
    'maintenance',
    'value',
  ],
  chains: [
    'consistency',
    'quality',
    'service_attitude',
    'value',
    'convenience',
  ],
  banks: [
    'safety',
    'digital_experience',
    'fees_transparency',
    'service_quality',
    'product_ecosystem',
  ],
  'bank-branches': [
    'service_quality',
    'speed',
    'convenience',
    'location',
    'transparency',
  ],
  'hosting-providers': [
    'uptime_reliability',
    'performance',
    'support_quality',
    'pricing_value',
    'security_features',
  ],
  'telecom-providers': [
    'network_speed',
    'coverage_infrastructure',
    'customer_service',
    'pricing_transparency',
    'equipment_ecosystem',
  ],
  'hospitals-clinics': [
    'service_quality',
    'hygiene',
    'speed',
    'service_attitude',
    'transparency',
  ],
  schools: [
    'service_quality',
    'quality',
    'service_attitude',
    'effectiveness',
    'value',
  ],
};

const SAFE_RADAR_HREF_RE = new RegExp(
  `^\\/(${ALL_CANONICAL_CATEGORY_SLUGS.join('|')})\\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,255})(?:\\?v=([a-z0-9][a-z0-9-]{0,40}))?$`,
  'i'
);

const PERSONA_LEAN: Record<
  Exclude<PersonaKey, 'default'>,
  'value' | 'camera' | 'performance' | 'battery'
> = {
  value_hunter: 'value',
  photography: 'camera',
  gaming: 'performance',
  endurance: 'battery',
};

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

function ownEntry(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_OBJECT_KEYS.has(key)) return undefined;
  return readSafeOwnProp(obj, key);
}

function copyOwnPlainRecord(
  value: unknown
): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const out: Record<string, unknown> = {};
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_OBJECT_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(value, key)) continue;
      setOwnProperty(out, key, value[key]);
    } catch {
      // Ignore throwing getters on individual properties.
    }
  }
  return out;
}

function readBoundedOwnStrings(raw: unknown, limit: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const names = Object.getOwnPropertyNames(raw);
  const maxEntries = Math.min(names.length, limit);
  for (let i = 0; i < maxEntries; i += 1) {
    const key = names[i]!;
    if (!/^(?:0|[1-9]\d*)$/.test(key)) continue;
    try {
      const entry = (raw as unknown as Record<string, unknown>)[key];
      if (typeof entry === 'string' && !HAS_LONE_SURROGATE_RE.test(entry)) {
        out.push(entry);
        if (out.length >= limit) break;
      }
    } catch {
      // Ignore throwing index getters.
    }
  }
  return out;
}

function sanitizeScoringText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(CONTROL_CHAR_GLOBAL_RE, '')
    .trim()
    .slice(0, maxLen)
    .replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sanitizeScoringSlug(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  const cleaned = sanitizeScoringText(raw, 256);
  if (
    !cleaned ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(cleaned) ||
    cleaned.endsWith('.') ||
    cleaned.includes('..') ||
    /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function clampScore5(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return normalizeZero(roundScore(Math.min(5.0, value), 2));
}

function toSafePositiveNumber(raw: unknown): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') return 0;
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return 0;
    const cleaned = raw.replace(CONTROL_CHAR_GLOBAL_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return 0;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n > 0 ? normalizeZero(n) : 0;
  }
  return Number.isFinite(raw) && raw > 0 ? normalizeZero(raw) : 0;
}

function toSafeNonNegativeNumber(raw: unknown): number {
  if (typeof raw !== 'number' && typeof raw !== 'string') return NaN;
  if (typeof raw === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(raw)) return NaN;
    const cleaned = raw.replace(CONTROL_CHAR_GLOBAL_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return NaN;
    }
    const n = Number(cleaned);
    return Number.isFinite(n) && n >= 0 ? normalizeZero(n) : NaN;
  }
  return Number.isFinite(raw) && raw >= 0 ? normalizeZero(raw) : NaN;
}

function dealCriteriaForCategory(
  categorySlug: CanonicalCategorySlug
): readonly DealScoreCriterion[] {
  if (categorySlug === 'earbuds') {
    return ['performance', 'camera', 'battery', 'value'];
  }
  if (categorySlug === 'tvs') {
    return ['screen', 'value'];
  }
  if (categorySlug === 'monitors') {
    return ['screen', 'performance', 'value'];
  }
  if (categorySlug === 'cameras') {
    return ['performance', 'camera', 'battery', 'value'];
  }
  if (categorySlug === 'vps-hosting') {
    return ['performance', 'value'];
  }
  if (
    categorySlug === 'air-conditioners' ||
    categorySlug === 'refrigerators' ||
    categorySlug === 'washing-machines' ||
    categorySlug === 'air-purifiers' ||
    categorySlug === 'bank-savings' ||
    categorySlug === 'internet-telecom' ||
    categorySlug === 'supplements' ||
    categorySlug === 'cosmetics' ||
    categorySlug === 'mother-baby' ||
    categorySlug === 'restaurants' ||
    categorySlug === 'cafes' ||
    categorySlug === 'hotels' ||
    categorySlug === 'homestays' ||
    categorySlug === 'dental-clinics' ||
    categorySlug === 'gyms-fitness' ||
    categorySlug === 'spas-aesthetics' ||
    categorySlug === 'english-centers' ||
    categorySlug === 'credit-cards' ||
    categorySlug === 'real-estate-projects' ||
    categorySlug === 'property-management' ||
    categorySlug === 'chains' ||
    categorySlug === 'schools'
  ) {
    return ['value'];
  }
  if (
    categorySlug === 'real-estate-developers' ||
    categorySlug === 'real-estate-contractors' ||
    categorySlug === 'banks' ||
    categorySlug === 'bank-branches' ||
    categorySlug === 'hosting-providers' ||
    categorySlug === 'telecom-providers' ||
    categorySlug === 'hospitals-clinics'
  ) {
    return [];
  }
  return DEAL_SCORE_CRITERIA;
}

function categoryCriterionKeysForSlug(categorySlug: string): readonly string[] {
  const normalized = categorySlug.trim().toLowerCase();
  if (
    normalized &&
    !UNSAFE_OBJECT_KEYS.has(normalized) &&
    Object.hasOwn(DEAL_CATEGORY_CRITERION_KEYS, normalized)
  ) {
    return DEAL_CATEGORY_CRITERION_KEYS[normalized]!;
  }
  return DEAL_CATEGORY_CRITERION_KEYS.smartphones!;
}

function categoryCriterionAliases(
  categorySlug: string,
  key: string
): readonly string[] {
  switch (key) {
    case 'display':
      return categorySlug === 'earbuds' ? [] : ['screen', 'man_hinh'];
    case 'sound':
      return categorySlug === 'earbuds'
        ? ['screen', 'audio', 'multimedia']
        : ['audio', 'multimedia'];
    case 'anc':
      return categorySlug === 'earbuds' ? ['camera'] : [];
    case 'health':
      return categorySlug === 'smartwatches' ? ['sensors'] : [];
    case 'apps':
      return categorySlug === 'smartwatches' ? ['connectivity'] : [];
    case 'performance':
      return ['hardware', 'hieu_nang'];
    case 'battery':
      return ['pin', 'endurance'];
    case 'value':
      return ['price_value', 'dang_tien', 'price'];
    case 'price':
      return ['value', 'price_value', 'dang_tien'];
    default:
      return [];
  }
}

function toSafeProductSnapshot(rawItem: unknown): MasterProduct {
  if (!isPlainRecord(rawItem)) {
    return { slug: '' } as MasterProduct;
  }
  const rawMeta = ownEntry(rawItem, 'metadata');
  const safeMeta = copyOwnPlainRecord(rawMeta);
  if (safeMeta) {
    const metaCategorySlug = ownEntry(rawMeta, 'category_slug');
    if (metaCategorySlug !== undefined) {
      setOwnProperty(safeMeta, 'category_slug', metaCategorySlug);
    }
    const metaCurrency = ownEntry(rawMeta, 'currency');
    if (metaCurrency !== undefined) {
      setOwnProperty(safeMeta, 'currency', metaCurrency);
    }
  }
  const rawSpecs = ownEntry(rawItem, 'specifications');
  let safeSpecs: Record<string, unknown> | undefined;
  if (isPlainRecord(rawSpecs)) {
    safeSpecs = {};
    const specsCategorySlug = ownEntry(rawSpecs, 'category_slug');
    if (specsCategorySlug !== undefined) {
      setOwnProperty(safeSpecs, 'category_slug', specsCategorySlug);
    }
  }
  const rawImages = ownEntry(rawItem, 'images');
  const safeImages = safeIsArray(rawImages)
    ? readBoundedOwnStrings(rawImages, 100)
    : undefined;
  const rawSlug = ownEntry(rawItem, 'slug');
  const rawItemSlug = ownEntry(rawItem, 'item_slug');
  const rawName = ownEntry(rawItem, 'name');
  const rawModel = ownEntry(rawItem, 'model');
  const rawCategoryId = ownEntry(rawItem, 'category_id');
  const rawThumbnail = ownEntry(rawItem, 'thumbnail');
  const rawRatingScore = ownEntry(rawItem, 'rating_score');
  const rawUserRatingWeighted = ownEntry(rawItem, 'user_rating_weighted');
  const rawAverageRating = ownEntry(rawItem, 'average_rating');
  const rawTotalReviews = ownEntry(rawItem, 'total_reviews');
  const rawAuthenticReviews = ownEntry(rawItem, 'authentic_review_count');

  return {
    slug: typeof rawSlug === 'string' ? rawSlug : '',
    ...(typeof rawItemSlug === 'string' ? { item_slug: rawItemSlug } : {}),
    ...(typeof rawName === 'string' ? { name: rawName } : {}),
    ...(typeof rawModel === 'string' ? { model: rawModel } : {}),
    ...(typeof rawCategoryId === 'string'
      ? { category_id: rawCategoryId }
      : {}),
    ...(safeMeta ? { metadata: safeMeta } : {}),
    ...(safeSpecs ? { specifications: safeSpecs } : {}),
    ...(typeof rawThumbnail === 'string' ? { thumbnail: rawThumbnail } : {}),
    ...(safeImages ? { images: safeImages } : {}),
    ...(rawRatingScore !== undefined ? { rating_score: rawRatingScore } : {}),
    ...(rawUserRatingWeighted !== undefined
      ? { user_rating_weighted: rawUserRatingWeighted }
      : {}),
    ...(rawAverageRating !== undefined
      ? { average_rating: rawAverageRating }
      : {}),
    ...(rawTotalReviews !== undefined
      ? { total_reviews: rawTotalReviews }
      : {}),
    ...(rawAuthenticReviews !== undefined
      ? { authentic_review_count: rawAuthenticReviews }
      : {}),
  } as unknown as MasterProduct;
}

function ownStringLocal(record: Record<string, unknown>, key: string): string {
  const raw = ownEntry(record, key);
  if (typeof raw !== 'string') return '';
  return raw
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .slice(0, MAX_DEAL_URL_LEN)
    .replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function catalogRowSlugLocal(row: unknown): string {
  if (!isPlainRecord(row)) return '';
  const itemSlug = ownStringLocal(row, 'item_slug');
  if (itemSlug) return itemSlug;
  return ownStringLocal(row, 'slug');
}

function readCriterionScoreFromStores(
  community: unknown,
  expert: unknown,
  keys: readonly string[],
  minWriters: number,
  expertScale10Only = false
): number | null {
  if (isPlainRecord(community)) {
    for (let i = 0; i < keys.length; i += 1) {
      const entry = ownEntry(community, keys[i]!);
      if (!isPlainRecord(entry)) continue;
      const writers = toSafePositiveNumber(ownEntry(entry, 'writers'));
      const score = toSafePositiveNumber(ownEntry(entry, 'score'));
      if (writers >= minWriters && score > 0 && score <= 5) {
        return score;
      }
    }
  }
  if (isPlainRecord(expert)) {
    for (let i = 0; i < keys.length; i += 1) {
      const v = toSafePositiveNumber(ownEntry(expert, keys[i]!));
      if (v > 0 && v <= 10) {
        return clampScore5(expertScale10Only ? v / 2 : v > 5 ? v / 2 : v);
      }
    }
  }
  return null;
}

function readDealCriterion(
  applies: ReadonlySet<DealScoreCriterion>,
  community: unknown,
  expert: unknown,
  isAutomatedOnly: boolean,
  categorySlug: CanonicalCategorySlug,
  criterion: DealScoreCriterion,
  minWriters: number
): number | null {
  if (!applies.has(criterion)) return null;
  const effectiveExpert =
    isAutomatedOnly &&
    isSubjectiveAutomatedBenchmarkCriterion(categorySlug, criterion)
      ? undefined
      : expert;
  return readCriterionScoreFromStores(
    community,
    effectiveExpert,
    DEAL_CRITERION_SCORE_KEYS[criterion],
    minWriters,
    isAutomatedOnly
  );
}

function computeDealCriteriaScores(
  safeItem: Record<string, unknown>,
  categorySlug: CanonicalCategorySlug,
  minWriters: number
): DealCriteriaBreakdown {
  const community = ownEntry(safeItem, 'criteria_scores');
  const isAutomatedOnly = isRecordAutomatedBenchmarkOnly(safeItem);
  const expert = filterExpertCriteriaScoresForOrigin(
    ownEntry(safeItem, 'expert_criteria_scores'),
    categorySlug,
    isAutomatedOnly
  );
  const applies = new Set<DealScoreCriterion>(
    dealCriteriaForCategory(categorySlug)
  );
  return {
    screen: readDealCriterion(
      applies,
      community,
      expert,
      isAutomatedOnly,
      categorySlug,
      'screen',
      minWriters
    ),
    performance: readDealCriterion(
      applies,
      community,
      expert,
      isAutomatedOnly,
      categorySlug,
      'performance',
      minWriters
    ),
    camera: readDealCriterion(
      applies,
      community,
      expert,
      isAutomatedOnly,
      categorySlug,
      'camera',
      minWriters
    ),
    battery: readDealCriterion(
      applies,
      community,
      expert,
      isAutomatedOnly,
      categorySlug,
      'battery',
      minWriters
    ),
    value: readDealCriterion(
      applies,
      community,
      expert,
      isAutomatedOnly,
      categorySlug,
      'value',
      minWriters
    ),
  };
}

function computeDealCategoryCriteriaScores(
  safeItem: Record<string, unknown>,
  categorySlug: CanonicalCategorySlug,
  minWriters: number
): DealCategoryCriteriaBreakdown {
  const community = ownEntry(safeItem, 'criteria_scores');
  const isAutomatedOnly = isRecordAutomatedBenchmarkOnly(safeItem);
  const expert = filterExpertCriteriaScoresForOrigin(
    ownEntry(safeItem, 'expert_criteria_scores'),
    categorySlug,
    isAutomatedOnly
  );
  const out: DealCategoryCriteriaBreakdown = {};
  const keys = categoryCriterionKeysForSlug(categorySlug);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const lookupKeys = [key, ...categoryCriterionAliases(categorySlug, key)];
    const effectiveExpert =
      isAutomatedOnly &&
      isSubjectiveAutomatedBenchmarkCriterion(categorySlug, key)
        ? undefined
        : expert;
    setOwnProperty(
      out,
      key,
      readCriterionScoreFromStores(
        community,
        effectiveExpert,
        lookupKeys,
        minWriters,
        isAutomatedOnly
      )
    );
  }
  return out;
}

/**
 * Lightweight, rules-free client scoring for `/deals` slim rows, maintaining
 * exact parity with `scoreMasterProductForLeaderboard(item, 'combined')`.
 */
export function scoreDealRow(item: MasterProduct): ScoredDealRow {
  const safeItem = (isPlainRecord(item) ? item : {}) as MasterProduct;
  const safeRecord = safeItem as unknown as Record<string, unknown>;
  const snapshot = toSafeProductSnapshot(safeItem);
  const categorySlug = getMasterProductCategorySlug(snapshot);
  const categoryPath = getCategoryRouteHref(categorySlug);
  const productHref = getMasterProductHref({
    ...snapshot,
    slug: catalogRowSlugLocal(snapshot),
  });
  const rawThumbnail = resolveProductImageUrl({
    slug: snapshot.slug,
    name: snapshot.name,
    model: snapshot.model,
    category_id: snapshot.category_id,
    metadata: snapshot.metadata,
    thumbnail: snapshot.thumbnail,
    images: snapshot.images,
  });
  const thumbnail =
    typeof rawThumbnail === 'string' &&
    rawThumbnail &&
    !HAS_LONE_SURROGATE_RE.test(rawThumbnail)
      ? rawThumbnail
      : '';

  const rawAuthentic = toSafeNonNegativeNumber(
    ownEntry(safeRecord, 'authentic_review_count')
  );
  const rawTotal = toSafePositiveNumber(ownEntry(safeRecord, 'total_reviews'));
  const safeTotal =
    rawTotal > 0 ? Math.min(Math.floor(rawTotal), MAX_DEAL_COUNT_CEILING) : 0;
  const authenticReviewCount =
    Number.isFinite(rawAuthentic) && rawAuthentic >= 0
      ? Math.min(Math.floor(rawAuthentic), MAX_DEAL_COUNT_CEILING)
      : safeTotal;

  const rawUserScore5 = resolveCompareEffectiveUserRating(snapshot);
  const hasRateRating =
    authenticReviewCount > 0 ||
    resolveStoredRatingScore(snapshot) > 0 ||
    normalizeCompareFiveStarRating(
      ownEntry(safeRecord, 'user_rating_weighted') as
        number | string | null | undefined
    ) > 0;
  const userScore5 =
    typeof rawUserScore5 === 'number' &&
    Number.isFinite(rawUserScore5) &&
    rawUserScore5 > 0 &&
    hasRateRating
      ? normalizeZero(rawUserScore5)
      : 0;

  const rawExpert = toSafePositiveNumber(ownEntry(safeRecord, 'expert_rating'));
  const expertScore10: number | null =
    Number.isFinite(rawExpert) && rawExpert > 0 && rawExpert <= 10
      ? normalizeZero(
          roundScore(Math.min(10, rawExpert > 5 ? rawExpert : rawExpert * 2), 1)
        )
      : null;
  const expertScore5: number | null =
    expertScore10 != null
      ? normalizeZero(roundScore(expertScore10 / 2, 2))
      : null;
  const expertScoreOrigin: ExpertScoreOrigin | null =
    expertScore10 != null ? readExpertScoreOrigin(safeRecord) : null;

  const criteria = computeDealCriteriaScores(
    safeRecord,
    categorySlug,
    CRITERION_SHOW_WRITERS
  );
  const rankCriteria = computeDealCriteriaScores(
    safeRecord,
    categorySlug,
    CRITERION_RANK_WRITERS
  );
  const categoryCriteria = computeDealCategoryCriteriaScores(
    safeRecord,
    categorySlug,
    CRITERION_SHOW_WRITERS
  );
  const rankCategoryCriteria = computeDealCategoryCriteriaScores(
    safeRecord,
    categorySlug,
    CRITERION_RANK_WRITERS
  );

  const categoryKeys = categoryCriterionKeysForSlug(categorySlug);
  let criteriaSum = 0;
  let criteriaCount = 0;
  for (let i = 0; i < categoryKeys.length; i += 1) {
    const v = ownEntry(rankCategoryCriteria, categoryKeys[i]!);
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      criteriaSum += v;
      criteriaCount += 1;
    }
  }
  const criteriaAvg = criteriaCount > 0 ? criteriaSum / criteriaCount : 0;

  let combinedScore5 = 0;
  if (userScore5 > 0 && expertScore5 != null) {
    combinedScore5 =
      criteriaAvg > 0
        ? clampScore5(
            userScore5 * 0.45 + expertScore5 * 0.35 + criteriaAvg * 0.2
          )
        : clampScore5(userScore5 * 0.6 + expertScore5 * 0.4);
  } else if (userScore5 > 0) {
    combinedScore5 =
      criteriaAvg > 0
        ? clampScore5(userScore5 * 0.8 + criteriaAvg * 0.2)
        : userScore5;
  } else if (expertScore5 != null) {
    combinedScore5 =
      criteriaAvg > 0
        ? clampScore5(expertScore5 * 0.8 + criteriaAvg * 0.2)
        : expertScore5;
  } else if (criteriaAvg > 0) {
    combinedScore5 = clampScore5(criteriaAvg);
  }

  const activeScore5 = userScore5;

  const itemCurrency = safeResolveDealCurrency(categorySlug, snapshot.metadata);
  const rawMinPrice = toSafePositiveNumber(ownEntry(safeRecord, 'min_price'));
  const sanitizedMinPrice =
    rawMinPrice > 0 && rawMinPrice <= MAX_VALID_VND_PRICE
      ? sanitizeCurrencyPriceValue(rawMinPrice, itemCurrency)
      : 0;
  const minPrice =
    sanitizedMinPrice > 0 && sanitizedMinPrice <= MAX_VALID_VND_PRICE
      ? sanitizedMinPrice
      : 0;
  const rawMaxPrice = toSafePositiveNumber(ownEntry(safeRecord, 'max_price'));
  const sanitizedMaxPrice =
    rawMaxPrice > 0 && rawMaxPrice <= MAX_VALID_VND_PRICE
      ? sanitizeCurrencyPriceValue(rawMaxPrice, itemCurrency)
      : 0;
  const maxPrice =
    sanitizedMaxPrice > 0 && sanitizedMaxPrice <= MAX_VALID_VND_PRICE
      ? Math.max(minPrice, sanitizedMaxPrice)
      : minPrice;
  const rawMerchantCount = toSafePositiveNumber(
    ownEntry(safeRecord, 'merchant_count')
  );
  const merchantCount =
    rawMerchantCount > 0
      ? Math.min(Math.floor(rawMerchantCount), MAX_DEAL_COUNT_CEILING)
      : 0;

  return {
    slug: sanitizeScoringSlug(ownEntry(safeRecord, 'slug')),
    name: sanitizeScoringText(ownEntry(safeRecord, 'name'), 300),
    brand: sanitizeScoringText(ownEntry(safeRecord, 'brand'), 128),
    model: sanitizeScoringText(ownEntry(safeRecord, 'model'), 256),
    categorySlug,
    categoryPath,
    productHref,
    thumbnail,
    userScore5,
    expertScore10,
    ...(expertScoreOrigin ? { expertScoreOrigin } : {}),
    combinedScore5: normalizeZero(combinedScore5),
    activeScore5: normalizeZero(activeScore5),
    activeScore10: normalizeZero(
      roundScore(displayedScore5(activeScore5) * 2, 1)
    ),
    authenticReviewCount: normalizeZero(authenticReviewCount),
    filteredNoiseReviewCount: 0,
    minPrice: normalizeZero(minPrice),
    maxPrice: normalizeZero(maxPrice),
    merchantCount: normalizeZero(merchantCount),
    criteria,
    rankCriteria,
    categoryCriteria,
    rankCategoryCriteria,
    product: safeItem,
  };
}

function normalizeCurrencySafe(raw: unknown): 'VND' | 'PCT' {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) {
    return 'VND';
  }
  return normalizePriceCurrency(raw);
}

function validPosAmount(v: unknown, currency?: string | null): number | null {
  const cleaned =
    typeof v === 'string' ? v.replace(CONTROL_CHAR_GLOBAL_RE, '').trim() : v;
  if (typeof cleaned === 'string' && cleaned.length > 32) return null;
  const n = parseSafeDecimalNumber(cleaned);
  if (n == null || n <= 0 || n > MAX_VALID_VND_PRICE) return null;
  const r = normalizeZero(
    sanitizeCurrencyPriceValue(n, normalizeCurrencySafe(currency))
  );
  return r > 0 && r <= MAX_VALID_VND_PRICE ? r : null;
}

function readSafeSignalCurrency(
  obj: Record<string, unknown> | null | undefined
): string | undefined {
  if (!obj) return undefined;
  const rawCurrency = ownEntry(obj, 'currency');
  return typeof rawCurrency === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(rawCurrency)
    ? rawCurrency
    : undefined;
}

/**
 * Seasonal sale campaign filter predicate for `/deals` (`DealFinderWorkspace`),
 * rules-free parity with `omnibus-price-audit.ts`.
 */
export function matchesSeasonalSaleFilter(
  signal: RadarSignal | null | undefined,
  mode: SeasonalSaleFilterMode
): boolean {
  if (mode === 'all') return true;
  if (!isPlainRecord(signal)) return false;
  const rawGenuineDeal = ownEntry(signal, 'genuineDeal');
  const genuineDeal = isPlainRecord(rawGenuineDeal) ? rawGenuineDeal : null;
  const rawFakeSaleTrap = ownEntry(signal, 'fakeSaleTrap');
  const fakeSaleTrap = isPlainRecord(rawFakeSaleTrap) ? rawFakeSaleTrap : null;
  const rawPriceSpread = ownEntry(signal, 'priceSpread');
  const priceSpread = isPlainRecord(rawPriceSpread) ? rawPriceSpread : null;
  const signalCurrency =
    readSafeSignalCurrency(signal) ??
    readSafeSignalCurrency(genuineDeal) ??
    readSafeSignalCurrency(fakeSaleTrap) ??
    readSafeSignalCurrency(priceSpread);
  if (mode === 'genuine_sale_drops') {
    const savingsPct = ownEntry(signal, 'savingsPct');
    return Boolean(
      genuineDeal &&
      typeof savingsPct === 'number' &&
      Number.isFinite(savingsPct) &&
      savingsPct > 0 &&
      validPosAmount(ownEntry(genuineDeal, 'priceCurrent'), signalCurrency) !=
        null &&
      validPosAmount(
        ownEntry(genuineDeal, 'savingsVsMedianVnd'),
        signalCurrency
      ) != null
    );
  }
  if (mode === 'inflated_presale_warnings') {
    const fakeMarkupPct = ownEntry(signal, 'fakeMarkupPct');
    const cur = fakeSaleTrap
      ? validPosAmount(ownEntry(fakeSaleTrap, 'priceCurrent'), signalCurrency)
      : null;
    const orig = fakeSaleTrap
      ? validPosAmount(ownEntry(fakeSaleTrap, 'priceOriginal'), signalCurrency)
      : null;
    return Boolean(
      typeof fakeMarkupPct === 'number' &&
      Number.isFinite(fakeMarkupPct) &&
      fakeMarkupPct > 0 &&
      cur != null &&
      orig != null &&
      orig > cur
    );
  }
  return true;
}

export function countSeasonalSaleCampaignDeals<T extends { slug: string }>(
  deals: readonly T[],
  getSignal: (slug: string) => RadarSignal | null | undefined
): {
  genuineSaleCount: number;
  inflatedWarningCount: number;
} {
  if (typeof getSignal !== 'function') {
    return { genuineSaleCount: 0, inflatedWarningCount: 0 };
  }
  let genuineSaleCount = 0;
  let inflatedWarningCount = 0;
  forEachOwnArrayEntry(deals, MAX_CAMPAIGN_DEALS_SCAN, (d) => {
    if (!isPlainRecord(d)) return;
    const slug = ownEntry(d, 'slug');
    if (
      typeof slug !== 'string' ||
      slug.length > MAX_CAMPAIGN_SLUG_LEN ||
      HAS_LONE_SURROGATE_RE.test(slug)
    ) {
      return;
    }
    let sig: RadarSignal | null | undefined;
    try {
      sig = getSignal(slug);
    } catch {
      return;
    }
    if (matchesSeasonalSaleFilter(sig, 'genuine_sale_drops')) {
      genuineSaleCount += 1;
    }
    if (matchesSeasonalSaleFilter(sig, 'inflated_presale_warnings')) {
      inflatedWarningCount += 1;
    }
  });
  return { genuineSaleCount, inflatedWarningCount };
}

function isSentinelVariant(key: string | null): boolean {
  return key === 'unknown' || key === 'standard' || key === 'default';
}

function normalizeRadarSlug(raw: unknown): string {
  if (typeof raw !== 'string' || HAS_LONE_SURROGATE_RE.test(raw)) return '';
  const cleaned = raw
    .replace(CONTROL_CHAR_GLOBAL_RE, '')
    .trim()
    .slice(0, MAX_RADAR_SLUG_LEN);
  if (
    !cleaned ||
    UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase()) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/.test(cleaned) ||
    cleaned.endsWith('.') ||
    cleaned.includes('..') ||
    /^(?:0+|null|undefined|nan|infinity|-infinity|true|false)$/i.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

function isSafeCanonicalItemSlug(slug: string): boolean {
  const lower = slug.toLowerCase();
  return (
    Boolean(slug) &&
    CANONICAL_ITEM_SLUG_RE.test(slug) &&
    !/^0+$/.test(slug) &&
    !slug.startsWith('.') &&
    !slug.endsWith('.') &&
    !slug.includes('..') &&
    (!slug.includes('.') || /^[a-zA-Z0-9]/.test(slug)) &&
    !(slug in Object.prototype) &&
    !UNSAFE_CATALOG_SLUG_RE.test(lower) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, slug) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, lower)
  );
}

function resolveCanonicalItemHrefLocal(input: {
  slug: string;
  categorySlug?: string | null;
  itemSlug?: string | null;
  itemCategorySlug?: string | null;
  variantKey?: string | null;
  variantCount?: number | null;
}): string {
  const stripAndTrim = (v: unknown) =>
    typeof v === 'string' ? v.replace(CONTROL_CHAR_GLOBAL_RE, '').trim() : '';
  const rawItemCategory = stripAndTrim(input.itemCategorySlug).toLowerCase();
  const rawCategory = stripAndTrim(input.categorySlug).toLowerCase();
  const categorySlug: CanonicalCategorySlug = isCanonicalCategorySlug(
    rawItemCategory
  )
    ? rawItemCategory
    : isCanonicalCategorySlug(rawCategory)
      ? rawCategory
      : 'smartphones';
  const rawSlug = stripAndTrim(input.slug);
  const safeFallbackSlug = isSafeCanonicalItemSlug(rawSlug) ? rawSlug : '';
  const rawItemSlug = stripAndTrim(input.itemSlug);
  const safeItemSlug = isSafeCanonicalItemSlug(rawItemSlug) ? rawItemSlug : '';
  const targetSlug = safeItemSlug || safeFallbackSlug;

  const rawVariantKey = cleanVariantKey(input.variantKey);
  const hasExplicitVariantCount =
    typeof input.variantCount === 'number' &&
    Number.isFinite(input.variantCount);
  const isMultiVariant = hasExplicitVariantCount
    ? (input.variantCount as number) > 1
    : Boolean(
        safeItemSlug &&
        safeFallbackSlug &&
        safeItemSlug.toLowerCase() !== safeFallbackSlug.toLowerCase() &&
        rawVariantKey &&
        rawVariantKey !== 'standard' &&
        rawVariantKey !== 'default'
      );

  const variantKey =
    safeItemSlug &&
    isMultiVariant &&
    rawVariantKey &&
    rawVariantKey !== 'unknown'
      ? rawVariantKey
      : null;

  const baseHref = targetSlug
    ? `/${categorySlug}/${encodeURIComponent(targetSlug)}`
    : `/${categorySlug}`;

  return variantKey
    ? `${baseHref}?v=${encodeURIComponent(variantKey)}`
    : baseHref;
}

function isPlainObjectOrPlainProto(
  value: unknown
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype) return true;
  return (
    Object.getPrototypeOf(proto) === Object.prototype &&
    !Object.hasOwn(proto, 'constructor')
  );
}

/**
 * Rules-free mirror of `resolveRadarProductHref` from `deal-radar.ts`.
 */
export function resolveRadarProductHref(
  entry:
    | {
        readonly productSlug?: string | null;
        readonly categorySlug?: string | null;
        readonly productHref?: string | null;
        readonly itemSlug?: string | null;
        readonly variantKey?: string | null;
      }
    | null
    | undefined
): string {
  if (!isPlainObjectOrPlainProto(entry)) return '/deals';
  const ownProductHref = ownEntry(entry, 'productHref');
  const rawHref =
    typeof ownProductHref === 'string' &&
    !HAS_LONE_SURROGATE_RE.test(ownProductHref) &&
    !/[\s\p{Cc}\\]/u.test(ownProductHref) &&
    !ownProductHref.includes('..') &&
    !/%2e%2e|%5c/i.test(ownProductHref)
      ? ownProductHref.trim()
      : '';
  const match = rawHref ? SAFE_RADAR_HREF_RE.exec(rawHref) : null;
  const hrefCategory = match?.[1]?.toLowerCase() ?? null;
  const hrefSlug = match?.[2] ? normalizeRadarSlug(match[2]) : '';
  const hrefVariant = match?.[3] ? cleanVariantKey(match[3]) : null;

  const ownItemSlug = ownEntry(entry, 'itemSlug');
  const ownVariantKey = ownEntry(entry, 'variantKey');
  const ownProductSlug = ownEntry(entry, 'productSlug');
  const ownCategorySlug = ownEntry(entry, 'categorySlug');
  const safeCategorySlug =
    (typeof ownCategorySlug === 'string' &&
      !HAS_LONE_SURROGATE_RE.test(ownCategorySlug)) ||
    ownCategorySlug === null
      ? ownCategorySlug
      : undefined;

  const cleanItemSlug = normalizeRadarSlug(ownItemSlug);
  const safeVariantKeyInput =
    typeof ownVariantKey === 'string' &&
    HAS_LONE_SURROGATE_RE.test(ownVariantKey)
      ? undefined
      : ownVariantKey;
  const cleanVariant = cleanVariantKey(safeVariantKeyInput);
  const rawEffectiveVariant =
    ownVariantKey === null ? null : (cleanVariant ?? hrefVariant);
  const effectiveVariant =
    rawEffectiveVariant && !isSentinelVariant(rawEffectiveVariant)
      ? rawEffectiveVariant
      : null;

  if (cleanItemSlug) {
    if (
      hrefCategory &&
      hrefSlug &&
      hrefSlug.toLowerCase() === cleanItemSlug.toLowerCase() &&
      hrefVariant === effectiveVariant
    ) {
      return `/${hrefCategory}/${hrefSlug}${hrefVariant ? `?v=${encodeURIComponent(hrefVariant)}` : ''}`;
    }
    return resolveCanonicalItemHrefLocal({
      slug: normalizeRadarSlug(ownProductSlug) || hrefSlug,
      categorySlug: safeCategorySlug ?? hrefCategory,
      itemSlug: cleanItemSlug,
      itemCategorySlug: hrefCategory,
      variantKey: effectiveVariant,
      variantCount: ownVariantKey === null || !effectiveVariant ? 1 : 2,
    });
  }

  if (hrefCategory && hrefSlug) {
    return `/${hrefCategory}/${hrefSlug}${hrefVariant ? `?v=${encodeURIComponent(hrefVariant)}` : ''}`;
  }

  return resolveCanonicalItemHrefLocal({
    slug: normalizeRadarSlug(ownProductSlug),
    categorySlug: safeCategorySlug,
  });
}

/**
 * Rules-free mirror of `localizedDealProductName` from `product-display-title.ts`.
 */
export function localizedDealProductName(
  deal: {
    readonly productName: string;
    readonly displayNames?: Partial<Record<FormatLocale, string>>;
  },
  locale?: string | null
): string {
  if (!isPlainRecord(deal)) return '';
  const loc = toFormatLocale(locale);
  const rawDisplayNames = ownEntry(deal, 'displayNames');
  const displayNames = isPlainRecord(rawDisplayNames) ? rawDisplayNames : null;
  const localized = displayNames ? ownEntry(displayNames, loc) : undefined;
  const safeLocalized =
    typeof localized === 'string'
      ? sanitizeScoringText(localized, MAX_TITLE_INPUT_LEN)
      : '';
  const rawFallback = ownEntry(deal, 'productName');
  const fallback =
    typeof rawFallback === 'string'
      ? sanitizeScoringText(rawFallback, MAX_TITLE_INPUT_LEN)
      : '';
  return safeLocalized || fallback;
}

export function isNonRetailDealEntity(
  categorySlug: unknown,
  entityType?: unknown
): boolean {
  return (
    entityType === 'place' ||
    entityType === 'organization' ||
    isPlaceCategorySlug(categorySlug) ||
    isOrganizationCategorySlug(categorySlug)
  );
}

export function safeResolveDealCurrency(
  categorySlug: CanonicalCategorySlug,
  metadata?: unknown
): 'VND' | 'PCT' {
  try {
    return resolveListingPriceCurrency({
      categorySlug,
      metadata: isPlainRecord(metadata) ? metadata : undefined,
    });
  } catch {
    return 'VND';
  }
}

export function sanitizeDealFinderCurrency(
  value: unknown
): 'VND' | 'PCT' | undefined {
  return value === 'VND' || value === 'PCT' ? value : undefined;
}

export function sanitizeDealFinderSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(value) || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_DEAL_SLUG_LEN ||
    trimmed === '.' ||
    trimmed === '..' ||
    UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase()) ||
    !SAFE_DEAL_SLUG_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function sanitizeDealFinderCategorySlug(
  value: unknown
): CanonicalCategorySlug | null {
  if (typeof value !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(value) || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  if (!isCanonicalCategorySlug(value) || isNonRetailDealEntity(value)) {
    return null;
  }
  return value;
}

export function sanitizeDealFinderPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(value) || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_DEAL_PATH_LEN ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\')
  ) {
    return null;
  }
  const pathname = trimmed.split(/[?#]/, 1)[0] ?? '';
  const segments = pathname.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) {
    return null;
  }
  return trimmed;
}

export function sanitizeDealFinderExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(value) || HAS_LONE_SURROGATE_RE.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_DEAL_URL_LEN) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeDealFinderExportFilename(
  value: unknown,
  fallback = 'all'
): string {
  const raw = sanitizeInlineText(value, 64, false)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-');
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) === 45) start += 1;
  while (end > start && raw.charCodeAt(end - 1) === 45) end -= 1;
  const cleaned = raw.slice(start, end);
  return cleaned || fallback;
}

export function sanitizeDealFinderCount(
  value: unknown,
  max = MAX_DEAL_EXPORT_COUNT
): number {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null || parsed <= 0) return 0;
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max > 0
      ? Math.floor(max)
      : MAX_DEAL_EXPORT_COUNT;
  return Math.min(safeMax, normalizeZero(Math.round(parsed)));
}

export function sanitizeDealFinderPercent(
  value: unknown,
  max = MAX_DEAL_PERCENT
): number {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null || parsed <= 0) return 0;
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max > 0
      ? max
      : MAX_DEAL_PERCENT;
  return Math.min(safeMax, normalizeZero(parsed));
}

export function sanitizeDealFinderScore5(value: unknown): number {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null || parsed <= 0) return 0;
  return Math.min(5, normalizeZero(parsed));
}

export function sanitizeDealFinderExpertScore(value: unknown): number | null {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed == null || parsed <= 0 || parsed > 10) return null;
  return normalizeZero(parsed);
}

export function sanitizeDealRadarPriceVnd(
  value: unknown,
  currency?: string | null
): number | null {
  const raw = parseSafeDecimalNumber(value);
  if (raw == null || raw <= 0 || raw > MAX_VALID_VND_PRICE) return null;
  const sanitized = sanitizeCurrencyPriceValue(raw, currency);
  return Number.isFinite(sanitized) &&
    sanitized > 0 &&
    sanitized <= MAX_VALID_VND_PRICE
    ? normalizeZero(sanitized)
    : null;
}

export function resolveClaimedOriginalPriceVnd(
  priceOriginal: unknown,
  priceCurrent: unknown,
  currency?: string | null
): number | null {
  const safeCurrent = sanitizeDealRadarPriceVnd(priceCurrent, currency);
  const safeOriginal = sanitizeDealRadarPriceVnd(priceOriginal, currency);
  if (safeCurrent == null || safeOriginal == null) return null;
  return safeOriginal > safeCurrent ? safeOriginal : null;
}

export function formatDealRadarPriceVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const safe = sanitizeDealRadarPriceVnd(value, currency);
  if (safe == null) return '-';
  return hasListingUnitSuffix(currency, categorySlug)
    ? formatListingPrice(safe, currency ?? 'VND', locale, { categorySlug })
    : formatPriceVnd(safe, locale);
}

export function sanitizeDealFinderBudgetVnd(value: unknown): number {
  const num = parseSafeDecimalNumber(value);
  if (num == null || num <= 0) return MAX_VALID_VND_PRICE;
  const rounded = normalizeZero(Math.round(num));
  if (rounded <= 0) return MAX_VALID_VND_PRICE;
  return Math.min(MAX_VALID_VND_PRICE, rounded);
}

export function sanitizeDealFinderSearchQuery(value: unknown): string {
  if (typeof value !== 'string') return '';
  return sanitizeInlineText(value, MAX_DEAL_SEARCH_LEN, true).toLowerCase();
}

export function sanitizeDealFinderMarkdownCell(value: unknown): string {
  if (typeof value !== 'string') return '-';
  const cleaned = sanitizeInlineText(value, MAX_DEAL_MARKDOWN_CELL_LEN, true)
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  const safe = sliceUtf16Safe(cleaned, MAX_DEAL_MARKDOWN_CELL_LEN).trim();
  return safe || '-';
}

export function sanitizeDealFinderCsvText(
  value: unknown,
  maxLen = 200
): string {
  return sanitizeInlineText(value, maxLen, true);
}

export function formatDealPersonaScore(
  personaScore5: number,
  persona: PersonaKey
): string | null {
  const safe = sanitizeDealFinderScore5(personaScore5);
  if (!(safe > 0)) return null;
  return formatScoreFixed(safe, persona === 'default' ? 1 : 2);
}

function sanitizeDisplayNamesRecord(
  raw: unknown
): CrossPlatformDealRadarItem['displayNames'] | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const vi = sanitizeInlineText(readSafeOwnProp(raw, 'vi'), 180, true);
  const en = sanitizeInlineText(readSafeOwnProp(raw, 'en'), 180, true);
  if (!vi && !en) return undefined;
  return {
    vi: vi || en,
    en: en || vi,
  };
}

export function sanitizeRadarDealItem(
  entry: unknown,
  categoryFilter: CanonicalCategorySlug | 'all' = 'all'
): CrossPlatformDealRadarItem | null {
  if (!isPlainRecord(entry)) return null;
  const safeCategory = sanitizeDealFinderCategorySlug(
    readSafeOwnProp(entry, 'categorySlug')
  );
  if (!safeCategory) return null;
  if (categoryFilter !== 'all' && safeCategory !== categoryFilter) {
    return null;
  }
  const itemCurrency =
    sanitizeDealFinderCurrency(readSafeOwnProp(entry, 'currency')) ??
    safeResolveDealCurrency(safeCategory);
  const safeCurrent = sanitizeDealRadarPriceVnd(
    readSafeOwnProp(entry, 'priceCurrent'),
    itemCurrency
  );
  if (safeCurrent == null) return null;
  const safeOriginal = resolveClaimedOriginalPriceVnd(
    readSafeOwnProp(entry, 'priceOriginal'),
    safeCurrent,
    itemCurrency
  );
  const rawVerdict = readSafeOwnProp(entry, 'verdict');
  const verdict = (
    typeof rawVerdict === 'string' && VALID_RADAR_VERDICTS.has(rawVerdict)
      ? rawVerdict
      : 'best_market_deal'
  ) as CrossPlatformDealRadarItem['verdict'];
  const productSlug =
    sanitizeDealFinderSlug(readSafeOwnProp(entry, 'productSlug')) ??
    sanitizeInlineText(
      readSafeOwnProp(entry, 'productSlug'),
      MAX_DEAL_SLUG_LEN,
      false
    );
  const rawId = readSafeOwnProp(entry, 'id');
  const id =
    sanitizeDealFinderSlug(rawId) ??
    sanitizeInlineText(rawId, MAX_DEAL_SLUG_LEN, false);
  const rawItemSlug = readSafeOwnProp(entry, 'itemSlug');
  const itemSlug = sanitizeDealFinderSlug(rawItemSlug) ?? undefined;
  const rawVariantKey = readSafeOwnProp(entry, 'variantKey');
  const variantKey =
    typeof rawVariantKey === 'string'
      ? sanitizeInlineText(rawVariantKey, 120, false) || null
      : rawVariantKey === null
        ? null
        : undefined;
  const displayNames = sanitizeDisplayNamesRecord(
    readSafeOwnProp(entry, 'displayNames')
  );
  const rawRisk = parseSafeDecimalNumber(
    readSafeOwnProp(entry, 'merchantRiskScore')
  );
  const merchantRiskScore =
    rawRisk != null && rawRisk >= 0 && rawRisk <= 100
      ? normalizeZero(rawRisk)
      : null;

  return {
    id: id || productSlug || 'deal',
    verdict,
    verdictBadgeVi: sanitizeInlineText(
      readSafeOwnProp(entry, 'verdictBadgeVi'),
      120,
      true
    ),
    productSlug,
    ...(itemSlug !== undefined ? { itemSlug } : {}),
    ...(variantKey !== undefined ? { variantKey } : {}),
    productName: sanitizeInlineText(
      readSafeOwnProp(entry, 'productName'),
      200,
      true
    ),
    ...(displayNames !== undefined ? { displayNames } : {}),
    brand: sanitizeInlineText(readSafeOwnProp(entry, 'brand'), 120, true),
    categorySlug: safeCategory,
    productHref: (() => {
      const rawHref = readSafeOwnProp(entry, 'productHref');
      const sanitized = sanitizeDealFinderPath(rawHref);
      if (sanitized !== null) return sanitized;
      if (rawHref === undefined) {
        const derived = resolveRadarProductHref({
          productSlug,
          itemSlug,
          variantKey,
          categorySlug: safeCategory,
        });
        return derived && derived !== '/deals' ? derived : '';
      }
      return '';
    })(),
    imageUrl:
      sanitizeDealFinderExternalUrl(readSafeOwnProp(entry, 'imageUrl')) ??
      sanitizeDealFinderPath(readSafeOwnProp(entry, 'imageUrl')) ??
      null,
    platform: sanitizeInlineText(readSafeOwnProp(entry, 'platform'), 64, true),
    merchantId:
      sanitizeDealFinderSlug(readSafeOwnProp(entry, 'merchantId')) ??
      sanitizeInlineText(readSafeOwnProp(entry, 'merchantId'), 120, false),
    merchantName: sanitizeInlineText(
      readSafeOwnProp(entry, 'merchantName'),
      160,
      true
    ),
    isOfficialMall: readSafeOwnProp(entry, 'isOfficialMall') === true,
    merchantRiskScore,
    offerUrl:
      sanitizeDealFinderExternalUrl(readSafeOwnProp(entry, 'offerUrl')) ?? '',
    currency: itemCurrency,
    priceCurrent: safeCurrent,
    priceOriginal: safeOriginal,
    marketMedianPrice:
      sanitizeDealRadarPriceVnd(
        readSafeOwnProp(entry, 'marketMedianPrice'),
        itemCurrency
      ) ?? 0,
    marketMinPrice:
      sanitizeDealRadarPriceVnd(
        readSafeOwnProp(entry, 'marketMinPrice'),
        itemCurrency
      ) ?? 0,
    marketMaxPrice:
      sanitizeDealRadarPriceVnd(
        readSafeOwnProp(entry, 'marketMaxPrice'),
        itemCurrency
      ) ?? 0,
    savingsVsMedianVnd:
      sanitizeDealRadarPriceVnd(
        readSafeOwnProp(entry, 'savingsVsMedianVnd'),
        itemCurrency
      ) ?? 0,
    savingsVsMedianPct: sanitizeDealFinderPercent(
      readSafeOwnProp(entry, 'savingsVsMedianPct')
    ),
    marketOfferCount: sanitizeDealFinderCount(
      readSafeOwnProp(entry, 'marketOfferCount')
    ),
    claimedDiscountPct: sanitizeDealFinderPercent(
      readSafeOwnProp(entry, 'claimedDiscountPct')
    ),
    fakeMarkupPct: sanitizeDealFinderPercent(
      readSafeOwnProp(entry, 'fakeMarkupPct')
    ),
    jreviewsScore10: sanitizeDealFinderExpertScore(
      readSafeOwnProp(entry, 'jreviewsScore10')
    ),
    explanationVi: sanitizeInlineText(
      readSafeOwnProp(entry, 'explanationVi'),
      320,
      true
    ),
  };
}

export function sanitizeRadarSpreadItem(
  entry: unknown,
  categoryFilter: CanonicalCategorySlug | 'all' = 'all'
): CrossPlatformPriceSpreadItem | null {
  if (!isPlainRecord(entry)) return null;
  const safeCategory = sanitizeDealFinderCategorySlug(
    readSafeOwnProp(entry, 'categorySlug')
  );
  if (!safeCategory) return null;
  if (categoryFilter !== 'all' && safeCategory !== categoryFilter) {
    return null;
  }
  const itemCurrency =
    sanitizeDealFinderCurrency(readSafeOwnProp(entry, 'currency')) ??
    safeResolveDealCurrency(safeCategory);
  const safeMin = sanitizeDealRadarPriceVnd(
    readSafeOwnProp(entry, 'minPrice'),
    itemCurrency
  );
  const safeMax = sanitizeDealRadarPriceVnd(
    readSafeOwnProp(entry, 'maxPrice'),
    itemCurrency
  );
  const safeSpread = sanitizeDealRadarPriceVnd(
    readSafeOwnProp(entry, 'spreadVnd'),
    itemCurrency
  );
  if (
    safeMin == null ||
    safeMax == null ||
    safeMax < safeMin ||
    safeSpread == null
  ) {
    return null;
  }
  const productSlug =
    sanitizeDealFinderSlug(readSafeOwnProp(entry, 'productSlug')) ??
    sanitizeInlineText(
      readSafeOwnProp(entry, 'productSlug'),
      MAX_DEAL_SLUG_LEN,
      false
    );
  const rawId = readSafeOwnProp(entry, 'id');
  const id =
    sanitizeDealFinderSlug(rawId) ??
    sanitizeInlineText(rawId, MAX_DEAL_SLUG_LEN, false);
  const rawItemSlug = readSafeOwnProp(entry, 'itemSlug');
  const itemSlug = sanitizeDealFinderSlug(rawItemSlug) ?? undefined;
  const rawVariantKey = readSafeOwnProp(entry, 'variantKey');
  const variantKey =
    typeof rawVariantKey === 'string'
      ? sanitizeInlineText(rawVariantKey, 120, false) || null
      : rawVariantKey === null
        ? null
        : undefined;
  const displayNames = sanitizeDisplayNamesRecord(
    readSafeOwnProp(entry, 'displayNames')
  );

  return {
    id: id || productSlug || 'spread',
    productSlug,
    ...(itemSlug !== undefined ? { itemSlug } : {}),
    ...(variantKey !== undefined ? { variantKey } : {}),
    productName: sanitizeInlineText(
      readSafeOwnProp(entry, 'productName'),
      200,
      true
    ),
    ...(displayNames !== undefined ? { displayNames } : {}),
    brand: sanitizeInlineText(readSafeOwnProp(entry, 'brand'), 120, true),
    categorySlug: safeCategory,
    productHref: (() => {
      const rawHref = readSafeOwnProp(entry, 'productHref');
      const sanitized = sanitizeDealFinderPath(rawHref);
      if (sanitized !== null) return sanitized;
      if (rawHref === undefined) {
        const derived = resolveRadarProductHref({
          productSlug,
          itemSlug,
          variantKey,
          categorySlug: safeCategory,
        });
        return derived && derived !== '/deals' ? derived : '';
      }
      return '';
    })(),
    imageUrl:
      sanitizeDealFinderExternalUrl(readSafeOwnProp(entry, 'imageUrl')) ??
      sanitizeDealFinderPath(readSafeOwnProp(entry, 'imageUrl')) ??
      null,
    currency: itemCurrency,
    platformCount: sanitizeDealFinderCount(
      readSafeOwnProp(entry, 'platformCount'),
      100
    ),
    offerCount: sanitizeDealFinderCount(readSafeOwnProp(entry, 'offerCount')),
    minPrice: safeMin,
    maxPrice: safeMax,
    medianPrice:
      sanitizeDealRadarPriceVnd(
        readSafeOwnProp(entry, 'medianPrice'),
        itemCurrency
      ) ?? 0,
    spreadVnd: safeSpread,
    spreadPct: sanitizeDealFinderPercent(readSafeOwnProp(entry, 'spreadPct')),
    cheapestPlatform: sanitizeInlineText(
      readSafeOwnProp(entry, 'cheapestPlatform'),
      64,
      true
    ),
    cheapestMerchantName: sanitizeInlineText(
      readSafeOwnProp(entry, 'cheapestMerchantName'),
      160,
      true
    ),
    cheapestOfferUrl:
      sanitizeDealFinderExternalUrl(
        readSafeOwnProp(entry, 'cheapestOfferUrl')
      ) ?? '',
    priciestPlatform: sanitizeInlineText(
      readSafeOwnProp(entry, 'priciestPlatform'),
      64,
      true
    ),
    priciestMerchantName: sanitizeInlineText(
      readSafeOwnProp(entry, 'priciestMerchantName'),
      160,
      true
    ),
    explanationVi: sanitizeInlineText(
      readSafeOwnProp(entry, 'explanationVi'),
      320,
      true
    ),
  };
}

export function filterValidRadarDeals(
  items: readonly CrossPlatformDealRadarItem[] | null | undefined,
  categoryFilter: CanonicalCategorySlug | 'all'
): CrossPlatformDealRadarItem[] {
  if (categoryFilter !== 'all' && isNonRetailDealEntity(categoryFilter)) {
    return [];
  }
  const out: CrossPlatformDealRadarItem[] = [];
  forEachOwnArrayEntry(items, MAX_RADAR_ITEMS_SCAN, (entry) => {
    const sanitized = sanitizeRadarDealItem(entry, categoryFilter);
    if (sanitized) out.push(sanitized);
  });
  return out;
}

export function filterValidRadarSpreads(
  items: readonly CrossPlatformPriceSpreadItem[] | null | undefined,
  categoryFilter: CanonicalCategorySlug | 'all'
): CrossPlatformPriceSpreadItem[] {
  if (categoryFilter !== 'all' && isNonRetailDealEntity(categoryFilter)) {
    return [];
  }
  const out: CrossPlatformPriceSpreadItem[] = [];
  forEachOwnArrayEntry(items, MAX_RADAR_ITEMS_SCAN, (entry) => {
    const sanitized = sanitizeRadarSpreadItem(entry, categoryFilter);
    if (sanitized) out.push(sanitized);
  });
  return out;
}

export interface SafeDealRadarPayload {
  readonly totalClustersAnalyzed: number;
  readonly totalOffersAnalyzed: number;
  readonly genuineDeals: readonly CrossPlatformDealRadarItem[];
  readonly fakeSaleTraps: readonly CrossPlatformDealRadarItem[];
  readonly priceSpreadLeaders: readonly CrossPlatformPriceSpreadItem[];
}

export function sanitizeDealRadarPayload(
  dealRadar: unknown
): SafeDealRadarPayload | null {
  if (!isPlainRecord(dealRadar)) return null;
  return {
    totalClustersAnalyzed: sanitizeDealFinderCount(
      readSafeOwnProp(dealRadar, 'totalClustersAnalyzed')
    ),
    totalOffersAnalyzed: sanitizeDealFinderCount(
      readSafeOwnProp(dealRadar, 'totalOffersAnalyzed')
    ),
    genuineDeals: filterValidRadarDeals(
      readSafeOwnProp(dealRadar, 'genuineDeals') as
        readonly CrossPlatformDealRadarItem[] | undefined,
      'all'
    ),
    fakeSaleTraps: filterValidRadarDeals(
      readSafeOwnProp(dealRadar, 'fakeSaleTraps') as
        readonly CrossPlatformDealRadarItem[] | undefined,
      'all'
    ),
    priceSpreadLeaders: filterValidRadarSpreads(
      readSafeOwnProp(dealRadar, 'priceSpreadLeaders') as
        readonly CrossPlatformPriceSpreadItem[] | undefined,
      'all'
    ),
  };
}

export function safeCategorySlugForProduct(
  product: Record<string, unknown>
): CanonicalCategorySlug | null {
  try {
    const cat = getMasterProductCategorySlug(
      product as unknown as MasterProduct
    );
    return isCanonicalCategorySlug(cat) ? cat : null;
  } catch {
    return null;
  }
}

function safeScoreDealRow(
  product: Record<string, unknown>
): ScoredDealRow | null {
  try {
    return scoreDealRow(product as unknown as MasterProduct);
  } catch {
    return null;
  }
}

/**
 * The personas worth offering (DOS/Rate#1556): the default one, and one whose
 * criterion some product in the category has a real score for. Without one,
 * the persona ranks exactly like the default.
 */
export function availableDealPersonas(
  products: readonly MasterProduct[],
  categoryFilter: CanonicalCategorySlug | 'all'
): PersonaKey[] {
  if (categoryFilter !== 'all' && isNonRetailDealEntity(categoryFilter)) {
    return ['default'];
  }
  const isServiceCategory =
    categoryFilter !== 'all' && isServiceCategorySlug(categoryFilter);
  const scored = new Set<string>();
  forEachOwnArrayEntry(products, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
    if (!isPlainRecord(entry)) return;
    const cat = safeCategorySlugForProduct(entry);
    if (!cat) return;
    const entityType = readSafeOwnProp(entry, 'entity_type');
    if (isNonRetailDealEntity(cat, entityType)) return;
    if (categoryFilter !== 'all' && cat !== categoryFilter) {
      return;
    }
    const scoredItem = safeScoreDealRow(entry);
    if (!scoredItem) return;
    const { rankCriteria } = scoredItem;
    for (const c of Object.values(PERSONA_LEAN)) {
      if ((rankCriteria[c] ?? 0) > 0) scored.add(c);
    }
  });
  return [
    'default',
    ...(Object.keys(PERSONA_LEAN) as Exclude<PersonaKey, 'default'>[]).filter(
      (k) =>
        (!isServiceCategory || k === 'value_hunter') &&
        scored.has(PERSONA_LEAN[k])
    ),
  ];
}

export function rankProductsForDealFinder(
  products: readonly MasterProduct[],
  options: {
    readonly categoryFilter: CanonicalCategorySlug | 'all';
    readonly persona: PersonaKey;
    readonly maxBudgetVnd: number;
    readonly searchQuery: string;
  }
): RankedDealRow[] {
  if (!isPlainRecord(options)) {
    return [];
  }
  const rawCategoryFilter = readSafeOwnProp(options, 'categoryFilter');
  const categoryFilter: CanonicalCategorySlug | 'all' =
    rawCategoryFilter === 'all'
      ? 'all'
      : isCanonicalCategorySlug(rawCategoryFilter)
        ? rawCategoryFilter
        : 'all';
  if (rawCategoryFilter !== 'all' && isNonRetailDealEntity(rawCategoryFilter)) {
    return [];
  }
  const rawPersona = readSafeOwnProp(options, 'persona');
  const persona: PersonaKey =
    rawPersona === 'default' ||
    rawPersona === 'value_hunter' ||
    rawPersona === 'photography' ||
    rawPersona === 'gaming' ||
    rawPersona === 'endurance'
      ? rawPersona
      : 'default';
  const safeBudget = sanitizeDealFinderBudgetVnd(
    readSafeOwnProp(options, 'maxBudgetVnd')
  );
  const q = sanitizeDealFinderSearchQuery(
    readSafeOwnProp(options, 'searchQuery')
  );
  const scored: Array<
    ScoredDealRow & {
      currency: 'VND' | 'PCT';
      personaScore5: number;
      spreadSavingsVnd: number;
      costPerStarVnd: number;
    }
  > = [];

  forEachOwnArrayEntry(products, MAX_DEAL_PRODUCTS_SCAN, (entry) => {
    if (!isPlainRecord(entry)) return;
    const cat = safeCategorySlugForProduct(entry);
    if (!cat) return;
    const entityType = readSafeOwnProp(entry, 'entity_type');
    if (isNonRetailDealEntity(cat, entityType)) return;
    if (categoryFilter !== 'all' && cat !== categoryFilter) return;
    const itemCurrency = safeResolveDealCurrency(
      cat,
      readSafeOwnProp(entry, 'metadata')
    );
    const rawMinP = parseSafeDecimalNumber(readSafeOwnProp(entry, 'min_price'));
    if (
      rawMinP == null ||
      rawMinP <= 0 ||
      rawMinP > MAX_VALID_VND_PRICE ||
      rawMinP > safeBudget
    ) {
      return;
    }
    const minP = sanitizeCurrencyPriceValue(rawMinP, itemCurrency);
    if (!Number.isFinite(minP) || minP <= 0 || minP > MAX_VALID_VND_PRICE) {
      return;
    }
    const safeMinP = normalizeZero(minP);
    const rawName = readSafeOwnProp(entry, 'name');
    const rawBrand = readSafeOwnProp(entry, 'brand');
    const nameLower = sanitizeDealFinderSearchQuery(rawName);
    const brandLower = sanitizeDealFinderSearchQuery(rawBrand);
    if (q && !nameLower.includes(q) && !brandLower.includes(q)) {
      return;
    }

    const item = safeScoreDealRow(entry);
    if (!item) return;
    const c = item.rankCriteria;
    const lean = (score: number | null, share: number) =>
      score != null && score > 0 && item.userScore5 > 0
        ? item.userScore5 * (1 - share) + score * share
        : item.userScore5;
    let personaScore5 = item.userScore5;
    if (persona === 'value_hunter') {
      personaScore5 = lean(c.value, 0.55);
    } else if (persona === 'photography') {
      personaScore5 = lean(c.camera, 0.6);
    } else if (persona === 'gaming') {
      personaScore5 = lean(c.performance, 0.6);
    } else if (persona === 'endurance') {
      personaScore5 = lean(c.battery, 0.6);
    }
    personaScore5 = sanitizeDealFinderScore5(personaScore5);

    const rawMaxP = parseSafeDecimalNumber(readSafeOwnProp(entry, 'max_price'));
    const sanitizedMaxP =
      rawMaxP != null && rawMaxP > 0 && rawMaxP <= MAX_VALID_VND_PRICE
        ? sanitizeCurrencyPriceValue(rawMaxP, itemCurrency)
        : 0;
    const maxP =
      Number.isFinite(sanitizedMaxP) && sanitizedMaxP >= safeMinP
        ? normalizeZero(sanitizedMaxP)
        : safeMinP;
    const spreadSavingsVnd = normalizeZero(
      itemCurrency === 'PCT'
        ? Math.round((maxP - safeMinP) * 100) / 100
        : Math.max(0, maxP - safeMinP)
    );
    const ratingStars5 = displayedScore5(item.userScore5);
    const costPerStarVnd = normalizeZero(
      itemCurrency !== 'PCT' && ratingStars5 > 0
        ? Math.round(safeMinP / ratingStars5)
        : 0
    );

    scored.push({
      ...item,
      currency: itemCurrency,
      minPrice: safeMinP,
      personaScore5,
      spreadSavingsVnd,
      costPerStarVnd,
    });
  });

  const shown = (score: number) =>
    persona === 'default' ? displayedScore5(score) : score;
  scored.sort((a, b) => {
    if (shown(b.personaScore5) !== shown(a.personaScore5)) {
      return shown(b.personaScore5) - shown(a.personaScore5);
    }
    if (b.combinedScore5 !== a.combinedScore5) {
      return b.combinedScore5 - a.combinedScore5;
    }
    return a.minPrice - b.minPrice;
  });

  return scored.map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));
}

export interface DealsActiveFilterCountInput {
  readonly categoryFilter: CanonicalCategorySlug | 'all';
  readonly persona: PersonaKey;
  readonly availablePersonas: readonly PersonaKey[];
  readonly campaignFilter: SeasonalSaleFilterMode;
  readonly maxBudgetVnd: number;
  readonly sortBy: string;
}

/**
 * Counts how many non-default filter dimensions are active on `/deals`
 * (category, persona, seasonal price signal, max budget, and sort order)
 * so the filter sheet trigger and header badge reflect exact filter state
 * without emitting a badge on canonical default visits (DOS/Rate#4233).
 */
export function countDealsActiveFilters(
  input: DealsActiveFilterCountInput
): number {
  let count = 0;
  if (input.categoryFilter !== 'all') {
    count += 1;
  }
  if (input.availablePersonas.length > 1) {
    const defaultPersona: PersonaKey = input.availablePersonas.includes(
      'value_hunter'
    )
      ? 'value_hunter'
      : 'default';
    if (input.persona !== defaultPersona) {
      count += 1;
    }
  }
  if (input.campaignFilter !== 'all') {
    count += 1;
  }
  if (
    Number.isFinite(input.maxBudgetVnd) &&
    input.maxBudgetVnd < DEALS_MAX_BUDGET_VND
  ) {
    count += 1;
  }
  if (input.sortBy && input.sortBy !== 'best_value') {
    count += 1;
  }
  return count;
}
