import { ImageResponse } from 'next/og';
import {
  OG_TRUTH_CARD_HEIGHT,
  OG_TRUTH_CARD_WIDTH,
  SOCIAL_TRUTH_CARD_HEIGHT,
  SOCIAL_TRUTH_CARD_WIDTH,
  isOgComboMaxStores,
  isOgComboMinTrust,
  isOgComboShippingPreset,
  isValidOgSlug,
  isValidOgVariantKey,
  parseOgVersusPair,
  type OgTruthCardFormat,
  type OgTruthCardLocale,
} from './seo';
import {
  COMBO_CART_DEFAULT_MAX_STORES,
  COMBO_CART_DEFAULT_MIN_TRUST,
  COMBO_CART_DEFAULT_SHIPPING_VND,
  COMBO_CART_MAX_ITEMS,
  COMBO_CART_MAX_SHIPPING_VND,
  COMBO_CART_MIN_ITEMS,
} from './combo-cart-optimizer';
import {
  isValidComboSlugToken,
  sanitizeSlugFileToken,
} from './combo-cart-links';
import {
  formatNumber,
  formatPercent,
  formatPlainDecimal,
  formatPlainPercent,
  resolveListingUnitSuffix,
  sanitizeCurrencyPriceValue,
} from './locale-format';
import type { EntityType } from '@repo/shared-data';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatScoreFixed,
} from './rating-display';
import { MAX_VALID_VND_PRICE } from './rate-domain';
import {
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  isServiceCategorySlug,
  resolveListingPriceCurrency,
} from './rate-domain-core';
import { formatPlaceKindLabel } from './place-details';
import {
  isBusinessType,
  isValidPublicBusinessSlug,
  normalizeBusinessDomain,
  type BusinessType,
} from './business-directory';

const TOTAL_TRACKED_PLATFORMS = 22;

export const OG_TRUTH_CARD_CACHE_CONTROL =
  'public, s-maxage=3600, stale-while-revalidate=86400';

const MAX_OG_QUERY_LENGTH = 512;
const MAX_OG_COMBO_QUERY_LENGTH = 800;
const MAX_OG_COMBO_VND_PRICE =
  COMBO_CART_MAX_ITEMS * MAX_VALID_VND_PRICE +
  COMBO_CART_MAX_ITEMS * COMBO_CART_MAX_SHIPPING_VND;

// Exact codepoint ranges present in Next's bundled Geist-Regular.ttf cmap
// (ASCII, Latin-1 excluding U+00AD SHY, Czech Latin-Extended glyphs, and
// Vietnamese horn/circumflex/breve + 5 tones U+1EA0-U+1EF9). Every codepoint
// outside these ranges is stripped so Satori never initiates external Google
// Fonts or Twemoji network calls.
const SAFE_OG_GLYPH_DISALLOWED_RE =
  /[^\u0020-\u007E\u00A1-\u00AC\u00AE-\u0113\u0116-\u012B\u012E-\u0137\u0139-\u013E\u0141-\u0148\u014A-\u014D\u0150-\u017E\u018F\u0192\u01A0-\u01A1\u01AF-\u01B0\u01CD-\u01CE\u01E4-\u01E9\u0218-\u021B\u0237\u1E20-\u1E21\u1E80-\u1E85\u1E9E\u1EA0-\u1EF9\u2022\u2026]/gu;

type ProductTruthRadarBadgeKind =
  'multi_platform_floor' | 'below_median' | 'fake_sale_trap' | 'verified';

export function resolveOgEntityType(
  entityType: unknown,
  categoryPathOrSlug?: string | null
): EntityType {
  const catSlug =
    typeof categoryPathOrSlug === 'string'
      ? (categoryPathOrSlug.replace(/^\/+/, '').split('/')[0]?.toLowerCase() ??
        '')
      : '';
  if (entityType === 'organization' || isOrganizationCategorySlug(catSlug)) {
    return 'organization';
  }
  if (entityType === 'place' || isPlaceCategorySlug(catSlug)) {
    return 'place';
  }
  if (entityType === 'service' || isServiceCategorySlug(catSlug)) {
    return 'service';
  }
  return 'product';
}

export function resolveOgOrganizationCategoryLabel(
  categoryPathOrSlug: string | null | undefined,
  locale: OgTruthCardLocale
): string {
  const catSlug =
    typeof categoryPathOrSlug === 'string'
      ? (categoryPathOrSlug.replace(/^\/+/, '').split('/')[0]?.toLowerCase() ??
        '')
      : '';
  if (catSlug === 'real-estate-developers') {
    return locale === 'en'
      ? 'Real estate developer'
      : locale === 'cs'
        ? 'Developer nemovitostí'
        : 'Chủ đầu tư bất động sản';
  }
  if (catSlug === 'real-estate-contractors') {
    return locale === 'en'
      ? 'Construction contractor'
      : locale === 'cs'
        ? 'Stavební dodavatel'
        : 'Nhà thầu xây dựng';
  }
  if (catSlug === 'property-management') {
    return locale === 'en'
      ? 'Property management'
      : locale === 'cs'
        ? 'Správa nemovitostí'
        : 'Quản lý vận hành tòa nhà';
  }
  if (catSlug === 'chains') {
    return locale === 'en'
      ? 'Chain brand'
      : locale === 'cs'
        ? 'Značkový řetězec'
        : 'Chuỗi thương hiệu';
  }
  if (catSlug === 'banks') {
    return locale === 'en' ? 'Bank' : locale === 'cs' ? 'Banka' : 'Ngân hàng';
  }
  if (catSlug === 'hosting-providers') {
    return locale === 'en'
      ? 'Hosting & Cloud provider'
      : locale === 'cs'
        ? 'Poskytovatel hostingu a cloudu'
        : 'Nhà cung cấp Hosting & Cloud';
  }
  if (catSlug === 'telecom-providers') {
    return locale === 'en'
      ? 'Telecom & ISP provider'
      : locale === 'cs'
        ? 'Telekomunikační operátor'
        : 'Nhà mạng & Viễn thông';
  }
  return locale === 'en'
    ? 'Verified organization'
    : locale === 'cs'
      ? 'Ověřená organizace'
      : 'Tổ chức đã kiểm chứng';
}

const GENERIC_STANDALONE_BRAND_TOKENS: ReadonlySet<string> = new Set([
  'independent',
  'độc lập',
  'doc lap',
  'nezávislé',
  'nezavisle',
]);

/**
 * True when a stored brand is empty or a generic standalone-place placeholder
 * such as `Independent` / `Độc lập` / `Nezávislé` (DOS/Rate#3003).
 */
export function isGenericOgBrandPlaceholder(brand: unknown): boolean {
  if (typeof brand !== 'string') return true;
  const normalized = brand
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return !normalized || GENERIC_STANDALONE_BRAND_TOKENS.has(normalized);
}

const OG_SERVICE_CATEGORY_LABELS: Readonly<
  Record<string, Readonly<Record<OgTruthCardLocale, string>>>
> = {
  'bank-savings': {
    vi: 'Tiết kiệm ngân hàng',
    en: 'Bank savings',
    cs: 'Spoření v bankách',
  },
  'internet-telecom': {
    vi: 'Internet & viễn thông',
    en: 'Internet & telecom',
    cs: 'Internet a telekom',
  },
  'credit-cards': {
    vi: 'Thẻ tín dụng',
    en: 'Credit card',
    cs: 'Kreditní karta',
  },
  'vps-hosting': {
    vi: 'VPS & hosting',
    en: 'VPS & hosting',
    cs: 'VPS a hosting',
  },
  services: { vi: 'Dịch vụ', en: 'Services', cs: 'Služby' },
};

/**
 * Localized category eyebrow fallback for a brandless place or service card
 * (DOS/Rate#3003). Returns an empty string when the category slug is unknown so
 * the caller can omit the eyebrow cleanly.
 */
export function resolveOgPlaceOrServiceCategoryLabel(
  categoryPathOrSlug: string | null | undefined,
  locale: OgTruthCardLocale
): string {
  const catSlug =
    typeof categoryPathOrSlug === 'string'
      ? (categoryPathOrSlug.replace(/^\/+/, '').split('/')[0]?.toLowerCase() ??
        '')
      : '';
  if (!catSlug) return '';
  const placeKind = formatPlaceKindLabel(catSlug, locale);
  if (placeKind) return placeKind;
  if (Object.hasOwn(OG_SERVICE_CATEGORY_LABELS, catSlug)) {
    return OG_SERVICE_CATEGORY_LABELS[catSlug]![locale];
  }
  return '';
}

/** True when the name still has a letter after the glyph filter, so the card can draw it. */
export function hasDrawableOgName(rawName: unknown, maxLength = 120): boolean {
  return /\p{L}/u.test(sanitizeOgCardText(rawName, maxLength));
}

const OG_SLUG_HASH_RE = /^[0-9a-f]{8,}$/;

/** `lac-coffee-hcm-q7-cf5942be47ba` -> `Lac Coffee Hcm Q7`; a hash-only place slug gives ''. */
function ogSlugWords(slug: unknown): string {
  if (typeof slug !== 'string') return '';
  const tokens = slug.toLowerCase().split('-').filter(Boolean);
  if (tokens.length > 0 && OG_SLUG_HASH_RE.test(tokens[tokens.length - 1]!)) {
    tokens.pop();
  }
  // Only the leading `place-vn-` marker is dropped, so `market-place-cafe` keeps its word.
  while (tokens[0] === 'place' || tokens[0] === 'vn') tokens.shift();
  const words = tokens;
  if (words.length === 0) return '';
  return words
    .map((w) => `${w.charAt(0).toUpperCase()}${w.slice(1)}`)
    .join(' ');
}

export interface OgCardNameExtras {
  readonly brand?: unknown;
  readonly slug?: unknown;
  /** Localized district and city, e.g. `District 1, Ho Chi Minh City`. */
  readonly location?: unknown;
}

/**
 * The name drawn on a card (DOS/Rate#3002, #3060). The card font has no CJK glyphs and
 * `sanitizeOgCardText` strips what it cannot draw, so a Japanese, Chinese or Korean name
 * would leave the title area empty. When no drawable name is left the card uses, in order:
 * a real Latin brand, the localized category label (with the district and city when known,
 * so two places of one category differ), the slug words, the category slug words, then
 * `Rate.vn`. It never returns an empty string.
 */
export function resolveOgCardName(
  rawName: unknown,
  categoryPath: string | null | undefined,
  entityType: EntityType | null | undefined,
  locale: OgTruthCardLocale,
  maxLength: number,
  extras: OgCardNameExtras = {}
): string {
  const drawable = sanitizeOgCardText(rawName, maxLength);
  // Leftover digits or punctuation (`ホテル 123` -> `123`) is not a name either.
  if (drawable && /\p{L}/u.test(drawable)) return drawable;
  // A real Latin brand names the entity better than its category does.
  if (
    typeof extras.brand === 'string' &&
    !isGenericOgBrandPlaceholder(extras.brand)
  ) {
    const safeBrand = sanitizeOgCardText(extras.brand, maxLength);
    if (safeBrand && /\p{L}/u.test(safeBrand)) return safeBrand;
  }
  const resolved = resolveOgEntityType(entityType, categoryPath);
  const label =
    resolved === 'organization'
      ? resolveOgOrganizationCategoryLabel(categoryPath, locale)
      : resolved === 'place' || resolved === 'service'
        ? resolveOgPlaceOrServiceCategoryLabel(categoryPath, locale)
        : '';
  const capital = (text: string) =>
    text ? `${text.charAt(0).toLocaleUpperCase(locale)}${text.slice(1)}` : '';
  const location = sanitizeOgCardText(extras.location, maxLength);
  if (label && location) {
    const withPlace = sanitizeOgCardText(
      `${capital(sanitizeOgCardText(label, maxLength))}, ${location}`,
      maxLength
    );
    if (withPlace) return withPlace;
  }
  const labelText = capital(sanitizeOgCardText(label, maxLength));
  if (labelText) return labelText;
  const fromSlug = sanitizeOgCardText(ogSlugWords(extras.slug), maxLength);
  if (fromSlug) return fromSlug;
  const catSlug =
    typeof categoryPath === 'string'
      ? (categoryPath.replace(/^\/+/, '').split('/')[0] ?? '')
      : '';
  const fromCategory = sanitizeOgCardText(ogSlugWords(catSlug), maxLength);
  return fromCategory || 'Rate.vn';
}

export interface ProductTruthCardData {
  readonly type: 'product';
  readonly slug: string;
  readonly categoryPath: string;
  readonly entityType?: EntityType | null;
  readonly currency?: 'VND' | 'PCT';
  readonly name: string;
  readonly brand: string;
  /** Localized district and city of a place, used only when its name cannot be drawn. */
  readonly locationLabel?: string;
  readonly minPriceVnd: number;
  readonly maxPriceVnd: number;
  readonly sellerCount: number;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly isAutomatedBenchmark?: boolean;
  readonly authenticReviews: number;
  readonly filteredReviews: number;
  readonly radarKind: ProductTruthRadarBadgeKind;
  readonly savingsPct: number;
  readonly fakeMarkupPct: number;
  readonly hasFakeSaleTrap: boolean;
}

interface VersusTruthCardSide {
  readonly slug: string;
  readonly categoryPath?: string;
  readonly entityType?: EntityType | null;
  readonly currency?: 'VND' | 'PCT';
  readonly name: string;
  readonly brand: string;
  /** Localized district and city of a place, used only when its name cannot be drawn. */
  readonly locationLabel?: string;
  readonly score5: number;
  readonly minPriceVnd: number;
  readonly sellerCount: number;
  readonly criterionWins: number;
  readonly authenticReviews?: number;
  readonly expertScore10?: number | null;
  readonly isAutomatedBenchmark?: boolean;
}

export interface VersusTruthCardData {
  readonly type: 'versus';
  readonly versusSlug: string;
  readonly itemA: VersusTruthCardSide;
  readonly itemB: VersusTruthCardSide;
  readonly winnerSide: 'A' | 'B' | 'tie';
  readonly scoreDelta: string | null;
}

interface DealsTruthCardHighlight {
  readonly name: string;
  readonly categorySlug?: string;
  readonly categoryPath?: string;
  readonly currency?: 'VND' | 'PCT';
  readonly minPriceVnd: number;
  readonly savingsPct: number;
  readonly offerCount: number;
}

export interface DealsTruthCardData {
  readonly type: 'deals';
  readonly genuineDealCount: number;
  readonly fakeSaleTrapCount: number;
  readonly totalOffersAnalyzed: number;
  readonly totalClustersAnalyzed: number;
  readonly topDeals: readonly DealsTruthCardHighlight[];
}

interface ComboTruthCardItem {
  readonly slug: string;
  readonly name: string;
}

export interface ComboTruthCardPlanSummary {
  readonly distinctStoreCount: number;
  readonly itemsSubtotalVnd: number;
  readonly shippingVnd: number;
  readonly totalVnd: number;
  readonly allOfficial: boolean;
  readonly avgTrustScore: number | null;
  readonly verifiedSafeStoreCount: number;
  readonly storeNames: readonly string[];
}

export interface ComboTruthCardData {
  readonly type: 'combo';
  readonly items: readonly ComboTruthCardItem[];
  readonly query: {
    readonly officialOnly: boolean;
    readonly minTrust: number;
    readonly maxStores: number;
    readonly shippingVnd: number;
  };
  readonly singleStoreBest: ComboTruthCardPlanSummary | null;
  readonly multiStoreOptimal: ComboTruthCardPlanSummary | null;
  readonly savingsVsSingleStoreVnd: number;
  readonly savingsVsSingleStorePct: number;
  readonly snapshotTimestampIso: string;
}

export interface BusinessTruthCardData {
  readonly type: 'business';
  readonly slug: string;
  readonly name: string;
  readonly primaryDomain: string | null;
  readonly primaryType: BusinessType;
  readonly countryCode: string;
  readonly isDomainVerified: boolean;
  readonly approvedListingCount: number;
  readonly approvedListingCountCapped?: boolean;
  readonly ratingValue5: number | null;
  readonly reviewCount: number;
}

export type OgTruthCardData =
  | ProductTruthCardData
  | VersusTruthCardData
  | DealsTruthCardData
  | ComboTruthCardData
  | BusinessTruthCardData;

export type ParsedOgTruthCardQuery =
  | {
      readonly type: 'product';
      readonly slug: string;
      readonly variant: string | null;
      readonly locale: OgTruthCardLocale;
      readonly format: OgTruthCardFormat;
      readonly download: boolean;
    }
  | {
      readonly type: 'versus';
      readonly pair: readonly [string, string];
      readonly versusRaw: string;
      readonly locale: OgTruthCardLocale;
      readonly format: OgTruthCardFormat;
      readonly download: boolean;
    }
  | {
      readonly type: 'deals';
      readonly locale: OgTruthCardLocale;
      readonly format: OgTruthCardFormat;
      readonly download: boolean;
    }
  | {
      readonly type: 'combo';
      readonly items: readonly string[];
      readonly officialOnly: boolean;
      readonly minTrust: number;
      readonly maxStores: number;
      readonly shippingVnd: number;
      readonly locale: OgTruthCardLocale;
      readonly format: OgTruthCardFormat;
      readonly download: boolean;
    }
  | {
      readonly type: 'business';
      readonly slug: string;
      readonly locale: OgTruthCardLocale;
      readonly format: OgTruthCardFormat;
      readonly download: boolean;
    };

export function sanitizeOgCardText(value: unknown, maxLength = 120): string {
  if (typeof value !== 'string') return '';
  const safeMax =
    typeof maxLength === 'number' && Number.isFinite(maxLength) && maxLength > 2
      ? Math.min(300, Math.floor(maxLength))
      : 120;
  const cleaned = value
    .normalize('NFC')
    .replace(/\p{Cf}+/gu, '')
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\u20AB/g, 'đ')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/[\s\u00A0\u202F]+/g, ' ')
    .replace(SAFE_OG_GLYPH_DISALLOWED_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= safeMax) return cleaned;
  const sliced = cleaned.slice(0, safeMax - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const cut = lastSpace > safeMax * 0.55 ? sliced.slice(0, lastSpace) : sliced;
  return `${cut.trimEnd()}…`;
}

function sanitizeOgFileToken(raw: unknown): string {
  return sanitizeSlugFileToken(raw, 'rate-card');
}

const STRICT_NON_NEG_INT_RE = /^(?:0|[1-9]\d{0,6})$/;
const STRICT_MAX_STORES_RE = /^[1-5]$/;

/**
 * Strictly validates query parameters for `GET /api/v1/rate/og`.
 * Rejects unknown/untrusted query keys (such as `title`, `price`, or cache-busting params),
 * duplicate parameters, whitespace/control/empty/mixed-case enum permutations, and malformed slugs.
 */
export function parseOgTruthCardQuery(
  searchParams: URLSearchParams,
  rawSearch = ''
): ParsedOgTruthCardQuery | null {
  if (!searchParams || typeof searchParams.get !== 'function') {
    return null;
  }
  if (
    typeof rawSearch === 'string' &&
    rawSearch.length > MAX_OG_COMBO_QUERY_LENGTH
  ) {
    return null;
  }

  const rawType = searchParams.get('type');
  if (
    rawType !== 'product' &&
    rawType !== 'versus' &&
    rawType !== 'deals' &&
    rawType !== 'combo' &&
    rawType !== 'business'
  ) {
    return null;
  }

  const maxQueryLength =
    rawType === 'combo' ? MAX_OG_COMBO_QUERY_LENGTH : MAX_OG_QUERY_LENGTH;
  if (typeof rawSearch === 'string' && rawSearch.length > maxQueryLength) {
    return null;
  }
  if (searchParams.toString().length > maxQueryLength) {
    return null;
  }

  const allowedKeys =
    rawType === 'product'
      ? new Set(['type', 'slug', 'variant', 'locale', 'format', 'download'])
      : rawType === 'business'
        ? new Set(['type', 'slug', 'locale', 'format', 'download'])
        : rawType === 'versus'
          ? new Set(['type', 'versus', 'locale', 'format', 'download'])
          : rawType === 'combo'
            ? new Set([
                'type',
                'items',
                'officialOnly',
                'minTrust',
                'maxStores',
                'shippingVnd',
                'locale',
                'format',
                'download',
              ])
            : new Set(['type', 'locale', 'format', 'download']);

  const seenKeys = new Set<string>();
  for (const [key, val] of searchParams.entries()) {
    if (
      !allowedKeys.has(key) ||
      seenKeys.has(key) ||
      !val ||
      /[\s\p{Cc}\p{Cf}]/u.test(val)
    ) {
      return null;
    }
    seenKeys.add(key);
  }

  const rawLocale = searchParams.get('locale');
  let locale: OgTruthCardLocale = 'vi';
  if (rawLocale !== null) {
    if (rawLocale === 'vi' || rawLocale === 'en' || rawLocale === 'cs') {
      locale = rawLocale;
    } else {
      return null;
    }
  }

  const rawFormat = searchParams.get('format');
  let format: OgTruthCardFormat = 'og';
  if (rawFormat !== null) {
    if (rawFormat === 'og' || rawFormat === 'social') {
      format = rawFormat;
    } else {
      return null;
    }
  }

  const rawDownload = searchParams.get('download');
  let download = false;
  if (rawDownload !== null) {
    if (rawDownload === '1' || rawDownload === 'true') {
      download = true;
    } else {
      return null;
    }
  }

  if (rawType === 'product') {
    const rawSlug = searchParams.get('slug');
    if (typeof rawSlug !== 'string' || !isValidOgSlug(rawSlug, 120)) {
      return null;
    }
    const rawVariant = searchParams.get('variant');
    let variant: string | null = null;
    if (rawVariant !== null) {
      if (!isValidOgVariantKey(rawVariant)) {
        return null;
      }
      variant = rawVariant;
    }
    return {
      type: 'product',
      slug: rawSlug,
      variant,
      locale,
      format,
      download,
    };
  }

  if (rawType === 'business') {
    const rawSlug = searchParams.get('slug');
    if (
      typeof rawSlug !== 'string' ||
      !isValidPublicBusinessSlug(rawSlug) ||
      !isValidOgSlug(rawSlug, 120)
    ) {
      return null;
    }
    return {
      type: 'business',
      slug: rawSlug,
      locale,
      format,
      download,
    };
  }

  if (rawType === 'versus') {
    const rawVersus = searchParams.get('versus');
    const pair = parseOgVersusPair(rawVersus, 120, true);
    if (!pair || `${pair[0]}-vs-${pair[1]}` !== rawVersus) {
      return null;
    }
    return {
      type: 'versus',
      pair,
      versusRaw: rawVersus,
      locale,
      format,
      download,
    };
  }

  if (rawType === 'combo') {
    const rawItems = searchParams.get('items');
    if (typeof rawItems !== 'string' || !rawItems) {
      return null;
    }
    const tokens = rawItems.split(',');
    const uniqueItems: string[] = [];
    const seenLower = new Set<string>();
    for (const token of tokens) {
      if (!isValidOgSlug(token, 120) || !isValidComboSlugToken(token)) {
        return null;
      }
      const lower = token.toLowerCase();
      if (seenLower.has(lower)) {
        return null;
      }
      seenLower.add(lower);
      uniqueItems.push(token);
    }
    if (
      uniqueItems.length < COMBO_CART_MIN_ITEMS ||
      uniqueItems.length > COMBO_CART_MAX_ITEMS
    ) {
      return null;
    }

    const rawOfficial = searchParams.get('officialOnly');
    let officialOnly = false;
    if (rawOfficial !== null) {
      if (rawOfficial === '1') {
        officialOnly = true;
      } else if (rawOfficial === '0') {
        officialOnly = false;
      } else {
        return null;
      }
    }

    const rawMinTrust = searchParams.get('minTrust');
    let minTrust = COMBO_CART_DEFAULT_MIN_TRUST;
    if (rawMinTrust !== null) {
      if (!STRICT_NON_NEG_INT_RE.test(rawMinTrust)) {
        return null;
      }
      const parsedMinTrust = Number(rawMinTrust);
      if (!isOgComboMinTrust(parsedMinTrust)) {
        return null;
      }
      minTrust = parsedMinTrust;
    }

    const rawMaxStores = searchParams.get('maxStores');
    let maxStores = COMBO_CART_DEFAULT_MAX_STORES;
    if (rawMaxStores !== null) {
      if (!STRICT_MAX_STORES_RE.test(rawMaxStores)) {
        return null;
      }
      const parsedMaxStores = Number(rawMaxStores);
      if (!isOgComboMaxStores(parsedMaxStores)) {
        return null;
      }
      maxStores = parsedMaxStores;
    }

    const rawShipping = searchParams.get('shippingVnd');
    let shippingVnd = COMBO_CART_DEFAULT_SHIPPING_VND;
    if (rawShipping !== null) {
      if (!STRICT_NON_NEG_INT_RE.test(rawShipping)) {
        return null;
      }
      const parsedShipping = Number(rawShipping);
      if (!isOgComboShippingPreset(parsedShipping)) {
        return null;
      }
      shippingVnd = parsedShipping;
    }

    return {
      type: 'combo',
      items: uniqueItems,
      officialOnly,
      minTrust,
      maxStores,
      shippingVnd,
      locale,
      format,
      download,
    };
  }

  return {
    type: 'deals',
    locale,
    format,
    download,
  };
}

function clampSafePriceValue(
  value: unknown,
  currency?: string | null,
  maxValue = MAX_VALID_VND_PRICE
): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > maxValue) return 0;
  const normalized = sanitizeCurrencyPriceValue(n, currency);
  return normalized > 0 && normalized <= maxValue ? normalized : 0;
}

function clampSafeVnd(value: unknown, maxVnd = MAX_VALID_VND_PRICE): number {
  return clampSafePriceValue(value, 'VND', maxVnd);
}

function clampSafeCount(value: unknown, max = 10_000_000): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.floor(n)) : 0;
}

function clampSafePct(value: unknown, max = 999): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(max, Number(n.toFixed(1))) : 0;
}

export function formatOgListingPrice(
  amount: number,
  locale: OgTruthCardLocale,
  options: {
    readonly currency?: string | null;
    readonly categorySlug?: string | null;
    readonly includeUnitSuffix?: boolean;
    readonly maxValue?: number;
  } = {}
): string {
  const currency = resolveListingPriceCurrency({
    categorySlug: options.categorySlug,
    currency: options.currency,
  });
  const safe = clampSafePriceValue(
    amount,
    currency,
    options.maxValue ?? MAX_VALID_VND_PRICE
  );
  if (safe <= 0) return '';
  const suffix =
    options.includeUnitSuffix !== false
      ? resolveListingUnitSuffix(currency, options.categorySlug, locale)
      : '';
  if (currency === 'PCT') {
    return sanitizeOgCardText(`${formatPercent(safe, locale)}${suffix}`, 48);
  }
  const num = sanitizeOgCardText(formatNumber(safe, locale), 40);
  const base = locale === 'vi' ? `${num} đ` : `${num} VND`;
  return sanitizeOgCardText(`${base}${suffix}`, 48);
}

function formatOgPriceVnd(
  amount: number,
  locale: OgTruthCardLocale,
  maxVnd = MAX_VALID_VND_PRICE
): string {
  return formatOgListingPrice(amount, locale, {
    currency: 'VND',
    maxValue: maxVnd,
  });
}

function formatOgPriceVndOrZero(
  amount: number,
  locale: OgTruthCardLocale,
  maxVnd = MAX_VALID_VND_PRICE
): string {
  const safe = clampSafeVnd(amount, maxVnd);
  if (safe <= 0) {
    return locale === 'vi' ? '0 đ' : '0 VND';
  }
  return formatOgPriceVnd(safe, locale, maxVnd);
}

function csPlural(
  count: number,
  one: string,
  few: string,
  other: string
): string {
  if (count === 1) return one;
  if (count >= 2 && count <= 4) return few;
  return other;
}

function formatComboSnapshotStamp(iso: string): string {
  const parsedMs = Date.parse(iso);
  if (!Number.isFinite(parsedMs)) return '';
  const utc = new Date(parsedMs);
  const vn = new Date(parsedMs + 7 * 3_600_000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const vnHm = `${pad(vn.getUTCHours())}:${pad(vn.getUTCMinutes())}`;
  const utcHm = `${pad(utc.getUTCHours())}:${pad(utc.getUTCMinutes())}`;
  const vnDate = `${pad(vn.getUTCDate())}/${pad(vn.getUTCMonth() + 1)}/${vn.getUTCFullYear()}`;
  return `${vnHm} VN (${utcHm} UTC) ${vnDate}`;
}

export function formatOgScore5(
  score: number,
  locale: OgTruthCardLocale
): string {
  const shown = displayedScore5(score);
  if (shown <= 0) return '';
  return formatPlainDecimal(formatScoreFixed(shown, 1), locale);
}

/**
 * Bootstrap Icons `star-fill` (16x16). The card font has no ★ glyph and
 * `sanitizeOgCardText` strips symbols, so the star is drawn as inline SVG
 * (Satori supports `<svg>`), beside the number: `★ 4.9` (AGENTS.md 0.8,
 * Docs/Resources/design-system/README.md, DOS/Rate#3004).
 */
const OG_STAR_FILL_PATH =
  'M3.612 15.443c-.386.198-.824-.149-.746-.592l.83-4.73L.173 6.765c-.329-.314-.158-.888.283-.95l4.898-.696L7.538.792c.197-.39.73-.39.927 0l2.184 4.327 4.898.696c.441.062.612.636.282.95l-3.522 3.356.83 4.73c.078.443-.36.79-.746.592L8 13.187l-4.389 2.256z';

function OgStarIcon(params: { readonly size: number }) {
  return (
    <svg
      width={params.size}
      height={params.size}
      viewBox="0 0 16 16"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d={OG_STAR_FILL_PATH} fill="#fbbf24" />
    </svg>
  );
}

function OgStarRating(params: {
  readonly score: string;
  readonly iconSize: number;
  readonly gap?: number;
  readonly prefix?: string;
  readonly suffix?: string;
}) {
  const safePrefix = params.prefix ? sanitizeOgCardText(params.prefix, 36) : '';
  const safeScore = sanitizeOgCardText(params.score, 16);
  const safeSuffix = params.suffix ? sanitizeOgCardText(params.suffix, 24) : '';
  if (!safeScore) return null;
  const gap = params.gap ?? Math.max(4, Math.round(params.iconSize * 0.25));
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap,
      }}
    >
      {safePrefix ? <div style={{ display: 'flex' }}>{safePrefix}</div> : null}
      <OgStarIcon size={params.iconSize} />
      <div style={{ display: 'flex' }}>{safeScore}</div>
      {safeSuffix ? <div style={{ display: 'flex' }}>{safeSuffix}</div> : null}
    </div>
  );
}

/** A versus score on the 5-star scale, as the number shown next to the star (`4.9`). Empty when unrated. */
export function formatOgVersusScore(
  score: number,
  locale: OgTruthCardLocale
): string {
  return formatOgScore5(score, locale);
}

/**
 * A "leader" needs a criterion behind it (DOS/Rate#3004): when neither side wins a
 * single criterion, the card names no leader and shows no wins line.
 */
export function versusHasLeader(data: {
  readonly winnerSide: 'A' | 'B' | 'tie';
  readonly itemA: { readonly criterionWins: number };
  readonly itemB: { readonly criterionWins: number };
}): boolean {
  return (
    data.winnerSide !== 'tie' &&
    clampSafeCount(data.itemA.criterionWins, 20) +
      clampSafeCount(data.itemB.criterionWins, 20) >
      0
  );
}

interface OgCopyDict {
  readonly headerAudit22: string;
  readonly headerOrganization: string;
  readonly headerPlace: string;
  readonly headerService: string;
  readonly headerVersus: string;
  readonly headerDeals: string;
  readonly radarFloor: (pct: string) => string;
  readonly radarBelowMedian: (pct: string) => string;
  readonly radarFakeTrap: (pct: string) => string;
  readonly radarVerified: string;
  readonly radarEntityVerified: string;
  readonly floorPriceLabel: (stores: number) => string;
  readonly nonRetailReferencePriceLabel: string;
  readonly serviceReferenceRateLabel: string;
  readonly nonRetailSourcesLine: (stores: number) => string;
  readonly nonRetailTrackingLine: string;
  readonly unpricedEntityBoxLabel: string;
  readonly unpricedEntityValue: string;
  readonly nonRetailCommunityFocusLine: string;
  readonly nonRetailAutomatedFocusLine: string;
  readonly orgTrustBoxLabel: string;
  readonly orgAutomatedTrustBoxLabel: string;
  readonly orgReviewSplitLine: (
    authenticCount: string,
    filteredCount: string,
    authenticPct: number
  ) => string;
  readonly filteredNoisePill: (count: string) => string;
  readonly independentAuditPill: string;
  readonly outOfStock: string;
  readonly spreadLine: (stores: number, spreadPrice: string) => string;
  readonly noSpreadLine: (stores: number) => string;
  readonly bayesianNote: string;
  readonly unratedPill: string;
  readonly expertLabel: string;
  readonly automatedBenchmarkLabel: string;
  readonly authenticPctPill: (pct: number, count: string) => string;
  readonly collectingReviewsPill: string;
  readonly zeroTrapsPill: string;
  readonly trapDetectedPill: (pct: string) => string;
  readonly footerIndependent: string;
  readonly versusWinnerBadge: (name: string) => string;
  readonly versusTieBadge: string;
  readonly versusScoreLabel: string;
  readonly versusUnrated: string;
  readonly versusCriteriaWins: (count: number) => string;
  readonly versusFloorLabel: (stores: number) => string;
  readonly versusReferencePriceLabel: string;
  readonly versusReferenceRateLabel: string;
  readonly versusCommunityReviewsLabel: string;
  readonly versusAuthenticReviewsValue: (count: string) => string;
  readonly versusIndependentEntity: string;
  readonly unpricedVersusValue: string;
  readonly versusFallbackPlace: string;
  readonly versusFallbackService: string;
  readonly versusLeadingTag: string;
  readonly dealsHeadline: string;
  readonly dealsSubheadline: string;
  readonly dealsKpiGenuine: string;
  readonly dealsKpiTraps: string;
  readonly dealsKpiOffers: string;
  readonly dealsTopListLabel: string;
  readonly dealsSavingsBadge: (pct: string) => string;
  readonly dealsEmptyHint: string;
  readonly headerCombo: (itemCount: number) => string;
  readonly comboBadgeSavings: (amount: string, pct: string) => string;
  readonly comboBadgeSingleOptimal: string;
  readonly comboBadgeMultiOnly: string;
  readonly comboBadgeUnavailable: string;
  readonly comboFilterOfficial: string;
  readonly comboFilterAllSellers: string;
  readonly comboFilterMinTrust: (trust: number) => string;
  readonly comboFilterMaxStores: (stores: number) => string;
  readonly comboFilterShipping: (amount: string) => string;
  readonly comboPlanATitle: string;
  readonly comboPlanBTitle: string;
  readonly comboPlanAEmpty: (itemCount: number) => string;
  readonly comboPlanBEmpty: string;
  readonly comboPlanStoresMeta: (stores: number, safeCount: number) => string;
  readonly comboPlanAvgTrust: (score: string) => string;
  readonly comboPlanBreakdown: (subtotal: string, shipping: string) => string;
  readonly comboFooterNote: (stamp: string) => string;
  readonly headerBusiness: string;
  readonly businessVerifiedBadge: string;
  readonly businessDomainVerifiedPill: string;
  readonly businessRatingBoxLabel: string;
  readonly businessProfileBoxLabel: string;
  readonly businessReviewsCount: (count: number, formatted: string) => string;
  readonly businessUnratedHeadline: string;
  readonly businessUnratedSubtitle: string;
  readonly businessListingsCountPill: (
    count: number,
    formatted: string
  ) => string;
  readonly businessDirectoryPill: string;
}

const OG_BUSINESS_TYPE_LABELS: Readonly<
  Record<OgTruthCardLocale, Readonly<Record<BusinessType, string>>>
> = {
  vi: {
    manufacturer: 'Nhà sản xuất',
    brand: 'Thương hiệu',
    seller: 'Nhà bán lẻ',
    distributor: 'Nhà phân phối',
    service_provider: 'Nhà cung cấp dịch vụ',
    place_operator: 'Đơn vị vận hành địa điểm',
    developer_contractor: 'Chủ đầu tư & Nhà thầu',
    other: 'Doanh nghiệp đã xác minh',
  },
  en: {
    manufacturer: 'Manufacturer',
    brand: 'Brand',
    seller: 'Retail Seller',
    distributor: 'Distributor',
    service_provider: 'Service Provider',
    place_operator: 'Place Operator',
    developer_contractor: 'Developer & Contractor',
    other: 'Verified Business',
  },
  cs: {
    manufacturer: 'Výrobce',
    brand: 'Značka',
    seller: 'Prodejce',
    distributor: 'Distributor',
    service_provider: 'Poskytovatel služeb',
    place_operator: 'Provozovatel místa',
    developer_contractor: 'Developer a dodavatel',
    other: 'Ověřená firma',
  },
};

export function resolveOgBusinessTypeLabel(
  primaryType: unknown,
  locale: OgTruthCardLocale
): string {
  const safeLocale: OgTruthCardLocale =
    locale === 'en' || locale === 'cs' ? locale : 'vi';
  const safeType: BusinessType = isBusinessType(primaryType)
    ? primaryType
    : 'other';
  return OG_BUSINESS_TYPE_LABELS[safeLocale][safeType];
}

const OG_COPY: Record<OgTruthCardLocale, OgCopyDict> = {
  vi: {
    headerAudit22: `KIỂM CHỨNG ${TOTAL_TRACKED_PLATFORMS} CHUỖI BÁN LẺ`,
    headerOrganization: 'HỒ SƠ ĐƠN VỊ ĐỘC LẬP',
    headerPlace: 'KIỂM CHỨNG ĐỊA ĐIỂM ĐỘC LẬP',
    headerService: 'KIỂM CHỨNG DỊCH VỤ ĐỘC LẬP',
    headerVersus: 'ĐỐI ĐẦU TRỰC TIẾP 1V1',
    headerDeals: `DEAL RADAR ĐA SÀN (${TOTAL_TRACKED_PLATFORMS} CHUỖI)`,
    radarFloor: (pct) => (pct ? `Đáy giá đa sàn (-${pct}%)` : 'Đáy giá đa sàn'),
    radarBelowMedian: (pct) =>
      pct ? `Dưới giá trung vị (-${pct}%)` : 'Dưới giá trung vị',
    radarFakeTrap: (pct) =>
      pct ? `Cảnh báo sale ảo (+${pct}%)` : 'Cảnh báo sale ảo',
    radarVerified: 'Đã đối chiếu giá thật',
    radarEntityVerified: 'Hồ sơ đã kiểm chứng',
    floorPriceLabel: (stores) =>
      `GIÁ THẤP NHẤT ĐÃ KIỂM CHỨNG (${stores}/${TOTAL_TRACKED_PLATFORMS} NƠI BÁN)`,
    nonRetailReferencePriceLabel: 'MỨC GIÁ THAM KHẢO ĐÃ ĐỐI CHIẾU',
    serviceReferenceRateLabel: 'LÃI SUẤT THAM KHẢO ĐÃ ĐỐI CHIẾU',
    nonRetailSourcesLine: (stores) => `Đã đối chiếu từ ${stores} nguồn tin cậy`,
    nonRetailTrackingLine: 'Đang theo dõi dữ liệu thị trường độc lập',
    unpricedEntityBoxLabel: 'THÔNG TIN ĐÁNH GIÁ & GIÁ THAM KHẢO',
    unpricedEntityValue: 'Chưa niêm yết giá',
    nonRetailCommunityFocusLine: 'Tập trung đánh giá thực tế từ cộng đồng',
    nonRetailAutomatedFocusLine:
      'Tập trung đánh giá cộng đồng & benchmark tự động',
    orgTrustBoxLabel: 'ĐIỂM UY TÍN TỔNG HỢP (THANG 5 SAO)',
    orgAutomatedTrustBoxLabel: 'ĐIỂM UY TÍN TỔNG HỢP (THANG 5 SAO)',
    orgReviewSplitLine: (authenticCount, filteredCount, authenticPct) =>
      `${authenticCount} đánh giá thật · ${filteredCount} đã lọc (${authenticPct}% tin cậy)`,
    filteredNoisePill: (count) => `Đã lọc ${count} đánh giá nhiễu`,
    independentAuditPill: 'Kiểm chứng độc lập 6 trục v2',
    outOfStock: 'Hiện chưa có nơi bán còn hàng',
    spreadLine: (stores, spreadPrice) =>
      `Chênh lệch giữa ${stores} nơi bán: tới ${spreadPrice}`,
    noSpreadLine: (stores) =>
      stores > 0
        ? `Đã đối chiếu trực tiếp trên ${stores}/${TOTAL_TRACKED_PLATFORMS} hệ thống bán lẻ`
        : 'Đang theo dõi biến động lịch sử giá độc lập',
    bayesianNote: '(Bayes)',
    unratedPill: 'Chưa đủ đánh giá',
    expertLabel: 'Chuyên gia',
    automatedBenchmarkLabel: 'Điểm benchmark tự động',
    authenticPctPill: (pct, count) =>
      `${pct}% đánh giá thật (${count} mẫu 6 trục v2)`,
    collectingReviewsPill: 'Đang lọc đánh giá thật (6 trục v2)',
    zeroTrapsPill: '0 bẫy nâng giá gốc',
    trapDetectedPill: (pct) =>
      pct ? `Phát hiện giá gốc ảo +${pct}%` : 'Cảnh báo nâng giá gốc',
    footerIndependent:
      'Dữ liệu độc lập - Điểm số không chịu ảnh hưởng bởi hoa hồng',
    versusWinnerBadge: (name) => `Dẫn điểm tổng: ${name}`,
    versusTieBadge: 'Cân tài cân sức (hòa điểm tổng)',
    versusScoreLabel: 'Điểm tổng hợp',
    versusUnrated: 'Chưa chấm',
    versusCriteriaWins: (count) => `Thắng ${count} tiêu chí`,
    versusFloorLabel: (stores) =>
      `Giá đáy (${stores}/${TOTAL_TRACKED_PLATFORMS} sàn)`,
    versusReferencePriceLabel: 'Giá tham khảo',
    versusReferenceRateLabel: 'Lãi suất tham khảo',
    versusCommunityReviewsLabel: 'Đánh giá cộng đồng',
    versusAuthenticReviewsValue: (count) => `${count} đánh giá thật`,
    versusIndependentEntity: 'Kiểm chứng độc lập',
    unpricedVersusValue: 'Chưa niêm yết',
    versusFallbackPlace: 'ĐỊA ĐIỂM',
    versusFallbackService: 'DỊCH VỤ',
    versusLeadingTag: 'DẪN ĐẦU',
    dealsHeadline: `Săn đáy giá thật trên ${TOTAL_TRACKED_PLATFORMS} chuỗi bán lẻ`,
    dealsSubheadline:
      'Tự động đối chiếu trung vị thị trường, vạch trần chiêu nâng giá gốc gạch ngang.',
    dealsKpiGenuine: 'Deal đáy giá thật',
    dealsKpiTraps: 'Bẫy sale ảo bị lộ',
    dealsKpiOffers: 'Tin bán đã đối chiếu',
    dealsTopListLabel: 'ĐÁY GIÁ THẬT NỔI BẬT HIỆN TẠI',
    dealsSavingsBadge: (pct) => `-${pct}% so với trung vị`,
    dealsEmptyHint: `Hệ thống đang quét liên tục ${TOTAL_TRACKED_PLATFORMS} chuỗi bán lẻ Việt Nam.`,
    headerCombo: (itemCount) =>
      `TỐI ƯU GIỎ COMBO ${itemCount} MÓN (${TOTAL_TRACKED_PLATFORMS} CHUỖI)`,
    comboBadgeSavings: (amount, pct) =>
      pct ? `Tiết kiệm -${amount} (-${pct}%)` : `Tiết kiệm -${amount}`,
    comboBadgeSingleOptimal: '1 cửa hàng đã tối ưu nhất',
    comboBadgeMultiOnly: 'Chỉ có phương án tách đa sàn',
    comboBadgeUnavailable: 'Chưa có tổ hợp đạt bộ lọc',
    comboFilterOfficial: 'Chỉ Official Mall',
    comboFilterAllSellers: 'Tất cả nơi bán',
    comboFilterMinTrust: (trust) => `Trust >= ${trust}/100`,
    comboFilterMaxStores: (stores) => `<= ${stores} shop`,
    comboFilterShipping: (amount) => `Ship ${amount}/đơn`,
    comboPlanATitle: 'PHƯƠNG ÁN A - 1 CỬA HÀNG',
    comboPlanBTitle: 'PHƯƠNG ÁN B - TỐI ƯU ĐA SÀN',
    comboPlanAEmpty: (itemCount) =>
      `Chưa có 1 cửa hàng gom đủ ${itemCount} món đạt lọc`,
    comboPlanBEmpty: 'Không có tổ hợp đa sàn đạt bộ lọc hiện tại',
    comboPlanStoresMeta: (stores, safeCount) =>
      `${stores} chuỗi - ${safeCount}/${stores} Verified Safe`,
    comboPlanAvgTrust: (score) => `Trust TB ${score}/100`,
    comboPlanBreakdown: (subtotal, shipping) =>
      `Hàng ${subtotal} + Ship ${shipping}`,
    comboFooterNote: (stamp) =>
      stamp
        ? `${stamp} - Đã lọc giá mồi & hết hàng`
        : 'Dữ liệu độc lập - Đã lọc giá mồi & hết hàng',
    headerBusiness: 'DANH BẠ DOANH NGHIỆP ĐÃ XÁC MINH',
    businessVerifiedBadge: 'Doanh nghiệp đã xác minh',
    businessDomainVerifiedPill: 'Tên miền đã xác thực',
    businessRatingBoxLabel: 'ĐÁNH GIÁ TỔ CHỨC (THANG 5 SAO)',
    businessProfileBoxLabel: 'HỒ SƠ DOANH NGHIỆP CÔNG KHAI',
    businessReviewsCount: (_count, formatted) => `${formatted} đánh giá`,
    businessUnratedHeadline: 'Chưa đủ đánh giá',
    businessUnratedSubtitle: 'Hồ sơ doanh nghiệp minh bạch trên Rate.vn',
    businessListingsCountPill: (_count, formatted) =>
      `${formatted} mục liên kết đã duyệt`,
    businessDirectoryPill: 'Hồ sơ xác minh độc lập',
  },
  en: {
    headerAudit22: `VERIFIED ACROSS ${TOTAL_TRACKED_PLATFORMS} RETAIL CHAINS`,
    headerOrganization: 'INDEPENDENT ENTITY AUDIT',
    headerPlace: 'INDEPENDENT PLACE AUDIT',
    headerService: 'INDEPENDENT SERVICE AUDIT',
    headerVersus: '1V1 HEAD-TO-HEAD AUDIT',
    headerDeals: `MULTI-STORE DEAL RADAR (${TOTAL_TRACKED_PLATFORMS} CHAINS)`,
    radarFloor: (pct) =>
      pct ? `Cross-platform floor (-${pct}%)` : 'Cross-platform floor',
    radarBelowMedian: (pct) =>
      pct ? `Below market median (-${pct}%)` : 'Below market median',
    radarFakeTrap: (pct) =>
      pct ? `Fake sale warning (+${pct}%)` : 'Fake sale warning',
    radarVerified: 'Verified price audit',
    radarEntityVerified: 'Verified entity audit',
    floorPriceLabel: (stores) =>
      `VERIFIED FLOOR PRICE (${stores}/${TOTAL_TRACKED_PLATFORMS} STORES)`,
    nonRetailReferencePriceLabel: 'VERIFIED REFERENCE PRICE',
    serviceReferenceRateLabel: 'VERIFIED REFERENCE RATE',
    nonRetailSourcesLine: (stores) =>
      `Cross-checked across ${stores} verified listings`,
    nonRetailTrackingLine: 'Independent market data tracking active',
    unpricedEntityBoxLabel: 'COMMUNITY RATING & REFERENCE INFO',
    unpricedEntityValue: 'Reference price not listed',
    nonRetailCommunityFocusLine: 'Community & expert audit active',
    nonRetailAutomatedFocusLine: 'Community & automated benchmark active',
    orgTrustBoxLabel: 'COMMUNITY & EXPERT TRUST RATING (5-STAR SCALE)',
    orgAutomatedTrustBoxLabel:
      'COMMUNITY & AUTOMATED BENCHMARK RATING (5-STAR SCALE)',
    orgReviewSplitLine: (authenticCount, filteredCount, authenticPct) =>
      `${authenticCount} authentic · ${filteredCount} filtered (${authenticPct}% genuine)`,
    filteredNoisePill: (count) => `${count} noisy reviews filtered`,
    independentAuditPill: 'Independent 6-axis v2 audit',
    outOfStock: 'Currently out of stock across tracked stores',
    spreadLine: (stores, spreadPrice) =>
      `Price gap across ${stores} sellers: up to ${spreadPrice}`,
    noSpreadLine: (stores) =>
      stores > 0
        ? `Cross-checked across ${stores}/${TOTAL_TRACKED_PLATFORMS} retail chains`
        : 'Independent historical price tracking active',
    bayesianNote: '(Bayes)',
    unratedPill: 'Not enough ratings yet',
    expertLabel: 'Expert',
    automatedBenchmarkLabel: 'Automated benchmark score',
    authenticPctPill: (pct, count) =>
      `${pct}% genuine reviews (${count} v2 6-axis)`,
    collectingReviewsPill: 'AI 6-axis review filter active',
    zeroTrapsPill: '0 inflated list-price traps',
    trapDetectedPill: (pct) =>
      pct ? `Inflated list-price trap +${pct}%` : 'Inflated list-price warning',
    footerIndependent: 'Independent data - Scores unaffected by commissions',
    versusWinnerBadge: (name) => `Overall leader: ${name}`,
    versusTieBadge: 'Dead heat (tied overall score)',
    versusScoreLabel: 'Overall score',
    versusUnrated: 'Unrated',
    versusCriteriaWins: (count) =>
      count === 1 ? '1 criterion win' : `${count} criterion wins`,
    versusFloorLabel: (stores) =>
      `Floor (${stores}/${TOTAL_TRACKED_PLATFORMS} stores)`,
    versusReferencePriceLabel: 'Reference price',
    versusReferenceRateLabel: 'Reference rate',
    versusCommunityReviewsLabel: 'Community reviews',
    versusAuthenticReviewsValue: (count) => `${count} authentic reviews`,
    versusIndependentEntity: 'Independent audit',
    unpricedVersusValue: 'Price not listed',
    versusFallbackPlace: 'PLACE',
    versusFallbackService: 'SERVICE',
    versusLeadingTag: 'LEADER',
    dealsHeadline: `Verified floor deals across ${TOTAL_TRACKED_PLATFORMS} retail chains`,
    dealsSubheadline:
      'Cross-checked against market medians to expose inflated strikethrough discounts.',
    dealsKpiGenuine: 'Verified floor deals',
    dealsKpiTraps: 'Fake-sale traps exposed',
    dealsKpiOffers: 'Listings audited',
    dealsTopListLabel: 'TOP VERIFIED FLOOR DEALS',
    dealsSavingsBadge: (pct) => `-${pct}% vs median`,
    dealsEmptyHint: `Continuously auditing ${TOTAL_TRACKED_PLATFORMS} Vietnamese retail chains.`,
    headerCombo: (itemCount) =>
      `COMBO CART OPTIMIZER (${itemCount} ITEMS, ${TOTAL_TRACKED_PLATFORMS} CHAINS)`,
    comboBadgeSavings: (amount, pct) =>
      pct ? `Save -${amount} (-${pct}%)` : `Save -${amount}`,
    comboBadgeSingleOptimal: 'Single store already optimal',
    comboBadgeMultiOnly: 'Multi-store split only',
    comboBadgeUnavailable: 'No valid combo for filters',
    comboFilterOfficial: 'Official Mall only',
    comboFilterAllSellers: 'All sellers',
    comboFilterMinTrust: (trust) => `Trust >= ${trust}/100`,
    comboFilterMaxStores: (stores) =>
      `<= ${stores} ${stores === 1 ? 'store' : 'stores'}`,
    comboFilterShipping: (amount) => `Ship ${amount}/order`,
    comboPlanATitle: 'PLAN A - SINGLE STORE',
    comboPlanBTitle: 'PLAN B - MULTI-STORE OPTIMAL',
    comboPlanAEmpty: (itemCount) =>
      `No single store covers all ${itemCount} items under filters`,
    comboPlanBEmpty: 'No multi-store split matches current filters',
    comboPlanStoresMeta: (stores, safeCount) =>
      `${stores} ${stores === 1 ? 'store' : 'stores'} - ${safeCount}/${stores} Verified Safe`,
    comboPlanAvgTrust: (score) => `Avg trust ${score}/100`,
    comboPlanBreakdown: (subtotal, shipping) =>
      `Items ${subtotal} + Ship ${shipping}`,
    comboFooterNote: (stamp) =>
      stamp
        ? `${stamp} - Bait & sold-out filtered`
        : 'Independent data - Bait & sold-out filtered',
    headerBusiness: 'VERIFIED BUSINESS DIRECTORY',
    businessVerifiedBadge: 'Verified Business',
    businessDomainVerifiedPill: 'Domain Verified',
    businessRatingBoxLabel: 'ORGANIZATION RATING (5-STAR SCALE)',
    businessProfileBoxLabel: 'PUBLIC BUSINESS PROFILE',
    businessReviewsCount: (count, formatted) =>
      count === 1 ? '1 review' : `${formatted} reviews`,
    businessUnratedHeadline: 'Not enough ratings yet',
    businessUnratedSubtitle: 'Transparent business profile on Rate.vn',
    businessListingsCountPill: (count, formatted) =>
      count === 1 ? '1 approved listing' : `${formatted} approved listings`,
    businessDirectoryPill: 'Independent verified profile',
  },
  cs: {
    headerAudit22: `OVĚŘENO NAPŘÍČ ${TOTAL_TRACKED_PLATFORMS} OBCHODY`,
    headerOrganization: 'NEZÁVISLÝ AUDIT SUBJEKTU',
    headerPlace: 'NEZÁVISLÝ AUDIT MÍSTA',
    headerService: 'NEZÁVISLÝ AUDIT SLUŽBY',
    headerVersus: 'PŘÍMÝ SOUBOJ 1V1',
    headerDeals: `DEAL RADAR (${TOTAL_TRACKED_PLATFORMS} ŘETĚZCŮ)`,
    radarFloor: (pct) =>
      pct ? `Minimum napříč trhem (-${pct} %)` : 'Minimum napříč trhem',
    radarBelowMedian: (pct) =>
      pct ? `Pod mediánem (-${pct} %)` : 'Pod mediánem',
    radarFakeTrap: (pct) =>
      pct ? `Varování falešná sleva (+${pct} %)` : 'Varování falešná sleva',
    radarVerified: 'Ověřený cenový audit',
    radarEntityVerified: 'Ověřený subjekt',
    floorPriceLabel: (stores) =>
      `NEJNIŽŠÍ OVĚŘENÁ CENA (${stores}/${TOTAL_TRACKED_PLATFORMS} OBCHODŮ)`,
    nonRetailReferencePriceLabel: 'OVĚŘENÁ REFERENČNÍ CENA',
    serviceReferenceRateLabel: 'OVĚŘENÁ REFERENČNÍ SAZBA',
    nonRetailSourcesLine: (stores) => `Ověřeno napříč ${stores} zdroji`,
    nonRetailTrackingLine: 'Nezávislé sledování tržních dat',
    unpricedEntityBoxLabel: 'HODNOCENÍ A REFERENČNÍ ÚDAJE',
    unpricedEntityValue: 'Referenční cena neuvedena',
    nonRetailCommunityFocusLine: 'Aktivní hodnocení komunity a expertů',
    nonRetailAutomatedFocusLine:
      'Aktivní hodnocení komunity a automatický benchmark',
    orgTrustBoxLabel: 'HODNOCENÍ DŮVĚRYHODNOSTI (5HVĚZDIČKOVÁ ŠKÁLA)',
    orgAutomatedTrustBoxLabel: 'HODNOCENÍ DŮVĚRYHODNOSTI (5HVĚZDIČKOVÁ ŠKÁLA)',
    orgReviewSplitLine: (authenticCount, filteredCount, authenticPct) =>
      `${authenticCount} pravých · ${filteredCount} vyfiltrováno (${authenticPct} %)`,
    filteredNoisePill: (count) => `${count} šumových recenzí odfiltrováno`,
    independentAuditPill: 'Nezávislý 6osý audit v2',
    outOfStock: 'Momentálně vyprodáno u sledovaných prodejců',
    spreadLine: (stores, spreadPrice) =>
      `Cenový rozdíl mezi ${stores} prodejci: až ${spreadPrice}`,
    noSpreadLine: (stores) =>
      stores > 0
        ? `Ověřeno napříč ${stores}/${TOTAL_TRACKED_PLATFORMS} prodejními sítěmi`
        : 'Nezávislé sledování cenové historie',
    bayesianNote: '(Bayes)',
    unratedPill: 'Zatím málo hodnocení',
    expertLabel: 'Experti',
    automatedBenchmarkLabel: 'Automatické benchmarkové skóre',
    authenticPctPill: (pct, count) =>
      `${pct} % pravých recenzí (${count} 6osých v2)`,
    collectingReviewsPill: 'Aktivní 6osý filtr falešných recenzí',
    zeroTrapsPill: '0 pastí s umělou původní cenou',
    trapDetectedPill: (pct) =>
      pct ? `Uměle navýšená cena +${pct} %` : 'Varování umělá sleva',
    footerIndependent: 'Nezávislá data - Hodnocení bez vlivu provizí',
    versusWinnerBadge: (name) => `Celkový vítěz: ${name}`,
    versusTieBadge: 'Vyrovnaný souboj (shodné skóre)',
    versusScoreLabel: 'Celkové skóre',
    versusUnrated: 'Nehodnoceno',
    versusCriteriaWins: (count) =>
      count === 1 ? 'Výhra v 1 kritériu' : `Výhra v ${count} kritériích`,
    versusFloorLabel: (stores) =>
      `Minimum (${stores}/${TOTAL_TRACKED_PLATFORMS} obchodů)`,
    versusReferencePriceLabel: 'Referenční cena',
    versusReferenceRateLabel: 'Referenční sazba',
    versusCommunityReviewsLabel: 'Recenze komunity',
    versusAuthenticReviewsValue: (count) => `${count} pravých recenzí`,
    versusIndependentEntity: 'Nezávislý audit',
    unpricedVersusValue: 'Cena neuvedena',
    versusFallbackPlace: 'MÍSTO',
    versusFallbackService: 'SLUŽBA',
    versusLeadingTag: 'VÍTĚZ',
    dealsHeadline: `Ověřená cenová minima napříč ${TOTAL_TRACKED_PLATFORMS} obchody`,
    dealsSubheadline:
      'Automatické porovnání s tržním mediánem odhaluje falešné přeškrtnuté slevy.',
    dealsKpiGenuine: 'Ověřené slevy',
    dealsKpiTraps: 'Odhalené falešné slevy',
    dealsKpiOffers: 'Zkontrolované nabídky',
    dealsTopListLabel: 'NEJLEPŠÍ OVĚŘENÉ NABÍDKY',
    dealsSavingsBadge: (pct) => `-${pct} % oproti mediánu`,
    dealsEmptyHint: `Průběžná kontrola cen napříč ${TOTAL_TRACKED_PLATFORMS} prodejci.`,
    headerCombo: (itemCount) =>
      `KOMBINOVANÝ KOŠÍK (${itemCount} ${csPlural(itemCount, 'POLOŽKA', 'POLOŽKY', 'POLOŽEK')}, ${TOTAL_TRACKED_PLATFORMS} SÍTÍ)`,
    comboBadgeSavings: (amount, pct) =>
      pct ? `Úspora -${amount} (-${pct} %)` : `Úspora -${amount}`,
    comboBadgeSingleOptimal: 'Jeden obchod už je nejvýhodnější',
    comboBadgeMultiOnly: 'Dostupné jen rozdělení mezi obchody',
    comboBadgeUnavailable: 'Pro zvolené filtry není kombinace',
    comboFilterOfficial: 'Jen Official Mall',
    comboFilterAllSellers: 'Všichni prodejci',
    comboFilterMinTrust: (trust) => `Důvěra >= ${trust}/100`,
    comboFilterMaxStores: (stores) =>
      `<= ${stores} ${csPlural(stores, 'obchod', 'obchody', 'obchodů')}`,
    comboFilterShipping: (amount) => `Doprava ${amount}/obj.`,
    comboPlanATitle: 'PLÁN A - 1 OBCHOD',
    comboPlanBTitle: 'PLÁN B - OPTIMÁLNÍ ROZDĚLENÍ',
    comboPlanAEmpty: (itemCount) =>
      `Žádný 1 obchod nemá skladem všech ${itemCount} položek`,
    comboPlanBEmpty: 'Žádná kombinace obchodů nesplňuje filtry',
    comboPlanStoresMeta: (stores, safeCount) =>
      `${stores} ${csPlural(stores, 'obchod', 'obchody', 'obchodů')} - ${safeCount}/${stores} Verified Safe`,
    comboPlanAvgTrust: (score) => `Prům. důvěra ${score}/100`,
    comboPlanBreakdown: (subtotal, shipping) =>
      `Zboží ${subtotal} + Doprava ${shipping}`,
    comboFooterNote: (stamp) =>
      stamp
        ? `${stamp} - Ověřená dostupnost`
        : 'Nezávislá data - Ověřená dostupnost',
    headerBusiness: 'OVĚŘENÝ ADRESÁŘ FIREM',
    businessVerifiedBadge: 'Ověřená firma',
    businessDomainVerifiedPill: 'Ověřená doména',
    businessRatingBoxLabel: 'HODNOCENÍ ORGANIZACE (5HVĚZDIČKOVÁ ŠKÁLA)',
    businessProfileBoxLabel: 'VEŘEJNÝ PROFIL FIRMY',
    businessReviewsCount: (_count, formatted) => `${formatted} hodnocení`,
    businessUnratedHeadline: 'Zatím málo hodnocení',
    businessUnratedSubtitle: 'Transparentní profil firmy na Rate.vn',
    businessListingsCountPill: (count, formatted) =>
      `${formatted} ${csPlural(count, 'schválená položka', 'schválené položky', 'schválených položek')}`,
    businessDirectoryPill: 'Nezávisle ověřený profil',
  },
};

function renderHeaderBar(params: {
  readonly eyebrow: string;
  readonly badgeText: string;
  readonly badgeTone: 'green' | 'red' | 'amber' | 'blue';
  readonly isPortrait: boolean;
}) {
  const toneColors =
    params.badgeTone === 'green'
      ? {
          bg: 'rgba(52, 211, 153, 0.14)',
          border: 'rgba(52, 211, 153, 0.45)',
          fg: '#34d399',
        }
      : params.badgeTone === 'amber'
        ? {
            bg: 'rgba(251, 191, 36, 0.15)',
            border: 'rgba(251, 191, 36, 0.48)',
            fg: '#fbbf24',
          }
        : params.badgeTone === 'red'
          ? {
              bg: 'rgba(255, 46, 41, 0.16)',
              border: 'rgba(255, 46, 41, 0.5)',
              fg: '#ff6b68',
            }
          : {
              bg: 'rgba(96, 165, 250, 0.14)',
              border: 'rgba(96, 165, 250, 0.45)',
              fg: '#60a5fa',
            };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: params.isPortrait ? 'column' : 'row',
        justifyContent: 'space-between',
        alignItems: params.isPortrait ? 'flex-start' : 'center',
        gap: params.isPortrait ? 18 : 16,
        width: '100%',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 14,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: '#FF2E29',
            color: '#ffffff',
            fontWeight: 800,
            fontSize: params.isPortrait ? 24 : 20,
            padding: params.isPortrait ? '8px 18px' : '6px 14px',
            borderRadius: 10,
            letterSpacing: '0.03em',
          }}
        >
          RATE.VN
        </div>
        <div
          style={{
            display: 'flex',
            color: '#94a3b8',
            fontSize: params.isPortrait ? 21 : 18,
            fontWeight: 700,
            letterSpacing: '0.04em',
          }}
        >
          {sanitizeOgCardText(params.eyebrow, 80)}
        </div>
      </div>

      {params.badgeText ? (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            background: toneColors.bg,
            border: `1.5px solid ${toneColors.border}`,
            color: toneColors.fg,
            borderRadius: 9999,
            padding: params.isPortrait ? '10px 22px' : '8px 18px',
            fontSize: params.isPortrait ? 22 : 18,
            fontWeight: 700,
          }}
        >
          {sanitizeOgCardText(params.badgeText, 64)}
        </div>
      ) : null}
    </div>
  );
}

function renderFooterBar(params: {
  readonly canonicalPath: string;
  readonly note: string;
  readonly isPortrait: boolean;
}) {
  return (
    <div
      style={{
        display: 'flex',
        flexDirection: params.isPortrait ? 'column' : 'row',
        justifyContent: 'space-between',
        alignItems: params.isPortrait ? 'flex-start' : 'center',
        gap: params.isPortrait ? 10 : 16,
        width: '100%',
        paddingTop: params.isPortrait ? 24 : 16,
        borderTop: '1px solid rgba(255, 255, 255, 0.1)',
      }}
    >
      <div
        style={{
          display: 'flex',
          color: '#e2e8f0',
          fontSize: params.isPortrait ? 22 : 18,
          fontWeight: 700,
        }}
      >
        {sanitizeOgCardText(`rate.vn${params.canonicalPath}`, 90)}
      </div>
      <div
        style={{
          display: 'flex',
          color: '#94a3b8',
          fontSize: params.isPortrait ? 20 : 17,
          fontWeight: 500,
        }}
      >
        {sanitizeOgCardText(params.note, 80)}
      </div>
    </div>
  );
}

function renderProductCardElement(
  data: ProductTruthCardData,
  locale: OgTruthCardLocale,
  isPortrait: boolean
) {
  const copy = OG_COPY[locale];
  const entityType = resolveOgEntityType(data.entityType, data.categoryPath);
  const isOrganization = entityType === 'organization';
  const isPlace = entityType === 'place';
  const isService = entityType === 'service';
  const isNonRetail = isOrganization || isPlace || isService;

  const rawBrand =
    isNonRetail && isGenericOgBrandPlaceholder(data.brand)
      ? ''
      : typeof data.brand === 'string'
        ? data.brand
        : '';
  const safeBrand = sanitizeOgCardText(rawBrand.toUpperCase(), 40);
  const safeName = resolveOgCardName(
    data.name,
    data.categoryPath,
    data.entityType,
    locale,
    isPortrait ? 90 : 72,
    { brand: data.brand, slug: data.slug, location: data.locationLabel }
  );
  const orgCategoryLabel = resolveOgOrganizationCategoryLabel(
    data.categoryPath,
    locale
  );
  const placeOrServiceCategoryLabel =
    isPlace || isService
      ? resolveOgPlaceOrServiceCategoryLabel(data.categoryPath, locale)
      : '';
  const eyebrowCandidate = isOrganization
    ? safeBrand && safeBrand !== safeName.toUpperCase()
      ? safeBrand
      : sanitizeOgCardText(orgCategoryLabel.toUpperCase(), 40)
    : isPlace || isService
      ? safeBrand && safeBrand !== safeName.toUpperCase()
        ? safeBrand
        : placeOrServiceCategoryLabel
          ? sanitizeOgCardText(placeOrServiceCategoryLabel.toUpperCase(), 40)
          : ''
      : safeBrand;
  // A card whose name fell back to the category label does not repeat it as the eyebrow.
  const eyebrowLabel =
    eyebrowCandidate.toUpperCase() === safeName.toUpperCase()
      ? ''
      : eyebrowCandidate;

  const safeStores = Math.min(
    TOTAL_TRACKED_PLATFORMS,
    clampSafeCount(data.sellerCount, TOTAL_TRACKED_PLATFORMS)
  );
  const productCurrency = resolveListingPriceCurrency({
    categorySlug: data.categoryPath,
    currency: data.currency,
  });
  const minPrice = isOrganization
    ? 0
    : clampSafePriceValue(data.minPriceVnd, productCurrency);
  const maxPrice = isOrganization
    ? 0
    : clampSafePriceValue(data.maxPriceVnd, productCurrency);
  const rawSpread =
    minPrice > 0 && maxPrice > minPrice ? maxPrice - minPrice : 0;
  const spreadValue =
    productCurrency === 'PCT'
      ? Math.round(rawSpread * 100) / 100
      : Math.round(rawSpread);

  const formattedFloor =
    minPrice > 0
      ? formatOgListingPrice(minPrice, locale, {
          currency: productCurrency,
          categorySlug: data.categoryPath,
        })
      : copy.outOfStock;
  const spreadText =
    spreadValue > 0
      ? copy.spreadLine(
          Math.max(2, safeStores),
          formatOgListingPrice(spreadValue, locale, {
            currency: productCurrency,
            categorySlug: data.categoryPath,
            includeUnitSuffix: false,
          })
        )
      : isNonRetail
        ? safeStores > 0
          ? copy.nonRetailSourcesLine(safeStores)
          : copy.nonRetailTrackingLine
        : copy.noSpreadLine(safeStores);

  const savingsPctStr =
    data.savingsPct > 0
      ? formatPlainPercent(clampSafePct(data.savingsPct).toFixed(1), locale)
      : '';
  const fakeMarkupStr =
    data.fakeMarkupPct > 0
      ? formatPlainPercent(clampSafePct(data.fakeMarkupPct).toFixed(1), locale)
      : '';

  const headerEyebrow = isOrganization
    ? copy.headerOrganization
    : isPlace
      ? copy.headerPlace
      : isService
        ? copy.headerService
        : copy.headerAudit22;

  const radarBadge = isOrganization
    ? { text: orgCategoryLabel, tone: 'blue' as const }
    : (isPlace || isService) && minPrice <= 0 && data.radarKind === 'verified'
      ? { text: copy.radarEntityVerified, tone: 'blue' as const }
      : data.radarKind === 'multi_platform_floor'
        ? { text: copy.radarFloor(savingsPctStr), tone: 'green' as const }
        : data.radarKind === 'below_median'
          ? {
              text: copy.radarBelowMedian(savingsPctStr),
              tone: 'green' as const,
            }
          : data.radarKind === 'fake_sale_trap'
            ? {
                text: copy.radarFakeTrap(fakeMarkupStr),
                tone: 'amber' as const,
              }
            : { text: copy.radarVerified, tone: 'blue' as const };

  const userScoreStr = formatOgScore5(data.userScore5, locale);

  // Stars on the 5-star scale, never the stored 0-10 number (DOS/Rate#2062).
  const expert5 = expertScore10ToStars5(data.expertScore10);
  const expertScoreStr = expert5 != null ? formatOgScore5(expert5, locale) : '';

  const authCount = clampSafeCount(data.authenticReviews);
  const filtCount = clampSafeCount(data.filteredReviews);
  const totalAnalyzed = authCount + filtCount;
  const authenticPct =
    totalAnalyzed > 0
      ? Math.min(
          100,
          Math.max(0, Math.round((authCount / totalAnalyzed) * 100))
        )
      : 0;
  const reviewTrustLabel =
    totalAnalyzed > 0
      ? copy.authenticPctPill(authenticPct, formatNumber(authCount, locale))
      : copy.collectingReviewsPill;

  const reviewSplitLine =
    totalAnalyzed > 0
      ? copy.orgReviewSplitLine(
          formatNumber(authCount, locale),
          formatNumber(filtCount, locale),
          authenticPct
        )
      : '';

  const heroBoxLabel = isOrganization
    ? data.isAutomatedBenchmark
      ? copy.orgAutomatedTrustBoxLabel
      : copy.orgTrustBoxLabel
    : isNonRetail
      ? minPrice > 0
        ? productCurrency === 'PCT'
          ? copy.serviceReferenceRateLabel
          : copy.nonRetailReferencePriceLabel
        : copy.unpricedEntityBoxLabel
      : copy.floorPriceLabel(safeStores);

  const heroBoxPrimary = isOrganization
    ? copy.unratedPill
    : isNonRetail && minPrice <= 0
      ? copy.unpricedEntityValue
      : formattedFloor;

  const heroBoxPrimaryActive = isOrganization
    ? Boolean(userScoreStr || expertScoreStr)
    : minPrice > 0;

  const heroBoxSecondary = isOrganization
    ? reviewSplitLine || copy.collectingReviewsPill
    : isNonRetail && minPrice <= 0
      ? reviewSplitLine ||
        (data.isAutomatedBenchmark
          ? copy.nonRetailAutomatedFocusLine
          : copy.nonRetailCommunityFocusLine)
      : spreadText;
  const expertRatingPrefix = data.isAutomatedBenchmark
    ? copy.automatedBenchmarkLabel
    : copy.expertLabel;

  const suppressRetailTrapPill =
    isOrganization || (isNonRetail && minPrice <= 0 && !data.hasFakeSaleTrap);
  const thirdPillIsWarning = !suppressRetailTrapPill && data.hasFakeSaleTrap;
  const thirdPillLabel = suppressRetailTrapPill
    ? filtCount > 0
      ? copy.filteredNoisePill(formatNumber(filtCount, locale))
      : copy.independentAuditPill
    : data.hasFakeSaleTrap
      ? copy.trapDetectedPill(fakeMarkupStr)
      : copy.zeroTrapsPill;

  const cleanCatPath = data.categoryPath.startsWith('/')
    ? data.categoryPath
    : `/${data.categoryPath}`;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        width: '100%',
        height: '100%',
        backgroundColor: '#0f1113',
        backgroundImage:
          'radial-gradient(circle at 88% 14%, rgba(255, 46, 41, 0.16), transparent 44%), radial-gradient(circle at 12% 88%, rgba(52, 211, 153, 0.1), transparent 42%)',
        color: '#f8fafc',
        padding: isPortrait ? '64px 56px' : '44px 56px',
        boxSizing: 'border-box',
        overflow: 'hidden',
      }}
    >
      {renderHeaderBar({
        eyebrow: headerEyebrow,
        badgeText: radarBadge.text,
        badgeTone: radarBadge.tone,
        isPortrait,
      })}

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: isPortrait ? 28 : 18,
          width: '100%',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: isPortrait ? 10 : 6,
          }}
        >
          {eyebrowLabel ? (
            <div
              style={{
                display: 'flex',
                color: '#FF2E29',
                fontSize: isPortrait ? 22 : 17,
                fontWeight: 800,
                letterSpacing: '0.08em',
              }}
            >
              {eyebrowLabel}
            </div>
          ) : null}
          <div
            style={{
              display: 'flex',
              color: '#ffffff',
              fontSize: isPortrait ? 52 : 44,
              fontWeight: 800,
              lineHeight: 1.16,
              letterSpacing: '-0.02em',
            }}
          >
            {safeName}
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: isPortrait ? 16 : 10,
            background: '#161a1e',
            border: '1.5px solid rgba(255, 255, 255, 0.12)',
            borderRadius: 22,
            padding: isPortrait ? '34px 36px' : '22px 30px',
          }}
        >
          <div
            style={{
              display: 'flex',
              color: '#94a3b8',
              fontSize: isPortrait ? 20 : 16,
              fontWeight: 700,
              letterSpacing: '0.05em',
            }}
          >
            {sanitizeOgCardText(heroBoxLabel, 90)}
          </div>
          <div
            style={{
              display: 'flex',
              flexDirection: isPortrait ? 'column' : 'row',
              alignItems: isPortrait
                ? 'flex-start'
                : isOrganization && heroBoxPrimaryActive
                  ? 'center'
                  : 'baseline',
              justifyContent: 'space-between',
              gap: isPortrait ? 12 : 20,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                flexShrink: 0,
                color: heroBoxPrimaryActive ? '#34d399' : '#cbd5e1',
                fontSize: heroBoxPrimaryActive
                  ? isPortrait
                    ? 58
                    : 48
                  : isPortrait
                    ? 32
                    : 28,
                fontWeight: 800,
                letterSpacing: '-0.02em',
              }}
            >
              {isOrganization && userScoreStr ? (
                <OgStarRating
                  score={userScoreStr}
                  iconSize={isPortrait ? 48 : 40}
                  gap={isPortrait ? 14 : 12}
                />
              ) : isOrganization && expertScoreStr ? (
                <OgStarRating
                  prefix={expertRatingPrefix}
                  score={expertScoreStr}
                  iconSize={isPortrait ? 48 : 40}
                  gap={isPortrait ? 14 : 12}
                />
              ) : (
                sanitizeOgCardText(heroBoxPrimary, 60)
              )}
            </div>
            <div
              style={{
                display: 'flex',
                color: '#cbd5e1',
                fontSize: isPortrait ? 24 : 20,
                fontWeight: 600,
              }}
            >
              {sanitizeOgCardText(heroBoxSecondary, 85)}
            </div>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: isPortrait ? 'column' : 'row',
            flexWrap: 'wrap',
            gap: isPortrait ? 16 : 12,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: isPortrait ? 10 : 8,
              background: 'rgba(255, 46, 41, 0.15)',
              border: '1.5px solid rgba(255, 46, 41, 0.48)',
              color: '#ff8582',
              borderRadius: 14,
              padding: isPortrait ? '16px 24px' : '10px 18px',
              fontSize: isPortrait ? 24 : 19,
              fontWeight: 700,
            }}
          >
            {userScoreStr ? (
              <OgStarRating
                score={userScoreStr}
                iconSize={isPortrait ? 20 : 16}
                gap={isPortrait ? 8 : 6}
                suffix={copy.bayesianNote}
              />
            ) : (
              <div style={{ display: 'flex' }}>
                {sanitizeOgCardText(copy.unratedPill, 36)}
              </div>
            )}
            {expertScoreStr ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: isPortrait ? 10 : 8,
                }}
              >
                <div style={{ display: 'flex' }}>
                  {sanitizeOgCardText('·', 4)}
                </div>
                <OgStarRating
                  prefix={expertRatingPrefix}
                  score={expertScoreStr}
                  iconSize={isPortrait ? 20 : 16}
                  gap={isPortrait ? 8 : 6}
                />
              </div>
            ) : null}
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              background: 'rgba(96, 165, 250, 0.14)',
              border: '1.5px solid rgba(96, 165, 250, 0.42)',
              color: '#93c5fd',
              borderRadius: 14,
              padding: isPortrait ? '16px 24px' : '10px 18px',
              fontSize: isPortrait ? 24 : 19,
              fontWeight: 700,
            }}
          >
            {sanitizeOgCardText(reviewTrustLabel, 72)}
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              background: thirdPillIsWarning
                ? 'rgba(251, 191, 36, 0.14)'
                : 'rgba(192, 132, 252, 0.14)',
              border: thirdPillIsWarning
                ? '1.5px solid rgba(251, 191, 36, 0.45)'
                : '1.5px solid rgba(192, 132, 252, 0.42)',
              color: thirdPillIsWarning ? '#fcd34d' : '#d8b4fe',
              borderRadius: 14,
              padding: isPortrait ? '16px 24px' : '10px 18px',
              fontSize: isPortrait ? 24 : 19,
              fontWeight: 700,
            }}
          >
            {sanitizeOgCardText(thirdPillLabel, 72)}
          </div>
        </div>
      </div>

      {renderFooterBar({
        canonicalPath: `${cleanCatPath}/${data.slug}`,
        note: copy.footerIndependent,
        isPortrait,
      })}
    </div>
  );
}

function renderVersusSideBox(params: {
  readonly side: VersusTruthCardSide;
  readonly isWinner: boolean;
  readonly showWins: boolean;
  readonly name: string;
  readonly locale: OgTruthCardLocale;
  readonly isPortrait: boolean;
}) {
  const copy = OG_COPY[params.locale];
  const entityType = resolveOgEntityType(
    params.side.entityType,
    params.side.categoryPath
  );
  const isOrganization = entityType === 'organization';
  const isPlace = entityType === 'place';
  const isService = entityType === 'service';
  const isNonRetail = isOrganization || isPlace || isService;

  const scoreStr = formatOgVersusScore(params.side.score5, params.locale);
  const sideCurrency = resolveListingPriceCurrency({
    categorySlug: params.side.categoryPath,
    currency: params.side.currency,
  });
  const safeSidePrice = isOrganization
    ? 0
    : clampSafePriceValue(params.side.minPriceVnd, sideCurrency);
  const priceStr =
    safeSidePrice > 0
      ? formatOgListingPrice(safeSidePrice, params.locale, {
          currency: sideCurrency,
          categorySlug: params.side.categoryPath,
        })
      : copy.outOfStock;
  const stores = Math.min(
    TOTAL_TRACKED_PLATFORMS,
    clampSafeCount(params.side.sellerCount, TOTAL_TRACKED_PLATFORMS)
  );
  const authReviews =
    params.side.authenticReviews != null
      ? clampSafeCount(params.side.authenticReviews)
      : 0;
  const expert5 = expertScore10ToStars5(params.side.expertScore10);
  const expertScoreStr =
    expert5 != null ? formatOgScore5(expert5, params.locale) : '';
  const orgCategoryLabel = resolveOgOrganizationCategoryLabel(
    params.side.categoryPath,
    params.locale
  );

  const rawSideBrand =
    isNonRetail && isGenericOgBrandPlaceholder(params.side.brand)
      ? ''
      : typeof params.side.brand === 'string'
        ? params.side.brand.trim()
        : '';
  const placeOrServiceCategoryLabel =
    isPlace || isService
      ? resolveOgPlaceOrServiceCategoryLabel(
          params.side.categoryPath,
          params.locale
        )
      : '';
  const sideName = params.name;
  const sideEyebrowCandidate = sanitizeOgCardText(
    (
      rawSideBrand ||
      (isOrganization
        ? orgCategoryLabel
        : placeOrServiceCategoryLabel ||
          (isPlace
            ? copy.versusFallbackPlace
            : isService
              ? copy.versusFallbackService
              : 'DEVICE'))
    ).toUpperCase(),
    32
  );
  // A name that fell back to the category label is not repeated as the eyebrow.
  const sideEyebrow =
    sideEyebrowCandidate === sideName.toUpperCase() ? '' : sideEyebrowCandidate;

  let leftLabel: string;
  let leftValue: string;
  let leftExpertScore = '';
  let leftHighlight: boolean;
  if (isOrganization) {
    leftLabel = orgCategoryLabel;
    if (authReviews > 0) {
      leftValue = copy.versusAuthenticReviewsValue(
        formatNumber(authReviews, params.locale)
      );
    } else if (expertScoreStr) {
      leftValue = '';
      leftExpertScore = expertScoreStr;
    } else {
      leftValue = copy.versusIndependentEntity;
    }
    leftHighlight = false;
  } else if (isNonRetail) {
    if (safeSidePrice > 0) {
      leftLabel =
        sideCurrency === 'PCT'
          ? copy.versusReferenceRateLabel
          : copy.versusReferencePriceLabel;
      leftValue = priceStr;
      leftHighlight = true;
    } else if (authReviews > 0) {
      leftLabel = copy.versusCommunityReviewsLabel;
      leftValue = copy.versusAuthenticReviewsValue(
        formatNumber(authReviews, params.locale)
      );
      leftHighlight = false;
    } else {
      leftLabel =
        sideCurrency === 'PCT'
          ? copy.versusReferenceRateLabel
          : copy.versusReferencePriceLabel;
      leftValue = copy.unpricedVersusValue;
      leftHighlight = false;
    }
  } else {
    leftLabel = copy.versusFloorLabel(stores);
    leftValue = priceStr;
    leftHighlight = safeSidePrice > 0;
  }

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        ...(params.isPortrait
          ? {
              width: '100%',
              minHeight: 340,
              flexShrink: 0,
            }
          : {
              flex: 1,
            }),
        background: '#161a1e',
        border: params.isWinner
          ? '2px solid #FF2E29'
          : '1.5px solid rgba(255, 255, 255, 0.12)',
        borderRadius: 22,
        padding: params.isPortrait ? '30px 32px' : '24px 26px',
        gap: params.isPortrait ? 18 : 14,
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <div
            style={{
              display: 'flex',
              color: '#94a3b8',
              fontSize: params.isPortrait ? 20 : 16,
              fontWeight: 700,
              letterSpacing: '0.06em',
            }}
          >
            {sideEyebrow}
          </div>
          {params.isWinner ? (
            <div
              style={{
                display: 'flex',
                background: '#FF2E29',
                color: '#ffffff',
                borderRadius: 9999,
                padding: '4px 12px',
                fontSize: params.isPortrait ? 17 : 14,
                fontWeight: 800,
                letterSpacing: '0.05em',
              }}
            >
              {sanitizeOgCardText(copy.versusLeadingTag, 24)}
            </div>
          ) : null}
        </div>

        <div
          style={{
            display: 'flex',
            color: '#ffffff',
            fontSize: params.isPortrait ? 34 : 28,
            fontWeight: 800,
            lineHeight: 1.2,
          }}
        >
          {sideName}
        </div>
      </div>

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-end',
          gap: 16,
          paddingTop: 12,
          borderTop: '1px solid rgba(255, 255, 255, 0.08)',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          <div
            style={{
              display: 'flex',
              color: '#94a3b8',
              fontSize: params.isPortrait ? 18 : 15,
              fontWeight: 600,
            }}
          >
            {sanitizeOgCardText(leftLabel, 48)}
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              color: leftHighlight ? '#34d399' : '#94a3b8',
              fontSize: leftHighlight ? (params.isPortrait ? 32 : 26) : 20,
              fontWeight: 800,
            }}
          >
            {leftExpertScore ? (
              <OgStarRating
                prefix={
                  params.side.isAutomatedBenchmark
                    ? copy.automatedBenchmarkLabel
                    : copy.expertLabel
                }
                score={leftExpertScore}
                iconSize={17}
                gap={6}
              />
            ) : (
              sanitizeOgCardText(leftValue, 36)
            )}
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'flex-end',
            gap: 4,
          }}
        >
          <div
            style={{
              display: 'flex',
              color: '#94a3b8',
              fontSize: params.isPortrait ? 18 : 15,
              fontWeight: 600,
            }}
          >
            {sanitizeOgCardText(copy.versusScoreLabel, 36)}
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              color: scoreStr ? '#f8fafc' : '#94a3b8',
              fontSize: params.isPortrait ? 34 : 28,
              fontWeight: 800,
            }}
          >
            {scoreStr ? (
              <OgStarIcon size={params.isPortrait ? 30 : 25} />
            ) : null}
            <div style={{ display: 'flex' }}>
              {sanitizeOgCardText(scoreStr || copy.versusUnrated, 24)}
            </div>
          </div>
          {params.showWins ? (
            <div
              style={{
                display: 'flex',
                color: '#93c5fd',
                fontSize: params.isPortrait ? 18 : 15,
                fontWeight: 700,
              }}
            >
              {sanitizeOgCardText(
                copy.versusCriteriaWins(
                  clampSafeCount(params.side.criterionWins, 20)
                ),
                36
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Both sides' names (DOS/Rate#3060). A side whose name cannot be drawn falls back through
 * `resolveOgCardName`; when both sides end up with the same text (two CJK-named places of one
 * category with no location), they read `... A` and `... B` so the card never shows two
 * identical sides or a leader badge that says only "Hotel".
 */
export function resolveVersusSideNames(
  data: VersusTruthCardData,
  locale: OgTruthCardLocale,
  isPortrait: boolean
): { readonly a: string; readonly b: string } {
  const max = isPortrait ? 64 : 46;
  const nameOf = (side: VersusTruthCardData['itemA']) =>
    resolveOgCardName(
      side.name,
      side.categoryPath,
      side.entityType,
      locale,
      max,
      { brand: side.brand, slug: side.slug, location: side.locationLabel }
    );
  const a = nameOf(data.itemA);
  const b = nameOf(data.itemB);
  if (a !== b) return { a, b };
  const room = Math.max(8, max - 2);
  return {
    a: `${sanitizeOgCardText(a, room)} A`,
    b: `${sanitizeOgCardText(b, room)} B`,
  };
}

function renderVersusCardElement(
  data: VersusTruthCardData,
  locale: OgTruthCardLocale,
  isPortrait: boolean
) {
  const copy = OG_COPY[locale];
  const sideNames = resolveVersusSideNames(data, locale, isPortrait);
  const winnerName =
    data.winnerSide === 'A'
      ? sanitizeOgCardText(sideNames.a, 34)
      : data.winnerSide === 'B'
        ? sanitizeOgCardText(sideNames.b, 34)
        : '';
  const hasLeader = versusHasLeader(data);
  const showWins =
    clampSafeCount(data.itemA.criterionWins, 20) +
      clampSafeCount(data.itemB.criterionWins, 20) >
    0;
  const topBadge =
    data.winnerSide === 'tie'
      ? { text: copy.versusTieBadge, tone: 'blue' as const }
      : !winnerName || !hasLeader
        ? { text: '', tone: 'blue' as const }
        : { text: copy.versusWinnerBadge(winnerName), tone: 'red' as const };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        width: '100%',
        height: '100%',
        backgroundColor: '#0f1113',
        backgroundImage:
          'radial-gradient(circle at 50% 10%, rgba(255, 46, 41, 0.16), transparent 50%)',
        color: '#f8fafc',
        padding: isPortrait ? '64px 56px' : '44px 56px',
        boxSizing: 'border-box',
        overflow: 'hidden',
      }}
    >
      {renderHeaderBar({
        eyebrow: copy.headerVersus,
        badgeText: topBadge.text,
        badgeTone: topBadge.tone,
        isPortrait,
      })}

      <div
        style={{
          display: 'flex',
          flexDirection: isPortrait ? 'column' : 'row',
          alignItems: 'stretch',
          gap: isPortrait ? 22 : 20,
          width: '100%',
        }}
      >
        {renderVersusSideBox({
          side: data.itemA,
          name: sideNames.a,
          isWinner: hasLeader && data.winnerSide === 'A',
          showWins,
          locale,
          isPortrait,
        })}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            alignSelf: 'center',
            flexShrink: 0,
            width: isPortrait ? 68 : 56,
            height: isPortrait ? 68 : 56,
            borderRadius: 9999,
            background: 'rgba(255, 46, 41, 0.2)',
            border: '2px solid #FF2E29',
            color: '#ffffff',
            fontSize: isPortrait ? 24 : 20,
            fontWeight: 800,
          }}
        >
          VS
        </div>

        {renderVersusSideBox({
          side: data.itemB,
          name: sideNames.b,
          isWinner: hasLeader && data.winnerSide === 'B',
          showWins,
          locale,
          isPortrait,
        })}
      </div>

      {renderFooterBar({
        canonicalPath: `/compare/${data.versusSlug}`,
        note: copy.footerIndependent,
        isPortrait,
      })}
    </div>
  );
}

function renderDealsCardElement(
  data: DealsTruthCardData,
  locale: OgTruthCardLocale,
  isPortrait: boolean
) {
  const copy = OG_COPY[locale];
  const genuineCount = clampSafeCount(data.genuineDealCount);
  const trapCount = clampSafeCount(data.fakeSaleTrapCount);
  const offerCount = clampSafeCount(data.totalOffersAnalyzed);
  const dealsToShow = data.topDeals.slice(0, isPortrait ? 4 : 2);

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        width: '100%',
        height: '100%',
        backgroundColor: '#0f1113',
        backgroundImage:
          'radial-gradient(circle at 85% 15%, rgba(52, 211, 153, 0.15), transparent 45%), radial-gradient(circle at 15% 85%, rgba(255, 46, 41, 0.14), transparent 45%)',
        color: '#f8fafc',
        padding: isPortrait ? '64px 56px' : '42px 56px',
        boxSizing: 'border-box',
        overflow: 'hidden',
      }}
    >
      {renderHeaderBar({
        eyebrow: copy.headerDeals,
        badgeText: copy.radarVerified,
        badgeTone: 'green',
        isPortrait,
      })}

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: isPortrait ? 26 : 16,
          width: '100%',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div
            style={{
              display: 'flex',
              color: '#ffffff',
              fontSize: isPortrait ? 46 : 36,
              fontWeight: 800,
              lineHeight: 1.18,
              letterSpacing: '-0.02em',
            }}
          >
            {sanitizeOgCardText(copy.dealsHeadline, 90)}
          </div>
          <div
            style={{
              display: 'flex',
              color: '#94a3b8',
              fontSize: isPortrait ? 23 : 18,
              fontWeight: 500,
            }}
          >
            {sanitizeOgCardText(copy.dealsSubheadline, 120)}
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'row',
            gap: 16,
            width: '100%',
          }}
        >
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              flex: 1,
              background: '#161a1e',
              border: '1.5px solid rgba(52, 211, 153, 0.35)',
              borderRadius: 18,
              padding: isPortrait ? '22px 24px' : '14px 20px',
              gap: 4,
            }}
          >
            <div
              style={{
                display: 'flex',
                color: '#34d399',
                fontSize: isPortrait ? 42 : 32,
                fontWeight: 800,
              }}
            >
              {sanitizeOgCardText(formatNumber(genuineCount, locale), 24)}
            </div>
            <div
              style={{
                display: 'flex',
                color: '#cbd5e1',
                fontSize: isPortrait ? 19 : 15,
                fontWeight: 600,
              }}
            >
              {sanitizeOgCardText(copy.dealsKpiGenuine, 40)}
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              flex: 1,
              background: '#161a1e',
              border: '1.5px solid rgba(255, 46, 41, 0.4)',
              borderRadius: 18,
              padding: isPortrait ? '22px 24px' : '14px 20px',
              gap: 4,
            }}
          >
            <div
              style={{
                display: 'flex',
                color: '#FF2E29',
                fontSize: isPortrait ? 42 : 32,
                fontWeight: 800,
              }}
            >
              {sanitizeOgCardText(formatNumber(trapCount, locale), 24)}
            </div>
            <div
              style={{
                display: 'flex',
                color: '#cbd5e1',
                fontSize: isPortrait ? 19 : 15,
                fontWeight: 600,
              }}
            >
              {sanitizeOgCardText(copy.dealsKpiTraps, 40)}
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              flex: 1,
              background: '#161a1e',
              border: '1.5px solid rgba(96, 165, 250, 0.35)',
              borderRadius: 18,
              padding: isPortrait ? '22px 24px' : '14px 20px',
              gap: 4,
            }}
          >
            <div
              style={{
                display: 'flex',
                color: '#60a5fa',
                fontSize: isPortrait ? 42 : 32,
                fontWeight: 800,
              }}
            >
              {sanitizeOgCardText(formatNumber(offerCount, locale), 24)}
            </div>
            <div
              style={{
                display: 'flex',
                color: '#cbd5e1',
                fontSize: isPortrait ? 19 : 15,
                fontWeight: 600,
              }}
            >
              {sanitizeOgCardText(copy.dealsKpiOffers, 40)}
            </div>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div
            style={{
              display: 'flex',
              color: '#94a3b8',
              fontSize: isPortrait ? 18 : 14,
              fontWeight: 700,
              letterSpacing: '0.06em',
            }}
          >
            {sanitizeOgCardText(copy.dealsTopListLabel, 60)}
          </div>

          {dealsToShow.length === 0 ? (
            <div
              style={{
                display: 'flex',
                background: '#161a1e',
                border: '1px solid rgba(255, 255, 255, 0.1)',
                borderRadius: 14,
                padding: '14px 20px',
                color: '#cbd5e1',
                fontSize: isPortrait ? 20 : 17,
              }}
            >
              {sanitizeOgCardText(copy.dealsEmptyHint, 96)}
            </div>
          ) : (
            dealsToShow.map((deal, idx) => {
              const pctStr = formatPlainPercent(
                clampSafePct(deal.savingsPct).toFixed(1),
                locale
              );
              return (
                <div
                  key={idx}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    background: '#161a1e',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    borderRadius: 14,
                    padding: isPortrait ? '18px 22px' : '11px 18px',
                    gap: 16,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      flex: 1,
                      color: '#f8fafc',
                      fontSize: isPortrait ? 23 : 18,
                      fontWeight: 700,
                    }}
                  >
                    {resolveOgCardName(
                      deal.name,
                      deal.categoryPath ?? deal.categorySlug,
                      null,
                      locale,
                      isPortrait ? 48 : 54
                    )}
                  </div>
                  <div
                    style={{
                      display: 'flex',
                      flexShrink: 0,
                      alignItems: 'center',
                      gap: 12,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        color: '#34d399',
                        fontSize: isPortrait ? 23 : 18,
                        fontWeight: 800,
                      }}
                    >
                      {sanitizeOgCardText(
                        formatOgListingPrice(deal.minPriceVnd, locale, {
                          currency: deal.currency,
                          categorySlug: deal.categorySlug ?? deal.categoryPath,
                        }),
                        36
                      )}
                    </div>
                    {deal.savingsPct > 0 ? (
                      <div
                        style={{
                          display: 'flex',
                          background: 'rgba(52, 211, 153, 0.14)',
                          border: '1px solid rgba(52, 211, 153, 0.4)',
                          color: '#34d399',
                          borderRadius: 9999,
                          padding: '4px 12px',
                          fontSize: isPortrait ? 17 : 14,
                          fontWeight: 700,
                        }}
                      >
                        {sanitizeOgCardText(copy.dealsSavingsBadge(pctStr), 32)}
                      </div>
                    ) : null}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {renderFooterBar({
        canonicalPath: '/deals',
        note: copy.footerIndependent,
        isPortrait,
      })}
    </div>
  );
}

function renderComboPlanBox(params: {
  readonly title: string;
  readonly plan: ComboTruthCardPlanSummary | null;
  readonly emptyText: string;
  readonly isWinner: boolean;
  readonly locale: OgTruthCardLocale;
  readonly isPortrait: boolean;
}) {
  const copy = OG_COPY[params.locale];
  const plan = params.plan;
  const stores = plan
    ? Math.max(1, clampSafeCount(plan.distinctStoreCount, 10))
    : 0;
  const safeCount = plan
    ? Math.min(stores, clampSafeCount(plan.verifiedSafeStoreCount, stores))
    : 0;
  const avgTrustStr =
    plan &&
    typeof plan.avgTrustScore === 'number' &&
    Number.isFinite(plan.avgTrustScore)
      ? formatPlainDecimal(
          Number.isInteger(plan.avgTrustScore)
            ? String(plan.avgTrustScore)
            : plan.avgTrustScore.toFixed(1),
          params.locale
        )
      : '';
  const storeList = plan
    ? plan.storeNames.map((n) => sanitizeOgCardText(n, 28)).filter(Boolean)
    : [];
  const storePreview =
    storeList.length > 3
      ? `${storeList.slice(0, 3).join(' + ')} +${storeList.length - 3}`
      : storeList.join(' + ');

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        ...(params.isPortrait
          ? {
              width: '100%',
              minHeight: 300,
              flexShrink: 0,
            }
          : {
              flex: 1,
            }),
        background: '#161a1e',
        border: params.isWinner
          ? '2px solid #34d399'
          : '1.5px solid rgba(255, 255, 255, 0.12)',
        borderRadius: 20,
        padding: params.isPortrait ? '28px 30px' : '20px 24px',
        gap: params.isPortrait ? 14 : 10,
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 10,
        }}
      >
        <div
          style={{
            display: 'flex',
            color: params.isWinner ? '#34d399' : '#94a3b8',
            fontSize: params.isPortrait ? 20 : 15,
            fontWeight: 800,
            letterSpacing: '0.05em',
          }}
        >
          {sanitizeOgCardText(params.title, 48)}
        </div>
        {plan && plan.allOfficial ? (
          <div
            style={{
              display: 'flex',
              background: 'rgba(96, 165, 250, 0.14)',
              border: '1px solid rgba(96, 165, 250, 0.4)',
              color: '#93c5fd',
              borderRadius: 9999,
              padding: '3px 10px',
              fontSize: params.isPortrait ? 16 : 13,
              fontWeight: 700,
            }}
          >
            Official Mall
          </div>
        ) : null}
      </div>

      {!plan ? (
        <div
          style={{
            display: 'flex',
            color: '#94a3b8',
            fontSize: params.isPortrait ? 22 : 18,
            fontWeight: 600,
            lineHeight: 1.35,
          }}
        >
          {sanitizeOgCardText(params.emptyText, 96)}
        </div>
      ) : (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: params.isPortrait ? 10 : 6,
          }}
        >
          <div
            style={{
              display: 'flex',
              color: params.isWinner ? '#34d399' : '#f8fafc',
              fontSize: params.isPortrait ? 46 : 36,
              fontWeight: 800,
              letterSpacing: '-0.02em',
            }}
          >
            {sanitizeOgCardText(
              formatOgPriceVndOrZero(
                plan.totalVnd,
                params.locale,
                MAX_OG_COMBO_VND_PRICE
              ),
              36
            )}
          </div>
          <div
            style={{
              display: 'flex',
              color: '#cbd5e1',
              fontSize: params.isPortrait ? 20 : 15,
              fontWeight: 600,
            }}
          >
            {sanitizeOgCardText(
              copy.comboPlanBreakdown(
                formatOgPriceVndOrZero(
                  plan.itemsSubtotalVnd,
                  params.locale,
                  MAX_OG_COMBO_VND_PRICE
                ),
                formatOgPriceVndOrZero(
                  plan.shippingVnd,
                  params.locale,
                  MAX_OG_COMBO_VND_PRICE
                )
              ),
              72
            )}
          </div>
          <div
            style={{
              display: 'flex',
              color: '#94a3b8',
              fontSize: params.isPortrait ? 19 : 15,
              fontWeight: 600,
            }}
          >
            {sanitizeOgCardText(
              avgTrustStr
                ? `${copy.comboPlanStoresMeta(stores, safeCount)} - ${copy.comboPlanAvgTrust(avgTrustStr)}`
                : copy.comboPlanStoresMeta(stores, safeCount),
              72
            )}
          </div>
          {storePreview ? (
            <div
              style={{
                display: 'flex',
                color: '#e2e8f0',
                fontSize: params.isPortrait ? 19 : 15,
                fontWeight: 600,
              }}
            >
              {sanitizeOgCardText(storePreview, 64)}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

function renderComboCardElement(
  data: ComboTruthCardData,
  locale: OgTruthCardLocale,
  isPortrait: boolean
) {
  const copy = OG_COPY[locale];
  const itemCount = data.items.length;
  const savingsVnd = clampSafeVnd(
    data.savingsVsSingleStoreVnd,
    MAX_OG_COMBO_VND_PRICE
  );
  const savingsPctStr =
    data.savingsVsSingleStorePct > 0
      ? formatPlainPercent(
          clampSafePct(data.savingsVsSingleStorePct).toFixed(1),
          locale
        )
      : '';

  const topBadge =
    savingsVnd > 0 && data.multiStoreOptimal
      ? {
          text: copy.comboBadgeSavings(
            formatOgPriceVnd(savingsVnd, locale, MAX_OG_COMBO_VND_PRICE),
            savingsPctStr
          ),
          tone: 'green' as const,
        }
      : data.singleStoreBest
        ? { text: copy.comboBadgeSingleOptimal, tone: 'blue' as const }
        : data.multiStoreOptimal
          ? { text: copy.comboBadgeMultiOnly, tone: 'green' as const }
          : { text: copy.comboBadgeUnavailable, tone: 'amber' as const };

  const itemsLine = data.items
    .map((item) =>
      resolveOgCardName(item.name, null, null, locale, 38, {
        slug: item.slug,
      })
    )
    .join(' + ');

  const filterPills = [
    data.query.officialOnly
      ? copy.comboFilterOfficial
      : copy.comboFilterAllSellers,
    copy.comboFilterMinTrust(clampSafeCount(data.query.minTrust, 100)),
    copy.comboFilterMaxStores(
      Math.max(1, clampSafeCount(data.query.maxStores, 5))
    ),
    copy.comboFilterShipping(
      formatOgPriceVndOrZero(data.query.shippingVnd, locale)
    ),
  ];

  const isMultiWinner = Boolean(data.multiStoreOptimal) && savingsVnd > 0;
  const isSingleWinner = Boolean(data.singleStoreBest) && !isMultiWinner;
  const stamp = formatComboSnapshotStamp(data.snapshotTimestampIso);
  const itemsQuery = data.items.map((item) => item.slug).join(',');

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        width: '100%',
        height: '100%',
        backgroundColor: '#0f1113',
        backgroundImage:
          'radial-gradient(circle at 86% 16%, rgba(52, 211, 153, 0.15), transparent 44%), radial-gradient(circle at 14% 84%, rgba(255, 46, 41, 0.14), transparent 44%)',
        color: '#f8fafc',
        padding: isPortrait ? '60px 52px' : '40px 52px',
        boxSizing: 'border-box',
        overflow: 'hidden',
      }}
    >
      {renderHeaderBar({
        eyebrow: copy.headerCombo(itemCount),
        badgeText: topBadge.text,
        badgeTone: topBadge.tone,
        isPortrait,
      })}

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: isPortrait ? 22 : 14,
          width: '100%',
        }}
      >
        <div
          style={{
            display: 'flex',
            color: '#ffffff',
            fontSize: isPortrait ? 32 : 24,
            fontWeight: 800,
            lineHeight: 1.24,
            letterSpacing: '-0.01em',
          }}
        >
          {sanitizeOgCardText(itemsLine, isPortrait ? 130 : 108)}
        </div>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: isPortrait ? 12 : 10,
          }}
        >
          {filterPills.map((pillText, idx) => (
            <div
              key={idx}
              style={{
                display: 'flex',
                alignItems: 'center',
                background: 'rgba(255, 255, 255, 0.06)',
                border: '1px solid rgba(255, 255, 255, 0.14)',
                color: '#cbd5e1',
                borderRadius: 9999,
                padding: isPortrait ? '8px 16px' : '5px 14px',
                fontSize: isPortrait ? 19 : 15,
                fontWeight: 600,
              }}
            >
              {sanitizeOgCardText(pillText, 44)}
            </div>
          ))}
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: isPortrait ? 'column' : 'row',
            alignItems: 'stretch',
            gap: isPortrait ? 18 : 18,
            width: '100%',
          }}
        >
          {renderComboPlanBox({
            title: copy.comboPlanATitle,
            plan: data.singleStoreBest,
            emptyText: copy.comboPlanAEmpty(itemCount),
            isWinner: isSingleWinner,
            locale,
            isPortrait,
          })}
          {renderComboPlanBox({
            title: copy.comboPlanBTitle,
            plan: data.multiStoreOptimal,
            emptyText: copy.comboPlanBEmpty,
            isWinner: isMultiWinner,
            locale,
            isPortrait,
          })}
        </div>
      </div>

      {renderFooterBar({
        canonicalPath: `/watchlist?items=${itemsQuery}`,
        note: copy.comboFooterNote(stamp),
        isPortrait,
      })}
    </div>
  );
}

function renderBusinessCardElement(
  data: BusinessTruthCardData,
  locale: OgTruthCardLocale,
  isPortrait: boolean
) {
  const copy = OG_COPY[locale];
  const safeSlug = isValidPublicBusinessSlug(data.slug) ? data.slug : '';
  const safeDomain =
    typeof data.primaryDomain === 'string'
      ? sanitizeOgCardText(
          normalizeBusinessDomain(data.primaryDomain) ?? '',
          80
        )
      : '';
  const businessTypeLabel = resolveOgBusinessTypeLabel(
    data.primaryType,
    locale
  );
  const originalName = typeof data.name === 'string' ? data.name : '';
  const hadOriginalLetters = /\p{L}/u.test(originalName);
  const rawName = sanitizeOgCardText(data.name, isPortrait ? 90 : 72);
  const hasDrawableTitle =
    Boolean(rawName) &&
    (/\p{L}/u.test(rawName) || (!hadOriginalLetters && /\p{N}/u.test(rawName)));
  const safeName = hasDrawableTitle
    ? rawName
    : safeDomain ||
      sanitizeOgCardText(ogSlugWords(safeSlug), isPortrait ? 90 : 72) ||
      'Rate.vn';
  const eyebrowCandidate = sanitizeOgCardText(
    businessTypeLabel.toUpperCase(),
    40
  );
  const eyebrowLabel =
    eyebrowCandidate.toUpperCase() === safeName.toUpperCase()
      ? ''
      : eyebrowCandidate;

  const safeCountryCode =
    typeof data.countryCode === 'string' &&
    /^[A-Z]{2}$/.test(data.countryCode.trim().toUpperCase())
      ? data.countryCode.trim().toUpperCase()
      : '';

  const safeListingCount = clampSafeCount(data.approvedListingCount);
  const safeReviewCount = clampSafeCount(data.reviewCount);
  const hasValidRating5 =
    typeof data.ratingValue5 === 'number' &&
    Number.isFinite(data.ratingValue5) &&
    data.ratingValue5 >= 1 &&
    data.ratingValue5 <= 5 &&
    safeReviewCount > 0;
  const ratingStr = hasValidRating5
    ? formatOgScore5(data.ratingValue5 as number, locale)
    : '';

  const formattedListingCount = data.approvedListingCountCapped
    ? `${formatNumber(safeListingCount, locale)}+`
    : formatNumber(safeListingCount, locale);
  const listingCountText = copy.businessListingsCountPill(
    data.approvedListingCountCapped ? safeListingCount + 1 : safeListingCount,
    formattedListingCount
  );
  const reviewsCountText =
    ratingStr && safeReviewCount > 0
      ? copy.businessReviewsCount(
          safeReviewCount,
          formatNumber(safeReviewCount, locale)
        )
      : copy.businessUnratedSubtitle;

  const canonicalPath = safeSlug ? `/businesses/${safeSlug}` : '/businesses';

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        width: '100%',
        height: '100%',
        backgroundColor: '#0f1113',
        backgroundImage:
          'radial-gradient(circle at 88% 14%, rgba(52, 211, 153, 0.16), transparent 44%), radial-gradient(circle at 12% 88%, rgba(255, 46, 41, 0.14), transparent 44%)',
        color: '#f8fafc',
        padding: isPortrait ? '64px 56px' : '44px 56px',
        boxSizing: 'border-box',
        overflow: 'hidden',
      }}
    >
      {renderHeaderBar({
        eyebrow: copy.headerBusiness,
        badgeText: copy.businessVerifiedBadge,
        badgeTone: 'green',
        isPortrait,
      })}

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: isPortrait ? 28 : 18,
          width: '100%',
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: isPortrait ? 12 : 8,
          }}
        >
          {eyebrowLabel ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  color: '#FF2E29',
                  fontSize: isPortrait ? 22 : 17,
                  fontWeight: 800,
                  letterSpacing: '0.08em',
                }}
              >
                {eyebrowLabel}
              </div>
              {safeCountryCode ? (
                <div
                  style={{
                    display: 'flex',
                    background: 'rgba(255, 255, 255, 0.08)',
                    border: '1px solid rgba(255, 255, 255, 0.18)',
                    color: '#cbd5e1',
                    borderRadius: 9999,
                    padding: '2px 10px',
                    fontSize: isPortrait ? 17 : 14,
                    fontWeight: 700,
                  }}
                >
                  {safeCountryCode}
                </div>
              ) : null}
            </div>
          ) : null}

          <div
            style={{
              display: 'flex',
              color: '#ffffff',
              fontSize: isPortrait ? 52 : 44,
              fontWeight: 800,
              lineHeight: 1.16,
              letterSpacing: '-0.02em',
            }}
          >
            {safeName}
          </div>

          {safeDomain && safeDomain.toLowerCase() !== safeName.toLowerCase() ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  color: '#93c5fd',
                  fontSize: isPortrait ? 28 : 22,
                  fontWeight: 700,
                }}
              >
                {safeDomain}
              </div>
            </div>
          ) : null}
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: isPortrait ? 16 : 10,
            background: '#161a1e',
            border: '1.5px solid rgba(255, 255, 255, 0.12)',
            borderRadius: 22,
            padding: isPortrait ? '34px 36px' : '22px 30px',
          }}
        >
          <div
            style={{
              display: 'flex',
              color: '#94a3b8',
              fontSize: isPortrait ? 20 : 16,
              fontWeight: 700,
              letterSpacing: '0.05em',
            }}
          >
            {sanitizeOgCardText(
              ratingStr
                ? copy.businessRatingBoxLabel
                : copy.businessProfileBoxLabel,
              90
            )}
          </div>
          <div
            style={{
              display: 'flex',
              flexDirection: isPortrait ? 'column' : 'row',
              alignItems: isPortrait
                ? 'flex-start'
                : ratingStr
                  ? 'center'
                  : 'baseline',
              justifyContent: 'space-between',
              gap: isPortrait ? 12 : 20,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                flexShrink: 0,
                color: ratingStr ? '#34d399' : '#cbd5e1',
                fontSize: ratingStr
                  ? isPortrait
                    ? 58
                    : 48
                  : isPortrait
                    ? 32
                    : 28,
                fontWeight: 800,
                letterSpacing: '-0.02em',
              }}
            >
              {ratingStr ? (
                <OgStarRating
                  score={ratingStr}
                  iconSize={isPortrait ? 48 : 40}
                  gap={isPortrait ? 14 : 12}
                />
              ) : (
                sanitizeOgCardText(copy.businessUnratedHeadline, 60)
              )}
            </div>
            <div
              style={{
                display: 'flex',
                color: '#cbd5e1',
                fontSize: isPortrait ? 24 : 20,
                fontWeight: 600,
              }}
            >
              {sanitizeOgCardText(reviewsCountText, 85)}
            </div>
          </div>
        </div>

        <div
          style={{
            display: 'flex',
            flexDirection: isPortrait ? 'column' : 'row',
            flexWrap: 'wrap',
            gap: isPortrait ? 16 : 12,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              background: 'rgba(96, 165, 250, 0.14)',
              border: '1.5px solid rgba(96, 165, 250, 0.42)',
              color: '#93c5fd',
              borderRadius: 14,
              padding: isPortrait ? '16px 24px' : '10px 18px',
              fontSize: isPortrait ? 24 : 19,
              fontWeight: 700,
            }}
          >
            {sanitizeOgCardText(listingCountText, 72)}
          </div>

          {data.isDomainVerified ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                background: 'rgba(52, 211, 153, 0.14)',
                border: '1.5px solid rgba(52, 211, 153, 0.45)',
                color: '#34d399',
                borderRadius: 14,
                padding: isPortrait ? '16px 24px' : '10px 18px',
                fontSize: isPortrait ? 24 : 19,
                fontWeight: 700,
              }}
            >
              {sanitizeOgCardText(copy.businessDomainVerifiedPill, 72)}
            </div>
          ) : null}

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              background: 'rgba(192, 132, 252, 0.14)',
              border: '1.5px solid rgba(192, 132, 252, 0.42)',
              color: '#d8b4fe',
              borderRadius: 14,
              padding: isPortrait ? '16px 24px' : '10px 18px',
              fontSize: isPortrait ? 24 : 19,
              fontWeight: 700,
            }}
          >
            {sanitizeOgCardText(copy.businessDirectoryPill, 72)}
          </div>
        </div>
      </div>

      {renderFooterBar({
        canonicalPath,
        note: copy.footerIndependent,
        isPortrait,
      })}
    </div>
  );
}

export function buildOgTruthCardElement(
  card: OgTruthCardData,
  format: OgTruthCardFormat = 'og',
  locale: OgTruthCardLocale = 'vi'
) {
  const isPortrait = format === 'social';
  if (card.type === 'product') {
    return renderProductCardElement(card, locale, isPortrait);
  }
  if (card.type === 'business') {
    return renderBusinessCardElement(card, locale, isPortrait);
  }
  if (card.type === 'versus') {
    return renderVersusCardElement(card, locale, isPortrait);
  }
  if (card.type === 'combo') {
    return renderComboCardElement(card, locale, isPortrait);
  }
  return renderDealsCardElement(card, locale, isPortrait);
}

function createOgTruthCardResponse(
  card: OgTruthCardData,
  options?: {
    readonly format?: OgTruthCardFormat;
    readonly locale?: OgTruthCardLocale;
    readonly download?: boolean;
    readonly extraHeaders?: Record<string, string>;
  }
): ImageResponse {
  const format: OgTruthCardFormat =
    options?.format === 'social' ? 'social' : 'og';
  const locale: OgTruthCardLocale =
    options?.locale === 'en' || options?.locale === 'cs'
      ? options.locale
      : 'vi';
  const width =
    format === 'social' ? SOCIAL_TRUTH_CARD_WIDTH : OG_TRUTH_CARD_WIDTH;
  const height =
    format === 'social' ? SOCIAL_TRUTH_CARD_HEIGHT : OG_TRUTH_CARD_HEIGHT;

  const baseToken =
    card.type === 'product'
      ? sanitizeOgFileToken(card.slug)
      : card.type === 'business'
        ? sanitizeOgFileToken(`business-${card.slug}`)
        : card.type === 'versus'
          ? sanitizeOgFileToken(card.versusSlug)
          : card.type === 'combo'
            ? sanitizeOgFileToken(
                `combo-${card.items.map((item) => item.slug).join('-')}`
              )
            : 'deal-radar';
  const suffix = format === 'social' ? '-4x5' : '';
  const disposition = options?.download === true ? 'attachment' : 'inline';
  const filename = `rate-truth-card-${baseToken}${suffix}.png`;

  return new ImageResponse(buildOgTruthCardElement(card, format, locale), {
    width,
    height,
    headers: {
      'Cache-Control': OG_TRUTH_CARD_CACHE_CONTROL,
      'Content-Disposition': `${disposition}; filename="${filename}"`,
      'X-Content-Type-Options': 'nosniff',
      ...options?.extraHeaders,
    },
  });
}

export async function renderOgTruthCardPng(
  card: OgTruthCardData,
  format: OgTruthCardFormat = 'og',
  locale: OgTruthCardLocale = 'vi'
): Promise<Uint8Array> {
  const response = createOgTruthCardResponse(card, { format, locale });
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Eagerly materializes the PNG byte buffer before constructing the HTTP Response
 * so any Satori/sharp render error is caught inside the route's try/catch block
 * rather than failing mid-stream after HTTP 200 + public CDN headers were sent.
 */
export async function renderOgTruthCardHttpResponse(
  card: OgTruthCardData,
  options?: {
    readonly format?: OgTruthCardFormat;
    readonly locale?: OgTruthCardLocale;
    readonly download?: boolean;
    readonly extraHeaders?: Record<string, string>;
  }
): Promise<Response> {
  const imgResponse = createOgTruthCardResponse(card, options);
  const bytes = new Uint8Array(await imgResponse.arrayBuffer());
  const headers = new Headers(imgResponse.headers);
  headers.set('Content-Type', 'image/png');
  return new Response(Buffer.from(bytes), {
    status: 200,
    headers,
  });
}
