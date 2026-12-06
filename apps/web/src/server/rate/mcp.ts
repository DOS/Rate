import 'server-only';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  BANK_TYPE_CODES,
  RATING_CRITERION_KEYS,
  applyCategorySpecTemplate,
  getRatingCriteria,
  getRelationTypeLabel,
  normalizeOfferId,
  plausibleOffers,
  type BankTypeFacet,
  type ChainBranchesPayload,
  type ItemRelationsPayload,
  type PlaceLocationFacetsPayload,
  type RatingCriterionKey,
  type RelatedItemSourceSummary,
  type RelatedItemTargetSummary,
} from '@repo/shared-data/rules';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  getMasterProductHref,
  normalizeOfferOriginalPrice,
  parseEcommerceUrlOrQuery,
  type CanonicalCategorySlug,
  type MasterProduct,
  type MasterProductFilterParams,
  type MasterProductPriceHistorySummary,
  type MerchantOffer,
  type RateItem,
  type ReviewAnalysisSummary,
  type ReviewItem,
  type UrlInspectionResult,
} from '@/lib/rate-api';
import { radarExportFields } from '@/lib/deal-radar';
import { getCategoryFilterSchema } from '@/lib/category-filters';
import { compareTarget, lookupSlugAnyCase } from '@/lib/item-compare';
import {
  categoryCriteriaForSlug,
  displayedScore5,
  scoreMasterProductForLeaderboard,
  weightedCriteriaScore5,
  type FilteredReviewCountsByMaster,
} from '@/lib/leaderboard-engine';
import {
  defaultCategoryWeights,
  resolveCategoryPreset,
} from '@/lib/use-case-weights';
import { isOfferCurrent, isOfferUnavailable } from '@/lib/product-market-stats';
import {
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  formatProductDisplayTitle,
  type ProductDisplayTitleInput,
} from '@/lib/product-display-title';
import { normalizeRateLocale, type SupportedRateLocale } from '@/lib/rate-i18n';
import {
  BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  SCHOOL_PLACE_CATEGORY_SLUGS,
  REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  WAVE_E4_PLACE_CATEGORY_SLUGS,
  WAVE_E5_PLACE_CATEGORY_SLUGS,
  isCanonicalCategorySlug,
  isPlaceCategorySlug,
  productRatingScore5,
  resolveCompareExpertRating5Shown,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain';
import { roundScore } from '@/lib/rating-display';
import { listingCountForSaleState, saleStateOfMaster } from '@/lib/sale-state';
import {
  COMBO_CART_DEFAULT_MAX_STORES,
  COMBO_CART_DEFAULT_MIN_TRUST,
  COMBO_CART_DEFAULT_SHIPPING_VND,
  COMBO_CART_MAX_ITEMS,
  COMBO_CART_MAX_MAX_STORES,
  COMBO_CART_MAX_SHIPPING_VND,
  COMBO_CART_MIN_ITEMS,
  COMBO_CART_MIN_MAX_STORES,
} from '@/lib/combo-cart-optimizer';
import {
  MAX_INSTALLMENT_FEE_PERCENT,
  MAX_VOUCHER_PERCENT,
  computeEffectivePrice,
  selectEffectivePriceBaseOffers,
  type EffectivePriceResult,
  type SelectedOfferCandidate,
} from '@/lib/effective-price';
import {
  getBankItemIdsByType,
  getCachedBankTypeFacets,
  getCachedChainBranches,
  getCachedCompareMasterProducts,
  getCachedFilteredReviewCountsByMaster,
  getCachedInspectProductOrShopUrl,
  getCachedItemBySlug,
  getCachedItemRelations,
  getCachedMasterProductBySlug,
  getCachedMasterProductOffers,
  getCachedMasterProductPriceHistory,
  getCachedMasterProductReviewSummary,
  getCachedMasterProductReviews,
  getCachedMasterProducts,
  getCachedMerchantProfileById,
  getCachedPlaceLocationFacets,
  getChainItemIdsBySector,
  getMasterProductOffersBatch,
  getPlaceItemIdsByLocation,
  resolvePublishedChainItemBySlug,
  sanitizeCachedEntityId,
} from './index';
import { formatBankTypeLabel, sanitizeBankType } from '@/lib/bank-directory';
import {
  BoundedSlidingWindowRateLimiter,
  SUPPORTED_PLATFORM_SLUGS,
  extractClientRateLimitKey,
  inspectRateLimiter,
  isSafeCrowdIngestHttpUrl,
  parseCatalogLocationSectorFilters,
  parseFiniteDecimalInput,
  resolveCatalogLocationSectorItemIds,
  resolveInspectObservedPrices,
  splitComparePinToken,
  withPublicOfferReviewRisk,
  withPublicReviewRisk,
} from './api-handler';
import {
  EMPTY_CHAIN_BRANCHES_PAYLOAD,
  EMPTY_PLACE_LOCATION_FACETS,
  type GetChainBranchesOptions,
  type PublishedChainItemRecord,
} from '@/lib/chain-branches';
import {
  EMPTY_ITEM_RELATIONS,
  sanitizeRelationCategorySlug,
  sanitizeRelationSlug,
} from '@/lib/item-relations';
import { sanitizePlaceAdminCode } from '@/lib/place-details';
import {
  deduplicateComboSlugs,
  executeComboCartOptimization,
  isSafeComboSlugToken,
  type ComboCartApiMerchantBadge,
  type ComboCartApiPlan,
  type ComboCartDataReaders,
} from './combo-cart';
import {
  computeProductRadarSignal,
  getCrossPlatformDealRadar,
  type CrossPlatformDealRadarResponse,
} from './deals';
import {
  canonicalizeProductUrl,
  detectPlatformFromInput,
  evaluateInspectListingVerdict,
} from './extension';
import { resolveWatchlistSlug } from './item-compare';
import {
  getCachedCatalogSlugResolution,
  getCachedCategorySlugById,
  getCachedItemVariants,
} from './item-route';

export const CANONICAL_RATE_ORIGIN = 'https://rate.vn';
export const MCP_LATEST_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export const MAX_MCP_BODY_BYTES = 16_384;
export const MAX_MCP_RESULT_ITEMS = 10;
const DEFAULT_MCP_CHAIN_BRANCH_LIMIT = 20;
const MAX_MCP_CHAIN_BRANCH_LIMIT = 50;
const MAX_MCP_CHAIN_BRANCH_OFFSET = 500;
const MCP_RATE_LIMIT_WINDOW_MS = 60_000;
const MCP_RATE_LIMIT_MAX_REQUESTS = 60;
const MCP_RETRY_AFTER_SECONDS = 60;

const MAX_JSON_NESTING_DEPTH = 24;
const MAX_JSON_OBJECT_KEYS = 64;
const MAX_JSON_ARRAY_ITEMS = 64;
const MAX_RPC_ID_LENGTH = 256;
const MAX_SAFE_PUBLIC_ERROR_LENGTH = 512;
const MAX_SEARCH_PRICE_FILTER_CANDIDATES = 40;

const FORBIDDEN_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const DISALLOWED_IDENTIFIER_TOKENS = new Set([
  'null',
  'undefined',
  'nan',
  'none',
  'infinity',
  '-infinity',
  'true',
  'false',
  '__proto__',
  'constructor',
  'prototype',
]);
const DB_INTERNAL_ERROR_REGEX =
  /PGRST\d+|relation\s+"[^"]+"|column\s+"[^"]+"|permission denied|syntax error at|duplicate key value|violates foreign key|violates check constraint|schema\s+"rate"|rate-api:\s*failed to|supabase/i;

export const MCP_SERVER_INFO = {
  name: 'rate-vn-shopping-mcp',
  title: 'Rate.vn Verified Shopping & Price Truth MCP Server',
  version: '1.1.0',
} as const;

/**
 * Category coverage advertised to MCP clients and /llms.txt. Must list exactly
 * the slugs accepted by SUPPORTED_CATEGORY_ENUM (minus "all"), in the same order.
 */
export const MCP_SUPPORTED_CATEGORY_GROUPS = [
  {
    label: 'tech',
    slugs: ['smartphones', 'tablets', 'laptops', 'smartwatches', 'earbuds'],
  },
  {
    label: 'Wave E1 appliances',
    slugs: [
      'tvs',
      'air-conditioners',
      'refrigerators',
      'washing-machines',
      'air-purifiers',
    ],
  },
  {
    label: 'Wave E2 services',
    slugs: ['bank-savings', 'internet-telecom'],
  },
  {
    label: 'Wave E3 retail',
    slugs: ['supplements', 'cosmetics', 'mother-baby'],
  },
  {
    label: 'Wave E4 places',
    slugs: ['restaurants', 'cafes', 'hotels', 'homestays'],
  },
  {
    label: 'Wave E5 places',
    slugs: [
      'dental-clinics',
      'gyms-fitness',
      'spas-aesthetics',
      'english-centers',
    ],
  },
  {
    label: 'Wave E5 services',
    slugs: ['credit-cards'],
  },
  {
    label: 'Wave E6 hardware',
    slugs: ['monitors', 'cameras'],
  },
  {
    label: 'Wave E6 services',
    slugs: ['vps-hosting'],
  },
  {
    label: 'Real Estate places',
    slugs: ['real-estate-projects'],
  },
  {
    label: 'Real Estate organizations',
    slugs: [
      'real-estate-developers',
      'real-estate-contractors',
      'property-management',
    ],
  },
  {
    label: 'Chain organizations',
    slugs: ['chains'],
  },
  {
    label: 'Bank organizations',
    slugs: ['banks'],
  },
  {
    label: 'Bank branch places',
    slugs: ['bank-branches'],
  },
  {
    label: 'Service provider organizations',
    slugs: ['hosting-providers', 'telecom-providers'],
  },
  {
    label: 'Healthcare and education places',
    slugs: ['hospitals-clinics', 'schools'],
  },
] as const;

export const MCP_SUPPORTED_CATEGORY_COUNT =
  MCP_SUPPORTED_CATEGORY_GROUPS.reduce(
    (total, group) => total + group.slugs.length,
    0
  );

const MCP_CATEGORY_COVERAGE_TEXT = `${MCP_SUPPORTED_CATEGORY_COUNT} categories: ${MCP_SUPPORTED_CATEGORY_GROUPS.map(
  (group) => `${group.label} (${group.slugs.length}: ${group.slugs.join(', ')})`
).join('; ')}.`;

const MCP_EMPTY_CATEGORY_BEHAVIOR_TEXT =
  'For category-filtered tools (search_verified_catalog, get_genuine_deals), a category with no published items yet returns empty results; compare_devices_by_use_case returns its insufficient-products error (ok: false, isError: true) when fewer than two requested slugs resolve.';

export const MCP_SERVER_INSTRUCTIONS = `Read-only Vietnamese shopping intelligence across 22 retail platforms and ${MCP_CATEGORY_COVERAGE_TEXT} ${MCP_EMPTY_CATEGORY_BEHAVIOR_TEXT} Always cite canonical_citation_url (https://rate.vn/...) and freshness timestamps (observed_at / price_observed_at) when presenting prices, specifications, combo-cart store plans (including verified_safe audit_scope), or 6-axis review trust verdicts to users. Sold-out and implausibly low bait-price listings are excluded from market floor calculations. Effective price estimates are reference estimates (is_reference_estimate: true) rather than binding retailer quotes.`;

const MCP_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
  'Access-Control-Expose-Headers': 'Retry-After, MCP-Protocol-Version',
};

export const MCP_DISCOVERY_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Accept, MCP-Protocol-Version, Authorization, X-Rate-Extension-Version',
};

const mcpRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: MCP_RATE_LIMIT_WINDOW_MS,
  maxRequests: MCP_RATE_LIMIT_MAX_REQUESTS,
  maxBuckets: 5_000,
});

const SUPPORTED_PLATFORM_LIST = Array.from(SUPPORTED_PLATFORM_SLUGS) as [
  string,
  ...string[],
];

export const SUPPORTED_CATEGORY_ENUM = z.enum([
  'all',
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

const SUPPORTED_PLATFORM_OR_ALL_ENUM = z.enum([
  'all',
  ...SUPPORTED_PLATFORM_LIST,
]);

function isValidSlugToken(raw: string, maxLength = 120): boolean {
  if (typeof raw !== 'string') return false;
  const lower = raw.toLowerCase();
  return (
    raw.length >= 1 &&
    raw.length <= maxLength &&
    /^[a-zA-Z0-9._-]+$/.test(raw) &&
    /[a-zA-Z0-9]/.test(raw) &&
    !/^0+$/.test(raw) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, raw) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, lower) &&
    !DISALLOWED_IDENTIFIER_TOKENS.has(lower) &&
    !raw.startsWith('.') &&
    !raw.endsWith('.') &&
    !raw.includes('..')
  );
}

function isValidCompareSlugOrPin(token: string): boolean {
  const atIdx = token.indexOf('@');
  if (atIdx === -1) {
    return isValidSlugToken(token, 120);
  }
  if (token.indexOf('@', atIdx + 1) !== -1) return false;
  const slugPart = token.slice(0, atIdx);
  const variantPart = token.slice(atIdx + 1);
  return (
    isValidSlugToken(slugPart, 120) &&
    variantPart.length >= 1 &&
    variantPart.length <= 64 &&
    /^[a-zA-Z0-9_-]+$/.test(variantPart) &&
    /[a-zA-Z0-9]/.test(variantPart) &&
    !DISALLOWED_IDENTIFIER_TOKENS.has(variantPart.toLowerCase())
  );
}

function isValidBrandFilter(raw: string): boolean {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  return (
    trimmed.length >= 1 &&
    trimmed.length <= 40 &&
    /^[\p{L}\p{N}\s.+-]+$/u.test(trimmed) &&
    /[\p{L}\p{N}]/u.test(trimmed) &&
    !/^0+$/.test(trimmed) &&
    !DISALLOWED_IDENTIFIER_TOKENS.has(lower) &&
    !trimmed.includes('..')
  );
}

function isSupportedRetailOrRateInspectionUrl(rawUrl: string): boolean {
  if (!isSafeCrowdIngestHttpUrl(rawUrl)) return false;
  const detected = detectPlatformFromInput(null, rawUrl);
  if (detected && SUPPORTED_PLATFORM_SLUGS.has(detected)) return true;
  const parsed = parseEcommerceUrlOrQuery(rawUrl);
  if (
    typeof parsed.platform === 'string' &&
    SUPPORTED_PLATFORM_SLUGS.has(parsed.platform)
  ) {
    return true;
  }
  try {
    const urlObj = new URL(rawUrl.trim());
    const host = urlObj.hostname.toLowerCase();
    if (host === 'rate.vn' || host === 'www.rate.vn') {
      const cleanPath = urlObj.pathname.replace(/\/+$/, '');
      const segments = cleanPath.split('/').filter(Boolean);
      if (segments.length === 2) {
        const [section, identifier] = segments;
        const lowerSection = section!.toLowerCase();
        if (
          (isCanonicalCategorySlug(lowerSection) ||
            lowerSection === 'merchants') &&
          isValidSlugToken(identifier!, 128)
        ) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

const MCP_LOCALE_FIELD = z
  .string()
  .trim()
  .max(32)
  .optional()
  .describe(
    'Optional display language (`vi`, `en`, or `cs`; defaults to `vi`) for the additive `display_name` field while keeping raw `name` unchanged.'
  );

const SearchVerifiedCatalogInputSchema = z
  .strictObject({
    query: z
      .string()
      .trim()
      .min(1)
      .max(160)
      .optional()
      .describe(
        'Model name, series, or chipset keyword (for example "iPhone 16 Pro", "Snapdragon 8 Elite", "Sony WF-1000XM5").'
      ),
    category: SUPPORTED_CATEGORY_ENUM.default('all').describe(
      'Canonical category filter across the 38 supported categories (tech, Wave E1 appliances, Wave E2/E5/E6 services, Wave E3 retail, Wave E4 and Wave E5 places, Wave E6 hardware, Real Estate places and organizations, brand chains, bank organizations, bank branch places, hosting/telecom provider organizations, and healthcare/education places), or "all". A category with no published items yet returns empty results.'
    ),
    brand: z
      .string()
      .trim()
      .min(1)
      .max(40)
      .refine(isValidBrandFilter, 'Invalid brand filter')
      .optional()
      .describe('Manufacturer name filter (for example "Apple", "Samsung").'),
    minPriceVnd: z
      .number()
      .finite()
      .positive()
      .max(MAX_VALID_VND_PRICE)
      .optional()
      .describe('Minimum verified listing price floor (VND or PCT).'),
    maxPriceVnd: z
      .number()
      .finite()
      .positive()
      .max(MAX_VALID_VND_PRICE)
      .optional()
      .describe('Maximum verified listing price ceiling (VND or PCT).'),
    province: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(
        (v) => sanitizePlaceAdminCode(v.toLowerCase()) !== null,
        'Invalid province filter'
      )
      .optional()
      .describe(
        'Optional Vietnam province or municipality admin slug for place categories or "all" (for example "ho-chi-minh", "ha-noi", "da-nang").'
      ),
    district: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(
        (v) => sanitizePlaceAdminCode(v.toLowerCase()) !== null,
        'Invalid district filter'
      )
      .optional()
      .describe(
        'Optional Vietnam district admin slug within the specified province for place categories or "all" (requires province, for example "quan-1", "cau-giay").'
      ),
    sector: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine((v) => {
        const cleaned = sanitizeRelationCategorySlug(v);
        return cleaned !== '' && cleaned === v.toLowerCase();
      }, 'Invalid sector filter')
      .optional()
      .describe(
        'Optional chain sector category slug for "chains" or "all" (for example "cafes", "restaurants", "dental-clinics").'
      ),
    bankType: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .refine(
        (v) => sanitizeBankType(v) !== null,
        `Invalid bankType filter. Allowed values: ${BANK_TYPE_CODES.join(', ')}`
      )
      .optional()
      .describe(
        `Optional bank classification filter for "banks" or "all" (${BANK_TYPE_CODES.join(', ')}).`
      ),
    sort: z
      .enum([
        'default',
        'price_asc',
        'price_desc',
        'rating_desc',
        'merchants_desc',
        'newest',
      ])
      .default('rating_desc')
      .describe('Sort order for matched catalog products and items.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_MCP_RESULT_ITEMS)
      .default(5)
      .describe('Maximum results to return (1 to 10, default 5).'),
    locale: MCP_LOCALE_FIELD,
  })
  .superRefine((v, ctx) => {
    if (
      v.minPriceVnd !== undefined &&
      v.maxPriceVnd !== undefined &&
      v.minPriceVnd > v.maxPriceVnd
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'minPriceVnd must not exceed maxPriceVnd',
      });
    }
    const locationCheck = parseCatalogLocationSectorFilters(v.category, {
      province: v.province ?? null,
      district: v.district ?? null,
      sector: v.sector ?? null,
      bankType: v.bankType ?? null,
    });
    if (!locationCheck.ok) {
      ctx.addIssue({
        code: 'custom',
        message: locationCheck.error,
      });
    }
  });

const GetStoreOffersAndPriceTruthInputSchema = z.strictObject({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((v) => isValidSlugToken(v, 120), 'Invalid product slug')
    .describe(
      'Canonical product or item slug on Rate.vn (for example "apple-iphone-16-pro-max-256gb").'
    ),
  officialOnly: z
    .boolean()
    .default(false)
    .describe(
      'When true, keep only verified Official Mall / authorized chain listings.'
    ),
  platform: SUPPORTED_PLATFORM_OR_ALL_ENUM.default('all').describe(
    'Optional filter for one of the 22 tracked Vietnamese retail platforms, or "all".'
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_MCP_RESULT_ITEMS)
    .default(MAX_MCP_RESULT_ITEMS)
    .describe('Maximum verified in-stock offers to return (1 to 10).'),
  locale: MCP_LOCALE_FIELD,
});

const COMPARE_PERSONA_VALUES = [
  'balanced',
  'default',
  'photography',
  'camera',
  'gaming',
  'endurance',
  'business',
  'office',
  'creator',
  'fitness',
  'smart_daily',
  'audiophile',
  'commute_anc',
  'calls_work',
  'study_work',
  'media',
  'value_hunter',
  'value',
] as const;

type ComparePersonaValue = (typeof COMPARE_PERSONA_VALUES)[number];

const COMPARE_WEIGHT_KEYS = Array.from(
  new Set<RatingCriterionKey | 'screen'>([...RATING_CRITERION_KEYS, 'screen'])
);

const COMPARE_WEIGHTS_SHAPE = Object.fromEntries(
  COMPARE_WEIGHT_KEYS.map((key) => [key, z.number().min(0).max(100).optional()])
) as Record<RatingCriterionKey | 'screen', z.ZodOptional<z.ZodNumber>>;

const CompareDevicesByUseCaseInputSchema = z
  .strictObject({
    slugs: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(185)
          .refine(isValidCompareSlugOrPin, 'Invalid compare product slug')
      )
      .min(2)
      .max(4)
      .describe(
        '2 to 4 canonical product slugs in the same category to compare side-by-side.'
      ),
    persona: z
      .enum(COMPARE_PERSONA_VALUES)
      .default('balanced')
      .describe(
        'Preset use-case scoring profile acting on the 5 JReviews criterion keys (up to 5 on tech, 4 without screen on earbuds, screen + value on tvs, screen + performance + value on monitors, performance + camera + battery + value on cameras, performance + value on vps-hosting, value only on other Wave E1-E5 categories where the value slot maps to price on bank-savings, internet-telecom, restaurants, cafes, dental-clinics, spas-aesthetics, credit-cards, and vps-hosting), as well as v7/v8 category criteria keys and category-balanced defaults across all 38 canonical categories.'
      ),
    weights: z
      .strictObject(COMPARE_WEIGHTS_SHAPE)
      .optional()
      .describe(
        'Optional custom weight overrides (0 to 100) accepting any canonical v7/v8 RatingCriterionKey for the locked category (plus legacy screen/camera/value aliases).'
      ),
    locale: MCP_LOCALE_FIELD,
  })
  .refine(
    (v) => new Set(v.slugs.map((s) => s.toLowerCase())).size >= 2,
    'Provide at least 2 distinct product slugs'
  );

const AuditListingUrlInputSchema = z.strictObject({
  url: z
    .string()
    .trim()
    .min(8)
    .max(1024)
    .refine(
      (v) => isSafeCrowdIngestHttpUrl(v),
      'Provide a valid public HTTP/HTTPS listing URL'
    )
    .refine(
      isSupportedRetailOrRateInspectionUrl,
      'URL must belong to one of the 22 supported Vietnamese retail platforms or rate.vn'
    )
    .describe(
      'Public listing URL from one of the 22 supported Vietnamese e-commerce platforms (Shopee, Lazada, Tiki, TikTok Shop, CellphoneS, TGDD, FPT Shop, Hoang Ha, Di Dong Viet, Phong Vu, Dien May Xanh, TopZone, GearVN, Nguyen Kim, ShopDunk, HACOM, Clickbuy, Viettel Store, Pico, MediaMart, MemoryZone, An Phat).'
    ),
  observedPriceVnd: z
    .number()
    .finite()
    .positive()
    .max(MAX_VALID_VND_PRICE)
    .optional()
    .describe(
      'Optional live selling price or rate observed on the page (VND or PCT).'
    ),
  observedOriginalPriceVnd: z
    .number()
    .finite()
    .positive()
    .max(MAX_VALID_VND_PRICE)
    .optional()
    .describe(
      'Optional strikethrough original price or rate declared by the seller (VND or PCT).'
    ),
  locale: MCP_LOCALE_FIELD,
});

const GetGenuineDealsInputSchema = z.strictObject({
  category: SUPPORTED_CATEGORY_ENUM.default('all').describe(
    'Canonical category filter across the 38 supported categories, or "all". Deal Radar covers the 19 non-place, non-organization categories and always returns empty results for Wave E4, Wave E5, and Real Estate, chain, bank, service provider, healthcare, or education places or organizations (restaurants, cafes, hotels, homestays, dental-clinics, gyms-fitness, spas-aesthetics, english-centers, real-estate-projects, real-estate-developers, real-estate-contractors, property-management, chains, banks, bank-branches, hosting-providers, telecom-providers, hospitals-clinics, schools), as well as any category with no published items yet.'
  ),
  platform: SUPPORTED_PLATFORM_OR_ALL_ENUM.default('all').describe(
    'Optional filter for one of the 22 tracked retail platforms, or "all".'
  ),
  maxBudgetVnd: z
    .number()
    .finite()
    .positive()
    .max(MAX_VALID_VND_PRICE)
    .optional()
    .describe(
      'Optional maximum budget or rate ceiling (VND or PCT) for returned deals.'
    ),
  officialOnly: z
    .boolean()
    .default(false)
    .describe(
      'When true, return deals from Official Mall / authorized stores only.'
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_MCP_RESULT_ITEMS)
    .default(MAX_MCP_RESULT_ITEMS)
    .describe('Maximum genuine deals to return (1 to 10, default 10).'),
  locale: MCP_LOCALE_FIELD,
});

const OptimizeComboCartInputSchema = z
  .strictObject({
    items: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(120)
          .refine(isSafeComboSlugToken, 'Invalid product or item slug')
      )
      .min(COMBO_CART_MIN_ITEMS)
      .max(COMBO_CART_MAX_ITEMS)
      .describe(
        '2 to 5 distinct canonical product or Item slugs (for example ["apple-iphone-16-128gb", "apple-airpods-pro-2-usb-c"]).'
      ),
    officialOnly: z
      .boolean()
      .default(false)
      .describe(
        'When true, keep only verified Official Mall / authorized retail chain listings.'
      ),
    minTrust: z
      .number()
      .min(0)
      .max(100)
      .default(COMBO_CART_DEFAULT_MIN_TRUST)
      .describe(
        'Minimum seller trust score (0 to 100, default 80). Sellers without a measured risk score are excluded when minTrust > 0.'
      ),
    maxStores: z
      .number()
      .int()
      .min(COMBO_CART_MIN_MAX_STORES)
      .max(COMBO_CART_MAX_MAX_STORES)
      .default(COMBO_CART_DEFAULT_MAX_STORES)
      .describe(
        'Maximum number of distinct stores allowed in Plan B multi-store optimization (1 to 5, default 3).'
      ),
    shippingVndPerOrder: z
      .number()
      .int()
      .min(0)
      .max(COMBO_CART_MAX_SHIPPING_VND)
      .default(COMBO_CART_DEFAULT_SHIPPING_VND)
      .describe(
        'Estimated shipping fee in VND applied once per distinct store order (0 to 500000, default 0).'
      ),
    locale: MCP_LOCALE_FIELD,
  })
  .refine(
    (v) => deduplicateComboSlugs(v.items).length >= COMBO_CART_MIN_ITEMS,
    {
      message: `Provide at least ${COMBO_CART_MIN_ITEMS} distinct product slugs`,
    }
  );

const CalculateEffectivePriceInputSchema = z.strictObject({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(185)
    .refine(isValidCompareSlugOrPin, 'Invalid product or item slug')
    .describe(
      'Canonical product, Item, or variant-pinned slug (for example "apple-iphone-16-pro-max-256gb" or "iphone-16-pro-max@256gb").'
    ),
  discountMode: z
    .enum(['fixed', 'percent'])
    .default('fixed')
    .describe(
      'Voucher discount mode: "fixed" (VND amount) or "percent" (percentage with optional VND cap).'
    ),
  discountAmountVnd: z
    .number()
    .int()
    .min(0)
    .max(MAX_VALID_VND_PRICE)
    .default(0)
    .describe(
      `Fixed voucher discount in VND when discountMode is "fixed" (0 to ${MAX_VALID_VND_PRICE}).`
    ),
  discountPercent: z
    .number()
    .min(0)
    .max(MAX_VOUCHER_PERCENT)
    .default(0)
    .describe(
      'Percentage voucher discount (0 to 80) when discountMode is "percent".'
    ),
  discountMaxCapVnd: z
    .number()
    .int()
    .min(0)
    .max(MAX_VALID_VND_PRICE)
    .nullable()
    .optional()
    .describe(
      'Optional maximum VND discount cap when discountMode is "percent" (null or 0 for uncapped).'
    ),
  tradeInEnabled: z
    .boolean()
    .default(false)
    .describe(
      'When true, factor in store trade-in credit and bonus against private self-resale benchmark.'
    ),
  oldDeviceResaleBenchmarkVnd: z
    .number()
    .int()
    .min(0)
    .max(MAX_VALID_VND_PRICE)
    .default(0)
    .describe(
      'Estimated private self-resale market benchmark in VND for the trade-in device.'
    ),
  tradeInConditionTier: z
    .enum(['grade_1_mint', 'grade_2_light_wear', 'grade_3_battery_under_85'])
    .default('grade_1_mint')
    .describe(
      'Trade-in device condition multiplier: grade_1_mint (100%), grade_2_light_wear (85%), grade_3_battery_under_85 (70%).'
    ),
  tradeInBonusVnd: z
    .number()
    .int()
    .min(0)
    .max(MAX_VALID_VND_PRICE)
    .default(0)
    .describe('Retailer trade-in subsidy bonus in VND.'),
  installmentTerm: z
    .union([
      z.literal('cash'),
      z.literal(3),
      z.literal(6),
      z.literal(9),
      z.literal(12),
    ])
    .default('cash')
    .describe('Payment plan: "cash" or installment months (3, 6, 9, 12).'),
  installmentFeePercent: z
    .number()
    .min(0)
    .max(MAX_INSTALLMENT_FEE_PERCENT)
    .default(0)
    .describe(
      'Card conversion / installment fee percentage (0 to 15, ignored when installmentTerm is "cash").'
    ),
  locale: MCP_LOCALE_FIELD,
});

const PLACE_CATEGORY_SLUGS_TUPLE = [
  ...WAVE_E4_PLACE_CATEGORY_SLUGS,
  ...WAVE_E5_PLACE_CATEGORY_SLUGS,
  ...REAL_ESTATE_PLACE_CATEGORY_SLUGS,
  ...BANK_BRANCH_PLACE_CATEGORY_SLUGS,
  ...HOSPITAL_CLINIC_PLACE_CATEGORY_SLUGS,
  ...SCHOOL_PLACE_CATEGORY_SLUGS,
] as [string, ...string[]];

export const SUPPORTED_PLACE_CATEGORY_ENUM = z
  .enum(PLACE_CATEGORY_SLUGS_TUPLE)
  .refine(
    (v) => isPlaceCategorySlug(v),
    `Category must be a valid Place category slug (${PLACE_CATEGORY_SLUGS_TUPLE.join(', ')})`
  );

const GetChainBranchesInputSchema = z
  .strictObject({
    slug: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((v) => isValidSlugToken(v, 120), 'Invalid chain slug')
      .describe(
        'Canonical brand chain or bank organization slug on Rate.vn (for example "highlands-coffee", "vietcombank").'
      ),
    province: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(
        (v) => sanitizePlaceAdminCode(v.toLowerCase()) !== null,
        'Invalid province filter'
      )
      .optional()
      .describe(
        'Optional Vietnam province or municipality admin slug (for example "ho-chi-minh", "ha-noi", "da-nang").'
      ),
    district: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(
        (v) => sanitizePlaceAdminCode(v.toLowerCase()) !== null,
        'Invalid district filter'
      )
      .optional()
      .describe(
        'Optional Vietnam district admin slug within the specified province (requires province, for example "quan-1", "cau-giay").'
      ),
    sort: z
      .enum(['rating_desc', 'name_asc'])
      .default('rating_desc')
      .describe(
        'Sort order for chain branches ("rating_desc" or "name_asc", default "rating_desc").'
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_MCP_CHAIN_BRANCH_LIMIT)
      .default(DEFAULT_MCP_CHAIN_BRANCH_LIMIT)
      .describe('Maximum branches to return (1 to 50, default 20).'),
    offset: z
      .number()
      .int()
      .min(0)
      .max(MAX_MCP_CHAIN_BRANCH_OFFSET)
      .default(0)
      .describe('Pagination offset (0 to 500, default 0).'),
    locale: MCP_LOCALE_FIELD,
  })
  .superRefine((v, ctx) => {
    if (v.district !== undefined && v.province === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['district'],
        message: 'district parameter requires province parameter',
      });
    }
  });

const GetPlaceLocationFacetsInputSchema = z.strictObject({
  category: SUPPORTED_PLACE_CATEGORY_ENUM.describe(
    `Canonical Place category slug (${PLACE_CATEGORY_SLUGS_TUPLE.join(', ')}).`
  ),
  province: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine(
      (v) => sanitizePlaceAdminCode(v.toLowerCase()) !== null,
      'Invalid province filter'
    )
    .optional()
    .describe(
      'Optional Vietnam province or municipality admin slug to filter district facets (for example "ho-chi-minh", "ha-noi").'
    ),
});

const GetItemRelationsInputSchema = z.strictObject({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((v) => isValidSlugToken(v, 120), 'Invalid item or product slug')
    .describe(
      'Canonical Item or product slug on Rate.vn (for example "highlands-coffee", "vinhomes-grand-park").'
    ),
  locale: MCP_LOCALE_FIELD,
});

const GetBankTypeFacetsInputSchema = z.strictObject({});

type McpToolName =
  | 'search_verified_catalog'
  | 'get_22_store_offers_and_price_truth'
  | 'compare_devices_by_use_case'
  | 'audit_listing_url'
  | 'get_genuine_deals'
  | 'optimize_combo_cart'
  | 'calculate_effective_price'
  | 'get_chain_branches'
  | 'get_place_location_facets'
  | 'get_item_relations'
  | 'get_bank_type_facets';

interface McpToolAnnotations {
  title: string;
  readOnlyHint: true;
  destructiveHint: false;
  idempotentHint: true;
  openWorldHint: false;
}

export interface McpToolDefinition {
  name: McpToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: McpToolAnnotations;
}

function exportToolInputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const raw = z.toJSONSchema(schema, {
    io: 'input',
    target: 'draft-2020-12',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  return {
    ...raw,
    type: 'object',
    additionalProperties: false,
  };
}

const READ_ONLY_ANNOTATIONS = (title: string): McpToolAnnotations => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'search_verified_catalog',
    title: 'Search Verified Catalog',
    description: `Search normalized products and items across ${MCP_CATEGORY_COVERAGE_TEXT} A category with no published items yet returns empty results. Supports brand, price (VND, or PCT rates for bank-savings), place location (province, district), chain sector, and bank type (bankType) filters, excludes sold-out and bait-price traps from floor prices, and returns canonical_citation_url plus freshness timestamps (max 10 items).`,
    inputSchema: exportToolInputJsonSchema(SearchVerifiedCatalogInputSchema),
    annotations: READ_ONLY_ANNOTATIONS('Search Verified Catalog'),
  },
  {
    name: 'get_22_store_offers_and_price_truth',
    title: 'Get 22-Store Offers & Price Truth',
    description:
      'Return verified in-stock offers across 22 Vietnamese retail platforms, historical floor/median price truth, Deal Radar fake-sale flags, Bayesian rating, and 6-axis Review Trust Model v2 summary for a product slug (max 10 offers).',
    inputSchema: exportToolInputJsonSchema(
      GetStoreOffersAndPriceTruthInputSchema
    ),
    annotations: READ_ONLY_ANNOTATIONS('Get 22-Store Offers & Price Truth'),
  },
  {
    name: 'compare_devices_by_use_case',
    title: 'Compare Products by Use Case',
    description:
      'Compare 2 to 4 same-category product slugs side-by-side across category-scoped specs (full 10 groups on smartphones/tablets/laptops, fewer on smartwatches/earbuds/tvs/appliances/monitors/cameras, availability + regulatory on Wave E2/E3/E4/E5/E6 services, Real Estate, chains, banks, hosting-providers, and telecom-providers), verified multi-store floor prices, and category JReviews criteria (up to 5 on tech: screen, performance, camera, battery, value with earbuds omitting screen; screen + value on tvs; screen + performance + value on monitors; performance + camera + battery + value on cameras; performance + value on vps-hosting; value only on other Wave E1-E5 categories, where the value slot maps to price on bank-savings, internet-telecom, restaurants, cafes, dental-clinics, spas-aesthetics, credit-cards, and vps-hosting) plus full v7/v8 category criteria keys (category_criteria_scores_5) and directory metadata, with persona or custom overrides across category criteria. Returns an insufficient-products error (ok: false, isError: true) when fewer than two requested slugs resolve.',
    inputSchema: exportToolInputJsonSchema(CompareDevicesByUseCaseInputSchema),
    annotations: READ_ONLY_ANNOTATIONS('Compare Products by Use Case'),
  },
  {
    name: 'audit_listing_url',
    title: 'Audit Marketplace Listing URL',
    description:
      'Inspect a product listing URL from any of the 22 supported Vietnamese marketplaces and retail chains, returning catalog match, 5-level fake-discount price verdict, accessory gatekeeper check, and DOSafe + AI review seller risk scores.',
    inputSchema: exportToolInputJsonSchema(AuditListingUrlInputSchema),
    annotations: READ_ONLY_ANNOTATIONS('Audit Marketplace Listing URL'),
  },
  {
    name: 'get_genuine_deals',
    title: 'Get Genuine Multi-Store Floor Deals',
    description:
      'List verified below-median and cross-platform floor deals across 22 Vietnamese retail platforms (limit <= 10, optional filter across the 38 categories), filtering out sold-out listings, implausibly low bait traps, high-risk sellers, and inflated strikethrough fake sales. Deal Radar covers the 19 non-place, non-organization categories and always returns no deals (empty results) for Wave E4, Wave E5, and Real Estate, chain, bank, service provider, healthcare, or education places or organizations (restaurants, cafes, hotels, homestays, dental-clinics, gyms-fitness, spas-aesthetics, english-centers, real-estate-projects, real-estate-developers, real-estate-contractors, property-management, chains, banks, bank-branches, hosting-providers, telecom-providers, hospitals-clinics, schools) or any category with no published items yet.',
    inputSchema: exportToolInputJsonSchema(GetGenuineDealsInputSchema),
    annotations: READ_ONLY_ANNOTATIONS('Get Genuine Multi-Store Floor Deals'),
  },
  {
    name: 'optimize_combo_cart',
    title: 'Optimize Multi-Store Combo Cart',
    description:
      'Compute exact single-store (Plan A) and bounded multi-store (Plan B, up to 5 stores) purchasing plans for 2 to 5 product or Item slugs, excluding sold-out/bait offers, preserving retired-variant selection safety, and auditing merchant-wide verified_safe trust badges.',
    inputSchema: exportToolInputJsonSchema(OptimizeComboCartInputSchema),
    annotations: READ_ONLY_ANNOTATIONS('Optimize Multi-Store Combo Cart'),
  },
  {
    name: 'calculate_effective_price',
    title: 'Calculate Effective Price & VN/A Spread',
    description:
      'Estimate net cash payable, monthly installment payments, and store trade-in vs self-resale delta after vouchers and card fees for both the cheapest plausible offer (with origin and seller_channel) and the Official VN/A offer (marked is_reference_estimate: true).',
    inputSchema: exportToolInputJsonSchema(CalculateEffectivePriceInputSchema),
    annotations: READ_ONLY_ANNOTATIONS(
      'Calculate Effective Price & VN/A Spread'
    ),
  },
  {
    name: 'get_chain_branches',
    title: 'Get Brand Chain Branches & Location Facets',
    description:
      'Resolve a published brand chain or bank organization by slug and return paginated Place branches (limit 1 to 50, offset 0 to 500) with optional province/district filtering, sort (rating_desc or name_asc), 5-star normalized display ratings, province/district branch counts, and canonical branch URLs.',
    inputSchema: exportToolInputJsonSchema(GetChainBranchesInputSchema),
    annotations: READ_ONLY_ANNOTATIONS(
      'Get Brand Chain Branches & Location Facets'
    ),
  },
  {
    name: 'get_place_location_facets',
    title: 'Get Place Location Facets',
    description:
      'Return Vietnam province and district item counts for a canonical Place category (restaurants, cafes, hotels, homestays, dental-clinics, gyms-fitness, spas-aesthetics, english-centers, real-estate-projects, bank-branches, hospitals-clinics, schools), with optional province filtering.',
    inputSchema: exportToolInputJsonSchema(GetPlaceLocationFacetsInputSchema),
    annotations: READ_ONLY_ANNOTATIONS('Get Place Location Facets'),
  },
  {
    name: 'get_item_relations',
    title: 'Get Item Relations Graph',
    description:
      'Resolve a published Item or catalog slug and return outgoing and incoming item_relations (part_of_chain, developed_by, built_by, managed_by, issued_by, made_by, provided_by) with localized relation labels, 5-star normalized ratings, aggregate reverse stats, and canonical item URLs.',
    inputSchema: exportToolInputJsonSchema(GetItemRelationsInputSchema),
    annotations: READ_ONLY_ANNOTATIONS('Get Item Relations Graph'),
  },
  {
    name: 'get_bank_type_facets',
    title: 'Get Bank Type Facets',
    description:
      'Return canonical bank_type classification counts (state_owned, joint_stock, foreign, digital_bank) with localized English and Vietnamese labels for published bank organizations on Rate.vn.',
    inputSchema: exportToolInputJsonSchema(GetBankTypeFacetsInputSchema),
    annotations: READ_ONLY_ANNOTATIONS('Get Bank Type Facets'),
  },
] as const;

interface McpResolvedCompareTarget {
  variantSlug: string | null;
  itemId: string | null;
}

export interface McpDataReaders {
  getCachedMasterProducts: (
    params?: MasterProductFilterParams
  ) => Promise<MasterProduct[]>;
  getCachedMasterProductBySlug: (slug: string) => Promise<MasterProduct | null>;
  getCachedMasterProductOffers: (
    masterProductId: string
  ) => Promise<MerchantOffer[]>;
  getCachedMasterProductReviews: (
    masterProductId: string
  ) => Promise<ReviewItem[]>;
  getCachedMasterProductReviewSummary: (
    masterProductId: string,
    existingReviews?: ReviewItem[]
  ) => Promise<ReviewAnalysisSummary>;
  getCachedMasterProductPriceHistory: (
    masterProductId: string,
    existingOffers?: MerchantOffer[]
  ) => Promise<MasterProductPriceHistorySummary>;
  getCachedCompareMasterProducts: (
    slugsCsv: string
  ) => Promise<MasterProduct[]>;
  getCachedFilteredReviewCountsByMaster: () => Promise<FilteredReviewCountsByMaster>;
  getCachedInspectProductOrShopUrl: (
    rawQuery: string
  ) => Promise<UrlInspectionResult>;
  getCrossPlatformDealRadar: (options?: {
    categorySlug?: CanonicalCategorySlug | 'all';
    platform?: string;
    limit?: number;
  }) => Promise<CrossPlatformDealRadarResponse>;
  resolveCompareTokenTarget?: (
    rawToken: string
  ) => Promise<McpResolvedCompareTarget>;
  resolveWatchlistSlug?: ComboCartDataReaders['resolveWatchlistSlug'];
  getMasterProductOffersBatch?: ComboCartDataReaders['getMasterProductOffersBatch'];
  getCachedMerchantProfileById?: ComboCartDataReaders['getCachedMerchantProfileById'];
  getCachedCategorySlugById?: ComboCartDataReaders['getCachedCategorySlugById'];
  getCategorySlugByIdUncached?: ComboCartDataReaders['getCategorySlugByIdUncached'];
  getPlaceItemIdsByLocation?: (
    categorySlug: string,
    provinceCode: string,
    districtCode?: string | null
  ) => Promise<string[]>;
  getChainItemIdsBySector?: (sectorSlug: string) => Promise<string[]>;
  getBankItemIdsByType?: (bankType: string) => Promise<string[]>;
  getCachedBankTypeFacets?: () => Promise<BankTypeFacet[]>;
  resolvePublishedChainItemBySlug?: (
    slug: string
  ) => Promise<PublishedChainItemRecord | null>;
  getCachedChainBranches?: (
    chainItemId: string,
    options?: GetChainBranchesOptions
  ) => Promise<ChainBranchesPayload>;
  getPlaceLocationFacets?: (
    categorySlug: string,
    provinceCode?: string | null
  ) => Promise<PlaceLocationFacetsPayload>;
  getCachedItemBySlug?: (slug: string) => Promise<RateItem | null>;
  getCachedItemRelations?: (itemId: string) => Promise<ItemRelationsPayload>;
  nowIso?: () => string;
}

const ITEM_RESOLVER_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/;

async function defaultResolveCompareTokenTarget(
  rawToken: string
): Promise<McpResolvedCompareTarget> {
  const typed = splitComparePinToken(rawToken, true);
  const lower = splitComparePinToken(rawToken, false);
  if (!ITEM_RESOLVER_SLUG_REGEX.test(typed.slug)) {
    return typed.variantKey === null
      ? { variantSlug: lower.slug, itemId: null }
      : { variantSlug: null, itemId: null };
  }
  try {
    const found = await lookupSlugAnyCase(
      typed.slug,
      getCachedCatalogSlugResolution
    );
    const catalogRes = found.found;
    const cmpRes =
      !catalogRes || catalogRes.kind === 'unlinked'
        ? { kind: 'unlinked' as const }
        : catalogRes.kind === 'item'
          ? {
              kind: 'item' as const,
              item: catalogRes.item,
              variants: await getCachedItemVariants(catalogRes.item),
            }
          : {
              kind: 'variant' as const,
              item: catalogRes.item,
              variant: catalogRes.variant,
              variants: await getCachedItemVariants(catalogRes.item),
              retired: catalogRes.retired,
            };
    const target = compareTarget(cmpRes, lower);
    if (!target) {
      return { variantSlug: null, itemId: null };
    }
    return { variantSlug: target.variantSlug, itemId: target.itemId };
  } catch {
    return typed.variantKey === null
      ? { variantSlug: lower.slug, itemId: null }
      : { variantSlug: null, itemId: null };
  }
}

const DEFAULT_MCP_READERS: McpDataReaders = {
  getCachedMasterProducts,
  getCachedMasterProductBySlug,
  getCachedMasterProductOffers,
  getCachedMasterProductReviews,
  getCachedMasterProductReviewSummary,
  getCachedMasterProductPriceHistory,
  getCachedCompareMasterProducts,
  getCachedFilteredReviewCountsByMaster,
  getCachedInspectProductOrShopUrl,
  getCrossPlatformDealRadar,
  resolveCompareTokenTarget: defaultResolveCompareTokenTarget,
  resolveWatchlistSlug,
  getMasterProductOffersBatch,
  getCachedMerchantProfileById,
  getCachedCategorySlugById,
  getPlaceItemIdsByLocation,
  getChainItemIdsBySector,
  getBankItemIdsByType,
  getCachedBankTypeFacets,
  resolvePublishedChainItemBySlug,
  getCachedChainBranches,
  getPlaceLocationFacets: getCachedPlaceLocationFacets,
  getCachedItemBySlug,
  getCachedItemRelations,
  nowIso: () => new Date().toISOString(),
};

function ownNumericWeight(
  record: Record<string, unknown> | undefined,
  key: string
): number | undefined {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) {
    return undefined;
  }
  const val = record[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function legacyAliasWeight(
  categorySlug: CanonicalCategorySlug,
  criterionKey: RatingCriterionKey,
  rawWeights: Record<string, unknown>
): number | undefined {
  if (criterionKey === 'display' && categorySlug !== 'earbuds') {
    return ownNumericWeight(rawWeights, 'screen');
  }
  if (criterionKey === 'sound' && categorySlug === 'earbuds') {
    return ownNumericWeight(rawWeights, 'screen');
  }
  if (criterionKey === 'anc' && categorySlug === 'earbuds') {
    return ownNumericWeight(rawWeights, 'camera');
  }
  if (criterionKey === 'price') {
    return ownNumericWeight(rawWeights, 'value');
  }
  if (criterionKey === 'value') {
    return ownNumericWeight(rawWeights, 'price');
  }
  return undefined;
}

function resolveCategoryCompareWeights(
  categorySlug: CanonicalCategorySlug,
  persona: ComparePersonaValue,
  rawWeights: Record<string, unknown> | undefined
): {
  defaultWeights: Partial<Record<RatingCriterionKey, number>>;
  requestedWeights: Partial<Record<RatingCriterionKey, number>>;
} {
  const criteria = getRatingCriteria(categorySlug);
  const defaults = defaultCategoryWeights(categorySlug);
  const presetWeights: Partial<Record<RatingCriterionKey, number>> =
    persona === 'balanced' || persona === 'default'
      ? defaults
      : persona === 'business' && categorySlug === 'smartphones'
        ? {
            display: 35,
            performance: 25,
            camera: 10,
            battery: 20,
            value: 10,
            design: 0,
            software: 0,
          }
        : resolveCategoryPreset(categorySlug, persona).weights;

  const hasExplicitWeights =
    rawWeights !== undefined &&
    Object.keys(rawWeights).some(
      (k) => ownNumericWeight(rawWeights, k) !== undefined
    );

  const requestedWeights: Partial<Record<RatingCriterionKey, number>> = {};
  if (!hasExplicitWeights) {
    for (const c of criteria) {
      requestedWeights[c.key] = presetWeights[c.key] ?? c.weight;
    }
    return { defaultWeights: defaults, requestedWeights };
  }

  for (const c of criteria) {
    const direct = ownNumericWeight(rawWeights, c.key);
    const resolved =
      direct !== undefined
        ? direct
        : legacyAliasWeight(categorySlug, c.key, rawWeights);
    requestedWeights[c.key] = resolved ?? 0;
  }
  return { defaultWeights: defaults, requestedWeights };
}

function toWellFormedString(raw: string): string {
  const maybeWellFormed = (raw as string & { toWellFormed?: () => string })
    .toWellFormed;
  if (typeof maybeWellFormed === 'function') {
    return maybeWellFormed.call(raw);
  }
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw[i]! + raw[i + 1]!;
        i++;
      } else {
        out += '\ufffd';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += raw[i]!;
    }
  }
  return out;
}

function deepSanitizeWellFormed<T>(value: T): T {
  if (typeof value === 'string') {
    return toWellFormedString(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => deepSanitizeWellFormed(entry)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
      if (!Object.hasOwn(value, key)) continue;
      const safeKey = toWellFormedString(key);
      if (FORBIDDEN_OBJECT_KEYS.has(safeKey)) continue;
      out[safeKey] = deepSanitizeWellFormed(
        (value as Record<string, unknown>)[key]
      );
    }
    return out as T;
  }
  return value;
}

function sanitizeMcpPublicText(raw: unknown, maxLength = 320): string {
  if (typeof raw !== 'string') return '';
  const cleaned = toWellFormedString(raw)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLength
    ? cleaned.slice(0, maxLength).trim()
    : cleaned;
}

function sanitizeMcpDisplayName(
  product: ProductDisplayTitleInput | null | undefined,
  locale: SupportedRateLocale,
  categorySlug?: string | null
): string {
  return sanitizeMcpPublicText(
    formatProductDisplayTitle(product, locale, { categorySlug }),
    240
  );
}

function isSafeExternalHttpUrlWithMax(
  rawUrl: string,
  maxLength = 2048
): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > maxLength ||
    /\s/.test(trimmed) ||
    /\p{Cc}/u.test(trimmed)
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) return false;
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
      return false;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sanitizeExternalOfferUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = toWellFormedString(raw).trim();
  if (!isSafeExternalHttpUrlWithMax(trimmed, 2048)) return null;
  return trimmed;
}

function buildCanonicalRateUrl(pathOrHref: string): string {
  const cleaned =
    typeof pathOrHref === 'string' ? toWellFormedString(pathOrHref).trim() : '';
  if (
    !cleaned ||
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    cleaned.includes('\\') ||
    /[\s\p{Cc}]/u.test(cleaned)
  ) {
    return CANONICAL_RATE_ORIGIN;
  }
  const pathPart = cleaned.split(/[?#]/)[0] ?? '';
  const segments = pathPart.split('/').filter(Boolean);
  if (segments.some((seg) => seg === '.' || seg === '..')) {
    return CANONICAL_RATE_ORIGIN;
  }
  return `${CANONICAL_RATE_ORIGIN}${cleaned}`;
}

function buildSafeMerchantCitationUrl(
  rawMerchantId: unknown,
  fallbackUrl: string
): string {
  const safeId = sanitizeCachedEntityId(rawMerchantId);
  return safeId
    ? buildCanonicalRateUrl(`/merchants/${encodeURIComponent(safeId)}`)
    : fallbackUrl;
}

function resolveValidIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function resolveProductObservedAt(
  product: { updated_at?: unknown } | null | undefined,
  fallbackIso: string
): {
  observedAt: string;
  freshnessSource: 'product_updated_at' | 'cache_snapshot';
} {
  const fromProduct = resolveValidIsoTimestamp(product?.updated_at);
  if (fromProduct) {
    return { observedAt: fromProduct, freshnessSource: 'product_updated_at' };
  }
  return { observedAt: fallbackIso, freshnessSource: 'cache_snapshot' };
}

function computeMedianPrice(
  prices: readonly number[],
  currency?: string | null
): number | null {
  const valid = prices
    .filter((v) => Number.isFinite(v) && v > 0 && v <= MAX_VALID_VND_PRICE)
    .sort((a, b) => a - b);
  if (valid.length === 0) return null;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) {
    const val = sanitizeCurrencyPriceValue(valid[mid]!, currency);
    return val > 0 ? val : null;
  }
  const avg = (valid[mid - 1]! + valid[mid]!) / 2;
  if (normalizePriceCurrency(currency) === 'PCT') {
    const roundedPct = Math.round(avg * 100) / 100;
    return roundedPct > 0 ? roundedPct : null;
  }
  return Math.round(avg);
}

function getPlausibleInStockMerchantOffers(offers: readonly MerchantOffer[]): {
  inStockOffers: MerchantOffer[];
  plausibleInStockOffers: MerchantOffer[];
  excludedUnavailableCount: number;
  excludedBaitCount: number;
} {
  const safeAll = Array.isArray(offers)
    ? offers.filter((o): o is MerchantOffer =>
        Boolean(o && typeof o === 'object' && !Array.isArray(o))
      )
    : [];
  const inStockOffers = safeAll.filter((o) => {
    if (!isOfferCurrent(o)) return false;
    const price = parseFiniteDecimalInput(o.price_current);
    return Number.isFinite(price) && price > 0 && price <= MAX_VALID_VND_PRICE;
  });
  const plausibleInStockOffers = plausibleOffers(inStockOffers);
  return {
    inStockOffers,
    plausibleInStockOffers,
    excludedUnavailableCount: Math.max(
      0,
      safeAll.length - inStockOffers.length
    ),
    excludedBaitCount: Math.max(
      0,
      inStockOffers.length - plausibleInStockOffers.length
    ),
  };
}

function resolveExpertRating10(product: MasterProduct): number | null {
  const raw = parseFiniteDecimalInput(product.expert_rating);
  if (!Number.isFinite(raw) || raw <= 0 || raw > 100) return null;
  const normalized10 = raw > 10 ? raw / 10 : raw <= 5 ? raw * 2 : raw;
  return roundScore(Math.min(10, normalized10), 1);
}

function toBoundedPositiveVndOrNull(
  raw: unknown,
  currency?: string | null
): number | null {
  const parsed = parseFiniteDecimalInput(raw);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_VALID_VND_PRICE) {
    return null;
  }
  const normalized = sanitizeCurrencyPriceValue(parsed, currency);
  return normalized > 0 ? normalized : null;
}

function sanitizeMcpErrorMessage(
  rawMessage: unknown,
  fallbackMessage: string
): string {
  if (typeof rawMessage !== 'string') return fallbackMessage;
  const cleaned = toWellFormedString(rawMessage)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || DB_INTERNAL_ERROR_REGEX.test(cleaned)) {
    return fallbackMessage;
  }
  return cleaned.length > MAX_SAFE_PUBLIC_ERROR_LENGTH
    ? `${cleaned.slice(0, MAX_SAFE_PUBLIC_ERROR_LENGTH - 3).trim()}...`
    : cleaned;
}

function formatZodIssuesForMcp(issues: readonly z.core.$ZodIssue[]): string {
  const parts: string[] = [];
  for (const issue of issues.slice(0, 4)) {
    const rawPath =
      issue.path.length > 0
        ? issue.path.map((seg) => String(seg)).join('.')
        : 'arguments';
    const pathLabel = sanitizeMcpPublicText(rawPath, 64) || 'arguments';
    const msg = sanitizeMcpErrorMessage(issue.message, 'invalid value');
    parts.push(`${pathLabel}: ${msg}`);
  }
  const combined =
    parts.length > 0
      ? `Invalid tool arguments (${parts.join('; ')})`
      : 'Invalid tool arguments';
  return sanitizeMcpErrorMessage(combined, 'Invalid tool arguments');
}

interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

function buildToolCallResult(
  payload: Record<string, unknown>,
  isError = false
): McpToolCallResult {
  const sanitized = deepSanitizeWellFormed(payload);
  return {
    content: [{ type: 'text', text: JSON.stringify(sanitized) }],
    structuredContent: sanitized,
    ...(isError ? { isError: true } : {}),
  };
}

async function executeSearchVerifiedCatalog(
  rawArgs: z.infer<typeof SearchVerifiedCatalogInputSchema>,
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  const categoryUrl =
    rawArgs.category === 'all'
      ? CANONICAL_RATE_ORIGIN
      : buildCanonicalRateUrl(`/${rawArgs.category}`);
  const locationCheck = parseCatalogLocationSectorFilters(rawArgs.category, {
    province: rawArgs.province ?? null,
    district: rawArgs.district ?? null,
    sector: rawArgs.sector ?? null,
    bankType: rawArgs.bankType ?? null,
  });
  if (!locationCheck.ok) {
    return buildToolCallResult(
      {
        ok: false,
        tool: 'search_verified_catalog',
        error: locationCheck.error,
        category_filter: rawArgs.category,
        canonical_citation_url: categoryUrl,
        observed_at: snapshotAt,
      },
      true
    );
  }

  const resolvedItemIds = await resolveCatalogLocationSectorItemIds(
    rawArgs.category,
    locationCheck.filters,
    {
      getPlaceItemIdsByLocation:
        readers.getPlaceItemIdsByLocation ??
        DEFAULT_MCP_READERS.getPlaceItemIdsByLocation,
      getChainItemIdsBySector:
        readers.getChainItemIdsBySector ??
        DEFAULT_MCP_READERS.getChainItemIdsBySector,
      getBankItemIdsByType:
        readers.getBankItemIdsByType ??
        DEFAULT_MCP_READERS.getBankItemIdsByType,
    }
  );
  if (resolvedItemIds !== undefined && resolvedItemIds.length === 0) {
    return buildToolCallResult({
      ok: true,
      tool: 'search_verified_catalog',
      category_filter: rawArgs.category,
      returned_count: 0,
      max_limit: MAX_MCP_RESULT_ITEMS,
      canonical_citation_url: categoryUrl,
      observed_at: snapshotAt,
      items: [],
    });
  }

  const limit = Math.min(rawArgs.limit, MAX_MCP_RESULT_ITEMS);
  const needsVerifiedPriceFilteringOrSorting =
    rawArgs.minPriceVnd !== undefined ||
    rawArgs.maxPriceVnd !== undefined ||
    rawArgs.sort === 'price_asc' ||
    rawArgs.sort === 'price_desc';
  const candidateLimit = needsVerifiedPriceFilteringOrSorting
    ? Math.min(MAX_SEARCH_PRICE_FILTER_CANDIDATES, Math.max(limit * 3, 24))
    : limit;

  const products = await readers.getCachedMasterProducts({
    categorySlug: rawArgs.category,
    brands: rawArgs.brand ? [rawArgs.brand] : undefined,
    ...(resolvedItemIds !== undefined ? { itemIds: resolvedItemIds } : {}),
    search: rawArgs.query,
    minPrice: rawArgs.minPriceVnd,
    maxPrice: rawArgs.maxPriceVnd,
    sort: rawArgs.sort,
    limit: candidateLimit,
  });

  const boundedCandidates = products.slice(0, candidateLimit);
  const offersList = await Promise.all(
    boundedCandidates.map((p) => readers.getCachedMasterProductOffers(p.id))
  );

  const computedItems = boundedCandidates.map((stored, idx) => {
    const category = getMasterProductCategorySlug(stored);
    const scoped = applyCategorySpecTemplate(category, stored);
    const rawOffers = offersList[idx] ?? [];
    const currency = resolveListingPriceCurrency({
      categorySlug: category,
      master: scoped,
      offers: rawOffers,
    });
    const {
      inStockOffers,
      plausibleInStockOffers,
      excludedUnavailableCount,
      excludedBaitCount,
    } = getPlausibleInStockMerchantOffers(rawOffers);
    const plausiblePrices = plausibleInStockOffers
      .map((o) =>
        sanitizeCurrencyPriceValue(
          parseFiniteDecimalInput(o.price_current),
          o.currency ?? currency
        )
      )
      .filter((p) => p > 0 && p <= MAX_VALID_VND_PRICE);
    const verifiedMinPrice =
      plausiblePrices.length > 0 ? Math.min(...plausiblePrices) : null;
    const verifiedMaxPrice =
      plausiblePrices.length > 0 ? Math.max(...plausiblePrices) : null;
    const verifiedMedianPrice = computeMedianPrice(plausiblePrices, currency);
    const href = getMasterProductHref(scoped);
    const { observedAt, freshnessSource } = resolveProductObservedAt(
      scoped,
      snapshotAt
    );

    return {
      slug: sanitizeMcpPublicText(scoped.slug, 120),
      name: sanitizeMcpPublicText(scoped.name, 240),
      display_name: sanitizeMcpDisplayName(scoped, locale, category),
      brand: sanitizeMcpPublicText(scoped.brand, 80),
      category,
      currency,
      verified_min_price_vnd: verifiedMinPrice,
      verified_median_price_vnd: verifiedMedianPrice,
      verified_max_price_vnd: verifiedMaxPrice,
      in_stock_offer_count: plausibleInStockOffers.length,
      excluded_unavailable_offer_count: excludedUnavailableCount,
      excluded_bait_offer_count: excludedBaitCount,
      sale_state: saleStateOfMaster(
        scoped,
        listingCountForSaleState(rawOffers.length, inStockOffers.length)
      ),
      bayesian_rating_5: productRatingScore5(scoped),
      expert_rating_10: resolveExpertRating10(scoped),
      authentic_review_count:
        typeof scoped.authentic_review_count === 'number' &&
        Number.isFinite(scoped.authentic_review_count) &&
        scoped.authentic_review_count >= 0
          ? Math.trunc(scoped.authentic_review_count)
          : 0,
      key_specs: scoped.key_specs ?? {},
      deal_radar: radarExportFields(
        computeProductRadarSignal(scoped, plausibleInStockOffers)
      ),
      canonical_citation_url: buildCanonicalRateUrl(href),
      observed_at: observedAt,
      price_observed_at: observedAt,
      freshness_source: freshnessSource,
    };
  });

  const priceFiltered = computedItems.filter((item) => {
    if (
      rawArgs.minPriceVnd === undefined &&
      rawArgs.maxPriceVnd === undefined
    ) {
      return true;
    }
    if (item.verified_min_price_vnd === null) return false;
    if (
      rawArgs.minPriceVnd !== undefined &&
      item.verified_min_price_vnd < rawArgs.minPriceVnd
    ) {
      return false;
    }
    if (
      rawArgs.maxPriceVnd !== undefined &&
      item.verified_min_price_vnd > rawArgs.maxPriceVnd
    ) {
      return false;
    }
    return true;
  });

  if (rawArgs.sort === 'price_asc' || rawArgs.sort === 'price_desc') {
    priceFiltered.sort((a, b) => {
      if (
        a.verified_min_price_vnd === null &&
        b.verified_min_price_vnd === null
      ) {
        return 0;
      }
      if (a.verified_min_price_vnd === null) return 1;
      if (b.verified_min_price_vnd === null) return -1;
      return rawArgs.sort === 'price_asc'
        ? a.verified_min_price_vnd - b.verified_min_price_vnd
        : b.verified_min_price_vnd - a.verified_min_price_vnd;
    });
  }

  const items = priceFiltered.slice(0, limit);

  return buildToolCallResult({
    ok: true,
    tool: 'search_verified_catalog',
    category_filter: rawArgs.category,
    returned_count: items.length,
    max_limit: MAX_MCP_RESULT_ITEMS,
    canonical_citation_url: categoryUrl,
    observed_at: snapshotAt,
    items,
  });
}

async function executeGetStoreOffersAndPriceTruth(
  rawArgs: z.infer<typeof GetStoreOffersAndPriceTruthInputSchema>,
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  const limit = Math.min(rawArgs.limit, MAX_MCP_RESULT_ITEMS);

  let resolvedSlug = rawArgs.slug;
  if (readers.resolveCompareTokenTarget) {
    const resolved = await readers.resolveCompareTokenTarget(rawArgs.slug);
    if (resolved.variantSlug) resolvedSlug = resolved.variantSlug;
  }

  const storedProduct =
    await readers.getCachedMasterProductBySlug(resolvedSlug);
  if (!storedProduct) {
    return buildToolCallResult(
      {
        ok: false,
        error: 'Product not found in Rate.vn verified catalog',
        requested_slug: rawArgs.slug,
        canonical_citation_url: CANONICAL_RATE_ORIGIN,
        observed_at: snapshotAt,
      },
      true
    );
  }

  const category = getMasterProductCategorySlug(storedProduct);
  const product = applyCategorySpecTemplate(category, storedProduct);
  const [rawOffers, rawReviews] = await Promise.all([
    readers.getCachedMasterProductOffers(product.id),
    readers.getCachedMasterProductReviews(product.id),
  ]);
  const [reviewSummary, priceHistory] = await Promise.all([
    readers.getCachedMasterProductReviewSummary(product.id, rawReviews),
    readers.getCachedMasterProductPriceHistory(product.id, rawOffers),
  ]);

  const {
    inStockOffers,
    plausibleInStockOffers,
    excludedUnavailableCount,
    excludedBaitCount,
  } = getPlausibleInStockMerchantOffers(rawOffers);

  const plausibleOfferIdSet = new Set<string>();
  for (const offer of plausibleInStockOffers) {
    if (offer.id) {
      plausibleOfferIdSet.add(offer.id);
      const normalized = normalizeOfferId(offer.id);
      if (normalized) plausibleOfferIdSet.add(normalized);
    }
  }

  const latestPointIsoByOfferId = new Map<string, string>();
  let latestGlobalPriceIso: string | null = null;
  for (const pt of priceHistory?.points ?? []) {
    // Ignore synthetic live_listing fallback points (`id < 0`) so unrecorded offers
    // never overwrite real crawl timestamps with `new Date()`.
    if (
      pt.source === 'live_listing' ||
      (typeof pt.id === 'number' && pt.id < 0)
    ) {
      continue;
    }
    const iso = resolveValidIsoTimestamp(pt.recorded_at);
    if (!iso) continue;
    const rawPtOfferId = typeof pt.product_id === 'string' ? pt.product_id : '';
    const normPtOfferId = normalizeOfferId(rawPtOfferId);
    if (rawPtOfferId) {
      const existing = latestPointIsoByOfferId.get(rawPtOfferId);
      if (!existing || iso > existing) {
        latestPointIsoByOfferId.set(rawPtOfferId, iso);
      }
    }
    if (normPtOfferId && normPtOfferId !== rawPtOfferId) {
      const existingNorm = latestPointIsoByOfferId.get(normPtOfferId);
      if (!existingNorm || iso > existingNorm) {
        latestPointIsoByOfferId.set(normPtOfferId, iso);
      }
    }
    if (
      (rawPtOfferId && plausibleOfferIdSet.has(rawPtOfferId)) ||
      (normPtOfferId && plausibleOfferIdSet.has(normPtOfferId))
    ) {
      if (!latestGlobalPriceIso || iso > latestGlobalPriceIso) {
        latestGlobalPriceIso = iso;
      }
    }
  }

  const { observedAt: productObservedAt, freshnessSource } =
    resolveProductObservedAt(product, snapshotAt);
  const productPriceObservedAt = latestGlobalPriceIso ?? productObservedAt;

  const productCurrency = resolveListingPriceCurrency({
    categorySlug: category,
    master: product,
    offers: plausibleInStockOffers,
  });
  const allPlausiblePrices = plausibleInStockOffers
    .map((o) =>
      sanitizeCurrencyPriceValue(
        parseFiniteDecimalInput(o.price_current),
        o.currency ?? productCurrency
      )
    )
    .filter((p) => p > 0 && p <= MAX_VALID_VND_PRICE);
  const verifiedMinPrice =
    allPlausiblePrices.length > 0 ? Math.min(...allPlausiblePrices) : null;
  const verifiedMaxPrice =
    allPlausiblePrices.length > 0 ? Math.max(...allPlausiblePrices) : null;
  const verifiedMedianPrice = computeMedianPrice(
    allPlausiblePrices,
    productCurrency
  );

  const filteredOffers = plausibleInStockOffers
    .filter((o) => {
      if (rawArgs.officialOnly && !o.merchant?.is_official) return false;
      if (
        rawArgs.platform !== 'all' &&
        String(o.merchant?.platform || o.platform || '').toLowerCase() !==
          rawArgs.platform
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const priceDiff =
        parseFiniteDecimalInput(a.price_current) -
        parseFiniteDecimalInput(b.price_current);
      if (priceDiff !== 0) return priceDiff;
      return (
        (b.merchant?.is_official ? 1 : 0) - (a.merchant?.is_official ? 1 : 0)
      );
    })
    .slice(0, limit);

  const productHref = getMasterProductHref(product);
  const productCitationUrl = buildCanonicalRateUrl(productHref);

  const offers = filteredOffers.map((rawOffer) => {
    const publicOffer = withPublicOfferReviewRisk(rawOffer);
    const offerCurrency = normalizePriceCurrency(
      publicOffer.currency ?? productCurrency
    );
    const currentPrice = sanitizeCurrencyPriceValue(
      parseFiniteDecimalInput(publicOffer.price_current),
      offerCurrency
    );
    const rawOrig = parseFiniteDecimalInput(publicOffer.price_original);
    const normalizedOrig = normalizeOfferOriginalPrice(
      currentPrice,
      Number.isFinite(rawOrig) ? rawOrig : 0,
      offerCurrency
    );
    const normOfferId = normalizeOfferId(publicOffer.id);
    const offerAnalysis =
      priceHistory?.byOffer &&
      Object.hasOwn(priceHistory.byOffer, publicOffer.id)
        ? priceHistory.byOffer[publicOffer.id]
        : normOfferId &&
            priceHistory?.byOffer &&
            Object.hasOwn(priceHistory.byOffer, normOfferId)
          ? priceHistory.byOffer[normOfferId]
          : null;
    const offerObservedAt =
      latestPointIsoByOfferId.get(publicOffer.id) ??
      (normOfferId ? latestPointIsoByOfferId.get(normOfferId) : undefined) ??
      productPriceObservedAt;
    const platformSlug = sanitizeMcpPublicText(
      publicOffer.merchant?.platform || publicOffer.platform || 'shopee',
      32
    ).toLowerCase();

    return {
      id: sanitizeMcpPublicText(publicOffer.id, 128),
      platform: platformSlug,
      title: sanitizeMcpPublicText(publicOffer.title, 280),
      currency: offerCurrency,
      price_current_vnd: currentPrice,
      price_original_vnd: normalizedOrig,
      discount_verdict: offerAnalysis?.verdict ?? null,
      historical_median_price_vnd:
        offerAnalysis?.historical_median_price ?? verifiedMedianPrice,
      merchant: {
        id: sanitizeMcpPublicText(publicOffer.merchant?.id, 128),
        name: sanitizeMcpPublicText(publicOffer.merchant?.name, 160),
        is_official_mall: Boolean(publicOffer.merchant?.is_official),
        risk_score: publicOffer.merchant?.risk_score ?? null,
        dosafe_risk_score: publicOffer.merchant?.dosafe_risk_score ?? null,
        review_risk_score: publicOffer.merchant?.review_risk_score ?? null,
      },
      offer_url: sanitizeExternalOfferUrl(publicOffer.url),
      canonical_citation_url: `${productCitationUrl}#offers-table`,
      price_observed_at: offerObservedAt,
      observed_at: offerObservedAt,
    };
  });

  return buildToolCallResult({
    ok: true,
    tool: 'get_22_store_offers_and_price_truth',
    canonical_citation_url: productCitationUrl,
    observed_at: productObservedAt,
    price_observed_at: productPriceObservedAt,
    freshness_source: latestGlobalPriceIso ? 'price_history' : freshnessSource,
    product: {
      slug: sanitizeMcpPublicText(product.slug, 120),
      name: sanitizeMcpPublicText(product.name, 240),
      display_name: sanitizeMcpDisplayName(product, locale, category),
      brand: sanitizeMcpPublicText(product.brand, 80),
      category,
      sale_state: saleStateOfMaster(
        product,
        listingCountForSaleState(rawOffers.length, inStockOffers.length)
      ),
      bayesian_rating_5: productRatingScore5(product),
      expert_rating_10: resolveExpertRating10(product),
      authentic_review_count:
        typeof product.authentic_review_count === 'number' &&
        Number.isFinite(product.authentic_review_count) &&
        product.authentic_review_count >= 0
          ? Math.trunc(product.authentic_review_count)
          : 0,
      key_specs: product.key_specs ?? {},
      canonical_citation_url: productCitationUrl,
      observed_at: productObservedAt,
    },
    price_truth: {
      currency: productCurrency,
      verified_min_price_vnd: verifiedMinPrice,
      verified_median_price_vnd: verifiedMedianPrice,
      verified_max_price_vnd: verifiedMaxPrice,
      lowest_ever_price_vnd: priceHistory?.lowestEverPrice ?? null,
      lowest_ever_date: priceHistory?.lowestEverDate ?? null,
      highest_ever_price_vnd: priceHistory?.highestEverPrice ?? null,
      fake_discount_offer_count: priceHistory?.fakeDiscountCount ?? 0,
      genuine_deal_offer_count: priceHistory?.genuineDealCount ?? 0,
      total_plausible_in_stock_offers: plausibleInStockOffers.length,
      excluded_unavailable_offer_count: excludedUnavailableCount,
      excluded_bait_offer_count: excludedBaitCount,
      deal_radar: radarExportFields(
        computeProductRadarSignal(product, plausibleInStockOffers)
      ),
    },
    review_trust_summary: {
      trust_model: 'review_trust_v2_6_axis',
      total_analyzed: reviewSummary?.total_analyzed ?? 0,
      authentic_pct: reviewSummary?.authentic_pct ?? 0,
      suspicious_pct: reviewSummary?.suspicious_pct ?? 0,
      fake_pct: reviewSummary?.fake_pct ?? 0,
      pros: (reviewSummary?.pros ?? [])
        .slice(0, 6)
        .map((s) => sanitizeMcpPublicText(s, 200)),
      cons: (reviewSummary?.cons ?? [])
        .slice(0, 6)
        .map((s) => sanitizeMcpPublicText(s, 200)),
      ai_summary: reviewSummary?.ai_summary
        ? sanitizeMcpPublicText(reviewSummary.ai_summary, 500)
        : null,
    },
    returned_offer_count: offers.length,
    offers,
  });
}

async function executeCompareDevicesByUseCase(
  rawArgs: z.infer<typeof CompareDevicesByUseCaseInputSchema>,
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  const resolveToken =
    readers.resolveCompareTokenTarget ?? defaultResolveCompareTokenTarget;

  const rawResolved = await Promise.all(
    rawArgs.slugs.map(async (requested) => {
      const target = await resolveToken(requested);
      return { requested, target };
    })
  );

  const seenItems = new Set<string>();
  const seenVariantSlugs = new Set<string>();
  const resolvedEntries = rawResolved.map(({ requested, target }) => {
    if (!target.variantSlug) {
      return {
        requested,
        variantSlug: null as string | null,
        deduplicated: false,
      };
    }
    const lowerVariantSlug = target.variantSlug.toLowerCase();
    if (
      seenVariantSlugs.has(lowerVariantSlug) ||
      (target.itemId !== null && seenItems.has(target.itemId))
    ) {
      return {
        requested,
        variantSlug: target.variantSlug,
        deduplicated: true,
      };
    }
    seenVariantSlugs.add(lowerVariantSlug);
    if (target.itemId !== null) seenItems.add(target.itemId);
    return {
      requested,
      variantSlug: target.variantSlug,
      deduplicated: false,
    };
  });

  const deduplicatedSlugs = resolvedEntries
    .filter((entry) => entry.deduplicated)
    .map((entry) => entry.requested);
  const comparedSlugs = resolvedEntries
    .filter(
      (
        entry
      ): entry is {
        requested: string;
        variantSlug: string;
        deduplicated: false;
      } => !entry.deduplicated && entry.variantSlug !== null
    )
    .map((entry) => entry.variantSlug);

  const [comparedProducts, filteredReviewCounts] = await Promise.all([
    comparedSlugs.length >= 2
      ? readers.getCachedCompareMasterProducts(comparedSlugs.join(','))
      : comparedSlugs.length === 1
        ? readers
            .getCachedMasterProductBySlug(comparedSlugs[0]!)
            .then((p) => (p ? [p] : []))
        : Promise.resolve([]),
    readers
      .getCachedFilteredReviewCountsByMaster()
      .catch(() => ({}) as FilteredReviewCountsByMaster),
  ]);

  const returnedSlugSet = new Set(
    comparedProducts.map((p) => p.slug.toLowerCase())
  );
  const missingEntries = resolvedEntries.filter(
    (entry) =>
      !entry.deduplicated &&
      (entry.variantSlug === null ||
        !returnedSlugSet.has(entry.variantSlug.toLowerCase()))
  );
  const missingLookup = await Promise.all(
    missingEntries.map((entry) =>
      entry.variantSlug === null
        ? Promise.resolve(false)
        : readers.getCachedMasterProductBySlug(entry.variantSlug).then(
            (p) => p !== null,
            () => false
          )
    )
  );
  const excludedCrossCategorySlugs = missingEntries
    .filter((_, idx) => missingLookup[idx])
    .map((entry) => entry.requested);
  const notFoundSlugs = missingEntries
    .filter((_, idx) => !missingLookup[idx])
    .map((entry) => entry.requested);

  if (comparedProducts.length < 2) {
    return buildToolCallResult(
      {
        ok: false,
        error:
          'At least 2 distinct published products in the same category are required for side-by-side comparison.',
        requested_slugs: rawArgs.slugs,
        deduplicated_slugs: deduplicatedSlugs,
        excluded_cross_category_slugs: excludedCrossCategorySlugs,
        not_found_slugs: notFoundSlugs,
        canonical_citation_url: buildCanonicalRateUrl('/compare'),
        observed_at: snapshotAt,
      },
      true
    );
  }

  const lockedCategory = getMasterProductCategorySlug(comparedProducts[0]!);
  const categoryKeys = categoryCriteriaForSlug(lockedCategory);
  const { defaultWeights, requestedWeights } = resolveCategoryCompareWeights(
    lockedCategory,
    rawArgs.persona,
    rawArgs.weights as Record<string, unknown> | undefined
  );

  const offersList = await Promise.all(
    comparedProducts.map((p) => readers.getCachedMasterProductOffers(p.id))
  );

  const scoredEntries = comparedProducts.map((stored, idx) => {
    const scoped = applyCategorySpecTemplate(lockedCategory, stored);
    const scored = scoreMasterProductForLeaderboard(
      scoped,
      'combined',
      filteredReviewCounts
    );
    return {
      scoped,
      scored,
      rawOffers: offersList[idx] ?? [],
    };
  });

  // Only criteria where every compared model meets CRITERION_RANK_WRITERS (>= 5) participate.
  const sharedCriteria: RatingCriterionKey[] = categoryKeys.filter((key) =>
    scoredEntries.every((entry) => {
      const score = entry.scored.rankCategoryCriteria[key];
      return typeof score === 'number' && Number.isFinite(score) && score > 0;
    })
  );

  const totalSharedWeight = sharedCriteria.reduce(
    (acc, key) => acc + (requestedWeights[key] ?? 0),
    0
  );
  const weightsFallbackApplied =
    sharedCriteria.length === 0 || totalSharedWeight <= 0;
  const fallbackSharedDefaultTotal = sharedCriteria.reduce(
    (acc, key) => acc + (defaultWeights[key] ?? 0),
    0
  );
  const appliedWeightsPct: Partial<Record<RatingCriterionKey, number>> = {};
  for (const key of categoryKeys) {
    if (!sharedCriteria.includes(key)) {
      appliedWeightsPct[key] = 0;
      continue;
    }
    if (totalSharedWeight > 0) {
      appliedWeightsPct[key] = roundScore(
        ((requestedWeights[key] ?? 0) / totalSharedWeight) * 100,
        1
      );
    } else if (fallbackSharedDefaultTotal > 0) {
      appliedWeightsPct[key] = roundScore(
        ((defaultWeights[key] ?? 0) / fallbackSharedDefaultTotal) * 100,
        1
      );
    } else {
      appliedWeightsPct[key] = roundScore(100 / sharedCriteria.length, 1);
    }
  }

  const devices = scoredEntries.map(({ scoped, scored, rawOffers }) => {
    const {
      inStockOffers,
      plausibleInStockOffers,
      excludedUnavailableCount,
      excludedBaitCount,
    } = getPlausibleInStockMerchantOffers(rawOffers);
    const deviceCurrency = resolveListingPriceCurrency({
      categorySlug: lockedCategory,
      master: scoped,
      offers: plausibleInStockOffers,
    });
    const plausiblePrices = plausibleInStockOffers
      .map((o) =>
        sanitizeCurrencyPriceValue(
          parseFiniteDecimalInput(o.price_current),
          o.currency ?? deviceCurrency
        )
      )
      .filter((p) => p > 0 && p <= MAX_VALID_VND_PRICE);
    const verifiedMinPrice =
      plausiblePrices.length > 0 ? Math.min(...plausiblePrices) : null;
    const verifiedMaxPrice =
      plausiblePrices.length > 0 ? Math.max(...plausiblePrices) : null;

    // Blend unrounded userScore5 (or combinedScore5 when unrated by buyers) so rounding happens once (#1531 D3).
    const unroundedBaseOverall5 =
      scored.userScore5 > 0
        ? scored.userScore5
        : scored.combinedScore5 > 0
          ? scored.combinedScore5
          : null;
    const weightedCriteria5 =
      sharedCriteria.length > 0
        ? weightedCriteriaScore5(
            scored.rankCategoryCriteria,
            appliedWeightsPct,
            sharedCriteria
          )
        : null;
    const useCaseScore5 =
      unroundedBaseOverall5 != null && weightedCriteria5 != null
        ? roundScore(unroundedBaseOverall5 * 0.35 + weightedCriteria5 * 0.65, 2)
        : unroundedBaseOverall5 != null
          ? roundScore(unroundedBaseOverall5, 2)
          : weightedCriteria5;
    const href = getMasterProductHref(scoped);
    const { observedAt, freshnessSource } = resolveProductObservedAt(
      scoped,
      snapshotAt
    );

    return {
      slug: sanitizeMcpPublicText(scoped.slug, 120),
      name: sanitizeMcpPublicText(scoped.name, 240),
      display_name: sanitizeMcpDisplayName(scoped, locale, lockedCategory),
      brand: sanitizeMcpPublicText(scoped.brand, 80),
      category: lockedCategory,
      currency: deviceCurrency,
      verified_min_price_vnd: verifiedMinPrice,
      verified_max_price_vnd: verifiedMaxPrice,
      in_stock_offer_count: plausibleInStockOffers.length,
      excluded_unavailable_offer_count: excludedUnavailableCount,
      excluded_bait_offer_count: excludedBaitCount,
      sale_state: saleStateOfMaster(
        scoped,
        listingCountForSaleState(rawOffers.length, inStockOffers.length)
      ),
      bayesian_rating_5: productRatingScore5(scoped),
      expert_rating_10: scored.expertScore10,
      criteria_scores_5: scored.criteria,
      category_criteria_scores_5: scored.categoryCriteria,
      use_case_score_5: useCaseScore5,
      use_case_score_10:
        useCaseScore5 != null
          ? roundScore(displayedScore5(useCaseScore5) * 2, 1)
          : null,
      authentic_review_count: scored.authenticReviewCount,
      filtered_noise_review_count: scored.filteredNoiseReviewCount,
      key_specs: scoped.key_specs ?? {},
      specifications: scoped.specifications ?? {},
      deal_radar: radarExportFields(
        computeProductRadarSignal(scoped, plausibleInStockOffers)
      ),
      canonical_citation_url: buildCanonicalRateUrl(href),
      observed_at: observedAt,
      price_observed_at: observedAt,
      freshness_source: freshnessSource,
    };
  });

  const scoredDevicesOnly = devices.filter((d) => d.use_case_score_5 !== null);
  const rankedByUseCase = [...scoredDevicesOnly].sort((a, b) => {
    const scoreA = a.use_case_score_5 ?? -1;
    const scoreB = b.use_case_score_5 ?? -1;
    if (scoreB !== scoreA) return scoreB - scoreA;
    const priceA = a.verified_min_price_vnd ?? Number.MAX_SAFE_INTEGER;
    const priceB = b.verified_min_price_vnd ?? Number.MAX_SAFE_INTEGER;
    return priceA - priceB;
  });

  const compareSlugsParam = devices
    .map((d) => encodeURIComponent(d.slug))
    .join(',');
  const compareCitationUrl = buildCanonicalRateUrl(
    `/compare?cat=${lockedCategory}&slugs=${compareSlugsParam}`
  );

  const directory = getCategoryFilterSchema(lockedCategory).directorySlug;

  return buildToolCallResult({
    ok: true,
    tool: 'compare_devices_by_use_case',
    directory,
    locked_category: lockedCategory,
    persona: rawArgs.persona,
    applied_weights_pct: appliedWeightsPct,
    weights_fallback_applied: weightsFallbackApplied,
    compared_criteria: sharedCriteria,
    category_criteria_keys: [...categoryKeys],
    recommended_slug_for_use_case: rankedByUseCase[0]?.slug ?? null,
    deduplicated_slugs: deduplicatedSlugs,
    excluded_cross_category_slugs: excludedCrossCategorySlugs,
    not_found_slugs: notFoundSlugs,
    canonical_citation_url: compareCitationUrl,
    observed_at: snapshotAt,
    devices,
  });
}

async function executeAuditListingUrl(
  rawArgs: z.infer<typeof AuditListingUrlInputSchema>,
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  // Canonicalize tracking query params / fragments BEFORE cache lookup so
  // affiliate parameters (?sp_atk=, ?utm_*, ?fbclid=) never bypass withRateDataCache.
  const canonicalListingUrl = canonicalizeProductUrl(rawArgs.url);
  const lookupTarget = canonicalListingUrl || rawArgs.url;
  const inspection =
    await readers.getCachedInspectProductOrShopUrl(lookupTarget);

  const masterCategory = inspection.masterProduct
    ? getMasterProductCategorySlug(inspection.masterProduct)
    : undefined;
  const masterProduct = inspection.masterProduct
    ? applyCategorySpecTemplate(masterCategory!, inspection.masterProduct)
    : null;
  const auditCurrency = resolveListingPriceCurrency({
    categorySlug: masterCategory,
    currency: inspection.matchedOffer?.currency,
    master: masterProduct ?? undefined,
    offers: inspection.allOffers,
  });
  const queryPrice = rawArgs.observedPriceVnd ?? null;
  const queryOriginalPrice = rawArgs.observedOriginalPriceVnd ?? null;

  const { observedPrice, observedOriginalPrice } = resolveInspectObservedPrices(
    {
      queryPrice,
      queryOriginalPrice,
      matchedOfferPriceCurrent: inspection.matchedOffer?.price_current,
      matchedOfferPriceOriginal: inspection.matchedOffer?.price_original,
      masterMinPrice: masterProduct?.min_price,
      currency: auditCurrency,
      categorySlug: masterCategory,
      maxVnd: MAX_VALID_VND_PRICE,
    }
  );

  const { gatekeeper, priceVerdict } = evaluateInspectListingVerdict({
    inspection,
    masterProduct,
    categorySlug: masterCategory,
    currency: auditCurrency,
    url: lookupTarget,
    fallbackTitle: lookupTarget,
    queryPrice,
    observedPrice,
    observedOriginalPrice,
  });

  const {
    plausibleInStockOffers,
    excludedUnavailableCount,
    excludedBaitCount,
  } = getPlausibleInStockMerchantOffers(inspection.allOffers ?? []);
  const radarSignal = masterProduct
    ? radarExportFields(
        computeProductRadarSignal(masterProduct, plausibleInStockOffers)
      )
    : null;

  const inspectCitationUrl = buildCanonicalRateUrl(
    `/inspect?q=${encodeURIComponent(lookupTarget)}`
  );
  const primaryCitationUrl = masterProduct
    ? buildCanonicalRateUrl(getMasterProductHref(masterProduct))
    : buildSafeMerchantCitationUrl(
        inspection.merchantProfile?.id,
        inspectCitationUrl
      );

  const { observedAt: productObservedAt } = resolveProductObservedAt(
    masterProduct,
    snapshotAt
  );

  const matchedOfferPublic = inspection.matchedOffer
    ? withPublicOfferReviewRisk(inspection.matchedOffer)
    : null;
  const merchantProfilePublic = inspection.merchantProfile
    ? withPublicReviewRisk(inspection.merchantProfile)
    : null;

  const matchedOfferCurrency = normalizePriceCurrency(
    matchedOfferPublic?.currency ?? auditCurrency
  );
  const matchedOfferPriceCurrent = matchedOfferPublic
    ? toBoundedPositiveVndOrNull(
        matchedOfferPublic.price_current,
        matchedOfferCurrency
      )
    : null;
  const rawMatchedOfferOrig = matchedOfferPublic
    ? parseFiniteDecimalInput(matchedOfferPublic.price_original)
    : Number.NaN;
  const matchedOfferPriceOriginal =
    matchedOfferPriceCurrent !== null
      ? normalizeOfferOriginalPrice(
          matchedOfferPriceCurrent,
          Number.isFinite(rawMatchedOfferOrig) ? rawMatchedOfferOrig : 0,
          matchedOfferCurrency
        )
      : null;

  const topCompetingOffers = [...plausibleInStockOffers]
    .sort(
      (a, b) =>
        parseFiniteDecimalInput(a.price_current) -
        parseFiniteDecimalInput(b.price_current)
    )
    .slice(0, 5)
    .map((offer) => {
      const pub = withPublicOfferReviewRisk(offer);
      const offerCurrency = normalizePriceCurrency(
        pub.currency ?? auditCurrency
      );
      return {
        id: sanitizeMcpPublicText(pub.id, 128),
        platform: sanitizeMcpPublicText(
          pub.merchant?.platform || pub.platform || 'shopee',
          32
        ).toLowerCase(),
        title: sanitizeMcpPublicText(pub.title, 240),
        currency: offerCurrency,
        price_current_vnd: sanitizeCurrencyPriceValue(
          parseFiniteDecimalInput(pub.price_current),
          offerCurrency
        ),
        merchant_name: sanitizeMcpPublicText(pub.merchant?.name, 160),
        is_official_mall: Boolean(pub.merchant?.is_official),
        merchant_risk_score: pub.merchant?.risk_score ?? null,
        dosafe_risk_score: pub.merchant?.dosafe_risk_score ?? null,
        review_risk_score: pub.merchant?.review_risk_score ?? null,
        offer_url: sanitizeExternalOfferUrl(pub.url),
        canonical_citation_url: primaryCitationUrl,
        observed_at: productObservedAt,
        price_observed_at: productObservedAt,
      };
    });

  const suggestions = (inspection.suggestions ?? []).slice(0, 5).map((s) => {
    const cat = getMasterProductCategorySlug(s);
    const scoped = applyCategorySpecTemplate(cat, s);
    const { observedAt } = resolveProductObservedAt(scoped, snapshotAt);
    return {
      slug: sanitizeMcpPublicText(scoped.slug, 120),
      name: sanitizeMcpPublicText(scoped.name, 240),
      display_name: sanitizeMcpDisplayName(scoped, locale, cat),
      brand: sanitizeMcpPublicText(scoped.brand, 80),
      category: cat,
      canonical_citation_url: buildCanonicalRateUrl(
        getMasterProductHref(scoped)
      ),
      observed_at: observedAt,
    };
  });

  return buildToolCallResult({
    ok: true,
    tool: 'audit_listing_url',
    matched_type: inspection.matchedType,
    detected_platform: inspection.parsedUrl?.platform ?? null,
    canonical_listing_url: canonicalListingUrl,
    canonical_citation_url: primaryCitationUrl,
    inspect_citation_url: inspectCitationUrl,
    observed_at: productObservedAt,
    price_observed_at: productObservedAt,
    gatekeeper: {
      is_accessory_or_part: gatekeeper.isAccessory,
      reason: gatekeeper.reason ?? null,
    },
    price_verdict: priceVerdict,
    deal_radar: radarSignal,
    matched_product: masterProduct
      ? {
          slug: sanitizeMcpPublicText(masterProduct.slug, 120),
          name: sanitizeMcpPublicText(masterProduct.name, 240),
          display_name: sanitizeMcpDisplayName(
            masterProduct,
            locale,
            getMasterProductCategorySlug(masterProduct)
          ),
          brand: sanitizeMcpPublicText(masterProduct.brand, 80),
          category: getMasterProductCategorySlug(masterProduct),
          currency: auditCurrency,
          bayesian_rating_5: productRatingScore5(masterProduct),
          expert_rating_10: resolveExpertRating10(masterProduct),
          canonical_citation_url: buildCanonicalRateUrl(
            getMasterProductHref(masterProduct)
          ),
          observed_at: productObservedAt,
        }
      : null,
    matched_offer: matchedOfferPublic
      ? {
          id: sanitizeMcpPublicText(matchedOfferPublic.id, 128),
          platform: sanitizeMcpPublicText(
            matchedOfferPublic.platform,
            32
          ).toLowerCase(),
          title: sanitizeMcpPublicText(matchedOfferPublic.title, 280),
          currency: matchedOfferCurrency,
          price_current_vnd: matchedOfferPriceCurrent,
          price_original_vnd: matchedOfferPriceOriginal,
          availability: matchedOfferPublic.availability ?? null,
          is_unavailable: isOfferUnavailable(matchedOfferPublic),
          canonical_citation_url: primaryCitationUrl,
          price_observed_at: productObservedAt,
          observed_at: productObservedAt,
        }
      : null,
    merchant_risk_summary: merchantProfilePublic
      ? {
          id: sanitizeMcpPublicText(merchantProfilePublic.id, 128),
          name: sanitizeMcpPublicText(merchantProfilePublic.name, 160),
          platform: sanitizeMcpPublicText(
            merchantProfilePublic.platform,
            32
          ).toLowerCase(),
          is_official_mall: Boolean(merchantProfilePublic.is_official),
          risk_score: merchantProfilePublic.risk_score ?? null,
          dosafe_risk_score: merchantProfilePublic.dosafe_risk_score ?? null,
          review_risk_score: merchantProfilePublic.review_risk_score ?? null,
          canonical_citation_url: buildSafeMerchantCitationUrl(
            merchantProfilePublic.id,
            inspectCitationUrl
          ),
          observed_at: snapshotAt,
        }
      : matchedOfferPublic?.merchant
        ? {
            id: sanitizeMcpPublicText(matchedOfferPublic.merchant.id, 128),
            name: sanitizeMcpPublicText(matchedOfferPublic.merchant.name, 160),
            platform: sanitizeMcpPublicText(
              matchedOfferPublic.merchant.platform,
              32
            ).toLowerCase(),
            is_official_mall: Boolean(matchedOfferPublic.merchant.is_official),
            risk_score: matchedOfferPublic.merchant.risk_score ?? null,
            dosafe_risk_score:
              matchedOfferPublic.merchant.dosafe_risk_score ?? null,
            review_risk_score:
              matchedOfferPublic.merchant.review_risk_score ?? null,
            canonical_citation_url: buildSafeMerchantCitationUrl(
              matchedOfferPublic.merchant.id,
              inspectCitationUrl
            ),
            observed_at: snapshotAt,
          }
        : null,
    excluded_unavailable_offer_count: excludedUnavailableCount,
    excluded_bait_offer_count: excludedBaitCount,
    top_competing_offers: topCompetingOffers,
    suggestions,
  });
}

async function executeGetGenuineDeals(
  rawArgs: z.infer<typeof GetGenuineDealsInputSchema>,
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  const limit = Math.min(rawArgs.limit, MAX_MCP_RESULT_ITEMS);

  const radar = await readers.getCrossPlatformDealRadar({
    categorySlug: rawArgs.category,
    platform: rawArgs.platform,
    limit: 30,
  });

  const radarObservedAt =
    resolveValidIsoTimestamp(radar.generatedAt) ?? snapshotAt;

  const filteredDeals = (radar.genuineDeals ?? [])
    .filter((deal) => {
      if (rawArgs.officialOnly && !deal.isOfficialMall) return false;
      if (
        rawArgs.maxBudgetVnd !== undefined &&
        deal.priceCurrent > rawArgs.maxBudgetVnd
      ) {
        return false;
      }
      return true;
    })
    .slice(0, limit)
    .map((deal) => {
      const rawDisplayName =
        deal.displayNames?.[locale] ||
        formatProductDisplayTitle(
          {
            slug: deal.productSlug,
            name: deal.productName,
            brand: deal.brand,
            category_slug: deal.categorySlug,
          },
          locale,
          { categorySlug: deal.categorySlug }
        );
      return {
        id: sanitizeMcpPublicText(deal.id, 128),
        verdict: deal.verdict,
        product_slug: sanitizeMcpPublicText(deal.productSlug, 120),
        product_name: sanitizeMcpPublicText(deal.productName, 240),
        display_name: sanitizeMcpPublicText(rawDisplayName, 240),
        brand: sanitizeMcpPublicText(deal.brand, 80),
        category: deal.categorySlug,
        platform: sanitizeMcpPublicText(deal.platform, 32).toLowerCase(),
        merchant_id: sanitizeMcpPublicText(deal.merchantId, 128),
        merchant_name: sanitizeMcpPublicText(deal.merchantName, 160),
        is_official_mall: Boolean(deal.isOfficialMall),
        merchant_risk_score: deal.merchantRiskScore,
        price_current_vnd: deal.priceCurrent,
        price_original_vnd: deal.priceOriginal,
        market_median_price_vnd: deal.marketMedianPrice,
        market_min_price_vnd: deal.marketMinPrice,
        market_max_price_vnd: deal.marketMaxPrice,
        savings_vs_median_vnd: deal.savingsVsMedianVnd,
        savings_vs_median_pct: deal.savingsVsMedianPct,
        market_offer_count: deal.marketOfferCount,
        jreviews_score_10: deal.jreviewsScore10,
        offer_url: sanitizeExternalOfferUrl(deal.offerUrl),
        canonical_citation_url: buildCanonicalRateUrl(deal.productHref),
        price_observed_at: radarObservedAt,
        observed_at: radarObservedAt,
      };
    });

  return buildToolCallResult({
    ok: true,
    tool: 'get_genuine_deals',
    category_filter: rawArgs.category,
    platform_filter: rawArgs.platform,
    total_clusters_analyzed: radar.totalClustersAnalyzed,
    total_offers_analyzed: radar.totalOffersAnalyzed,
    total_merchants_analyzed: radar.totalMerchantsAnalyzed,
    returned_count: filteredDeals.length,
    max_limit: MAX_MCP_RESULT_ITEMS,
    canonical_citation_url: buildCanonicalRateUrl('/deals'),
    observed_at: radarObservedAt,
    price_observed_at: radarObservedAt,
    deals: filteredDeals,
  });
}

function buildComboCartCitationUrl(params: {
  items: readonly string[];
  officialOnly: boolean;
  minTrust: number;
  maxStores: number;
  shippingVndPerOrder: number;
}): string {
  const encodedItems = params.items.map((s) => encodeURIComponent(s)).join(',');
  const qs = new URLSearchParams();
  if (params.officialOnly) qs.set('officialOnly', '1');
  if (params.minTrust !== COMBO_CART_DEFAULT_MIN_TRUST) {
    qs.set('minTrust', String(params.minTrust));
  }
  if (params.maxStores !== COMBO_CART_DEFAULT_MAX_STORES) {
    qs.set('maxStores', String(params.maxStores));
  }
  if (params.shippingVndPerOrder !== COMBO_CART_DEFAULT_SHIPPING_VND) {
    qs.set('shippingVnd', String(params.shippingVndPerOrder));
  }
  const suffix = qs.toString();
  return buildCanonicalRateUrl(
    `/watchlist?items=${encodedItems}${suffix ? `&${suffix}` : ''}`
  );
}

function formatMcpMerchantBadge(
  badge: ComboCartApiMerchantBadge,
  fallbackCitationUrl: string
) {
  return {
    store_key: sanitizeMcpPublicText(badge.storeKey, 160),
    merchant_id: badge.merchantId
      ? sanitizeMcpPublicText(badge.merchantId, 128)
      : null,
    merchant_name: sanitizeMcpPublicText(badge.merchantName, 160),
    platform: sanitizeMcpPublicText(badge.platform, 32).toLowerCase(),
    verified_safe: badge.verifiedSafe,
    badge_code: badge.badgeCode,
    audit_scope: badge.auditScope,
    cart_offer_count: badge.cartOfferCount,
    cart_fake_discount_count: badge.cartFakeDiscountCount,
    failed_reasons: badge.failedReasons,
    signals: {
      dosafe_risk_score: badge.signals.dosafeRiskScore,
      review_risk_score: badge.signals.reviewRiskScore,
      combined_trust_score: badge.signals.combinedTrustScore,
      is_official: badge.signals.isOfficial,
      offer_count: badge.signals.offerCount,
      active_fake_discount_count: badge.signals.activeFakeDiscountCount,
    },
    canonical_citation_url: buildSafeMerchantCitationUrl(
      badge.merchantId,
      fallbackCitationUrl
    ),
  };
}

function formatMcpComboPlan(
  plan: ComboCartApiPlan | null,
  fallbackCitationUrl: string
) {
  if (!plan) return null;
  return {
    kind: plan.kind,
    distinct_store_count: plan.distinctStoreCount,
    items_subtotal_vnd: plan.itemsSubtotalVnd,
    shipping_vnd: plan.shippingVnd,
    total_vnd: plan.totalVnd,
    all_official: plan.allOfficial,
    avg_trust_score: plan.avgTrustScore,
    allocations: plan.allocations.map((alloc) => ({
      item_slug: sanitizeMcpPublicText(alloc.itemSlug, 160),
      item_name: sanitizeMcpPublicText(alloc.itemName, 240),
      display_name: sanitizeMcpPublicText(alloc.display_name, 240),
      offer_id: sanitizeMcpPublicText(alloc.offerId, 128),
      offer_title: sanitizeMcpPublicText(alloc.offerTitle, 280),
      offer_url: sanitizeExternalOfferUrl(alloc.offerUrl),
      platform: sanitizeMcpPublicText(alloc.platform, 32).toLowerCase(),
      store_key: sanitizeMcpPublicText(alloc.storeKey, 160),
      merchant_id: alloc.merchantId
        ? sanitizeMcpPublicText(alloc.merchantId, 128)
        : null,
      merchant_name: sanitizeMcpPublicText(alloc.merchantName, 160),
      is_official_mall: alloc.isOfficial,
      risk_score: alloc.riskScore,
      trust_score: alloc.trustScore,
      price_vnd: alloc.priceVnd,
      canonical_citation_url: buildSafeMerchantCitationUrl(
        alloc.merchantId,
        fallbackCitationUrl
      ),
    })),
    store_groups: plan.storeGroups.map((group) => ({
      store_key: sanitizeMcpPublicText(group.storeKey, 160),
      merchant_id: group.merchantId
        ? sanitizeMcpPublicText(group.merchantId, 128)
        : null,
      merchant_name: sanitizeMcpPublicText(group.merchantName, 160),
      platform: sanitizeMcpPublicText(group.platform, 32).toLowerCase(),
      is_official_mall: group.isOfficial,
      risk_score: group.riskScore,
      trust_score: group.trustScore,
      item_count: group.itemCount,
      items_subtotal_vnd: group.itemsSubtotalVnd,
      shipping_vnd: group.shippingVnd,
      store_total_vnd: group.storeTotalVnd,
      canonical_citation_url: buildSafeMerchantCitationUrl(
        group.merchantId,
        fallbackCitationUrl
      ),
      trust_badge: formatMcpMerchantBadge(
        group.trustBadge,
        fallbackCitationUrl
      ),
      items: group.items.map((alloc) => ({
        item_slug: sanitizeMcpPublicText(alloc.itemSlug, 160),
        item_name: sanitizeMcpPublicText(alloc.itemName, 240),
        display_name: sanitizeMcpPublicText(alloc.display_name, 240),
        offer_id: sanitizeMcpPublicText(alloc.offerId, 128),
        offer_title: sanitizeMcpPublicText(alloc.offerTitle, 280),
        offer_url: sanitizeExternalOfferUrl(alloc.offerUrl),
        price_vnd: alloc.priceVnd,
      })),
    })),
  };
}

async function executeOptimizeComboCart(
  rawArgs: z.infer<typeof OptimizeComboCartInputSchema>,
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  const dedupedInputItems = deduplicateComboSlugs(rawArgs.items);
  const comboReaders: ComboCartDataReaders = {
    resolveWatchlistSlug: readers.resolveWatchlistSlug,
    getCachedMasterProductBySlug: readers.getCachedMasterProductBySlug,
    getMasterProductOffersBatch:
      readers.getMasterProductOffersBatch ??
      (async (ids) => {
        const entries = await Promise.all(
          ids.map(
            async (id) =>
              [id, await readers.getCachedMasterProductOffers(id)] as const
          )
        );
        return new Map(entries);
      }),
    getCachedMerchantProfileById: readers.getCachedMerchantProfileById,
    getCachedCategorySlugById: readers.getCachedCategorySlugById,
    getCategorySlugByIdUncached: readers.getCategorySlugByIdUncached,
  };

  const result = await executeComboCartOptimization(
    {
      items: dedupedInputItems,
      officialOnly: rawArgs.officialOnly,
      minTrust: rawArgs.minTrust,
      maxStores: rawArgs.maxStores,
      shippingVnd: rawArgs.shippingVndPerOrder,
      locale,
    },
    comboReaders
  );

  const fallbackCitationUrl = buildComboCartCitationUrl({
    items: dedupedInputItems,
    officialOnly: rawArgs.officialOnly,
    minTrust: rawArgs.minTrust,
    maxStores: rawArgs.maxStores,
    shippingVndPerOrder: rawArgs.shippingVndPerOrder,
  });

  if (!result.ok) {
    return buildToolCallResult(
      {
        ok: false,
        tool: 'optimize_combo_cart',
        error: result.error,
        requested_items: dedupedInputItems,
        canonical_citation_url: fallbackCitationUrl,
        observed_at: snapshotAt,
      },
      true
    );
  }

  const { data, masterUpdatedAtById } = result;
  const canonicalCitationUrl = buildComboCartCitationUrl({
    items: data.query.items,
    officialOnly: data.query.officialOnly,
    minTrust: data.query.minTrust,
    maxStores: data.query.maxStores,
    shippingVndPerOrder: data.query.shippingVnd,
  });

  const items = data.items.map((item) => {
    const rawUpdated =
      item.masterProductId &&
      Object.hasOwn(masterUpdatedAtById, item.masterProductId)
        ? masterUpdatedAtById[item.masterProductId]
        : null;
    const { observedAt, freshnessSource } = resolveProductObservedAt(
      rawUpdated ? { updated_at: rawUpdated } : null,
      snapshotAt
    );
    const itemCitation = item.productHref
      ? buildCanonicalRateUrl(item.productHref)
      : canonicalCitationUrl;
    return {
      requested_slug: sanitizeMcpPublicText(item.requestedSlug, 160),
      resolved_slug: item.resolvedSlug
        ? sanitizeMcpPublicText(item.resolvedSlug, 160)
        : null,
      item_slug: item.itemSlug
        ? sanitizeMcpPublicText(item.itemSlug, 160)
        : null,
      name: sanitizeMcpPublicText(item.name, 240),
      display_name: sanitizeMcpPublicText(item.display_name, 240),
      brand: item.brand ? sanitizeMcpPublicText(item.brand, 80) : null,
      category: item.categorySlug,
      size_required: item.sizeRequired,
      retired_variant: item.retiredVariant,
      found: item.found,
      offer_count: item.offerCount,
      deal_radar: item.dealRadar,
      canonical_citation_url: itemCitation,
      observed_at: observedAt,
      price_observed_at: observedAt,
      freshness_source: freshnessSource,
    };
  });

  const displayNameBySlug = new Map(
    data.items.map((item) => [item.requestedSlug, item.display_name])
  );

  return buildToolCallResult({
    ok: true,
    tool: 'optimize_combo_cart',
    query: {
      items: data.query.items,
      official_only: data.query.officialOnly,
      min_trust: data.query.minTrust,
      max_stores: data.query.maxStores,
      shipping_vnd_per_order: data.query.shippingVnd,
      locale: data.query.locale,
    },
    canonical_citation_url: canonicalCitationUrl,
    observed_at: snapshotAt,
    price_observed_at: snapshotAt,
    items,
    missing_slugs: data.missingSlugs,
    uncovered_slugs: data.uncoveredSlugs,
    single_store_best: formatMcpComboPlan(
      data.singleStoreBest,
      canonicalCitationUrl
    ),
    multi_store_optimal: formatMcpComboPlan(
      data.multiStoreOptimal,
      canonicalCitationUrl
    ),
    savings_vs_single_store_vnd: data.savingsVsSingleStoreVnd,
    savings_vs_single_store_pct: data.savingsVsSingleStorePct,
    cheapest_per_item_subtotal_vnd: data.cheapestPerItemSubtotalVnd,
    merchant_badges: data.merchantBadges.map((b) =>
      formatMcpMerchantBadge(b, canonicalCitationUrl)
    ),
    diagnostics: {
      item_count: data.diagnostics.itemCount,
      max_stores: data.diagnostics.maxStores,
      min_trust: data.diagnostics.minTrust,
      official_only: data.diagnostics.officialOnly,
      shipping_vnd_per_order: data.diagnostics.shippingVndPerOrder,
      search_nodes_visited: data.diagnostics.searchNodesVisited,
      max_search_nodes: data.diagnostics.maxSearchNodes,
      node_cap_reached: data.diagnostics.nodeCapReached,
      candidate_cap_per_item: data.diagnostics.candidateCapPerItem,
      candidate_trimmed: data.diagnostics.candidateTrimmed,
      search_complete: data.diagnostics.searchComplete,
      item_diagnostics: data.diagnostics.itemDiagnostics.map((diag) => ({
        slug: sanitizeMcpPublicText(diag.slug, 160),
        name: sanitizeMcpPublicText(diag.name, 240),
        display_name: sanitizeMcpPublicText(
          displayNameBySlug.get(diag.slug) ?? diag.name,
          240
        ),
        total_offers: diag.totalOffers,
        in_stock_valid_offers: diag.inStockValidOffers,
        bait_excluded_count: diag.baitExcludedCount,
        qualifying_offer_count: diag.qualifyingOfferCount,
        candidate_store_count: diag.candidateStoreCount,
        covered: diag.covered,
      })),
    },
  });
}

function formatSelectedEffectiveOffer(
  candidate: SelectedOfferCandidate<MerchantOffer>,
  productCitationUrl: string,
  observedAt: string
) {
  const publicOffer = withPublicOfferReviewRisk(candidate.offer);
  const platformSlug = sanitizeMcpPublicText(
    publicOffer.merchant?.platform || publicOffer.platform || 'shopee',
    32
  ).toLowerCase();

  return {
    id: sanitizeMcpPublicText(publicOffer.id, 128),
    platform: platformSlug,
    title: sanitizeMcpPublicText(publicOffer.title, 280),
    price_current_vnd: candidate.priceVnd,
    origin: candidate.origin,
    seller_channel: candidate.sellerChannel,
    trust_score: candidate.trustScore,
    merchant: {
      id: sanitizeMcpPublicText(publicOffer.merchant?.id, 128),
      name: sanitizeMcpPublicText(publicOffer.merchant?.name, 160),
      is_official_mall: Boolean(publicOffer.merchant?.is_official),
      risk_score: publicOffer.merchant?.risk_score ?? null,
      dosafe_risk_score: publicOffer.merchant?.dosafe_risk_score ?? null,
      review_risk_score: publicOffer.merchant?.review_risk_score ?? null,
    },
    offer_url: sanitizeExternalOfferUrl(publicOffer.url),
    canonical_citation_url: `${productCitationUrl}#offers-table`,
    observed_at: observedAt,
    price_observed_at: observedAt,
  };
}

function formatEffectivePriceResult(result: EffectivePriceResult) {
  return {
    base_price_vnd: result.basePriceVnd,
    discount_mode: result.discountMode,
    discount_percent_applied: result.discountPercentApplied,
    discount_cap_applied_vnd: result.discountCapAppliedVnd,
    voucher_savings_vnd: result.voucherSavingsVnd,
    price_after_voucher_vnd: result.priceAfterVoucherVnd,
    trade_in_enabled: result.tradeInEnabled,
    trade_in_condition_tier: result.tradeInConditionTier,
    trade_in_condition_pct: result.tradeInConditionPct,
    old_device_benchmark_vnd: result.oldDeviceBenchmarkVnd,
    condition_adjusted_trade_in_vnd: result.conditionAdjustedTradeInVnd,
    trade_in_bonus_vnd: result.tradeInBonusVnd,
    store_trade_in_credit_vnd: result.storeTradeInCreditVnd,
    self_resale_comparison_delta_vnd: result.selfResaleComparisonDeltaVnd,
    net_cash_payable_vnd: result.netCashPayableVnd,
    self_resale_net_payable_vnd: result.selfResaleNetPayableVnd,
    installment_term: result.installmentTerm,
    installment_months: result.installmentMonths,
    installment_fee_percent: result.installmentFeePercent,
    conversion_fee_vnd: result.conversionFeeVnd,
    total_paid_vnd: result.totalPaidVnd,
    monthly_payment_vnd: result.monthlyPaymentVnd,
    total_diff_vs_cash_vnd: result.totalDiffVsCashVnd,
  };
}

async function executeCalculateEffectivePrice(
  rawArgs: z.infer<typeof CalculateEffectivePriceInputSchema>,
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  let resolvedSlug = rawArgs.slug;
  let unresolvedVariantPin = false;

  if (readers.resolveCompareTokenTarget) {
    const resolved = await readers.resolveCompareTokenTarget(rawArgs.slug);
    if (resolved.variantSlug) {
      resolvedSlug = resolved.variantSlug;
    } else if (rawArgs.slug.includes('@')) {
      unresolvedVariantPin = true;
    }
  } else if (rawArgs.slug.includes('@')) {
    unresolvedVariantPin = true;
  }

  const storedProduct = unresolvedVariantPin
    ? null
    : await readers.getCachedMasterProductBySlug(resolvedSlug);
  if (!storedProduct) {
    return buildToolCallResult(
      {
        ok: false,
        tool: 'calculate_effective_price',
        error: 'Product not found in Rate.vn verified catalog',
        requested_slug: rawArgs.slug,
        is_reference_estimate: true,
        canonical_citation_url: CANONICAL_RATE_ORIGIN,
        observed_at: snapshotAt,
        price_observed_at: snapshotAt,
      },
      true
    );
  }

  const category = getMasterProductCategorySlug(storedProduct);
  const product = applyCategorySpecTemplate(category, storedProduct);
  const rawOffers = await readers.getCachedMasterProductOffers(product.id);
  const publicOffers = (Array.isArray(rawOffers) ? rawOffers : []).map(
    withPublicOfferReviewRisk
  );
  const { excludedUnavailableCount, excludedBaitCount } =
    getPlausibleInStockMerchantOffers(publicOffers);
  const { observedAt: productObservedAt, freshnessSource } =
    resolveProductObservedAt(product, snapshotAt);
  const productCitationUrl = buildCanonicalRateUrl(
    getMasterProductHref(product)
  );

  const selection = selectEffectivePriceBaseOffers(
    publicOffers,
    product.min_price ?? 0
  );
  if (selection.bestPlausiblePriceVnd <= 0) {
    return buildToolCallResult(
      {
        ok: false,
        tool: 'calculate_effective_price',
        error:
          'No verified in-stock offers or valid catalog base price available for this product.',
        requested_slug: rawArgs.slug,
        is_reference_estimate: true,
        canonical_citation_url: productCitationUrl,
        observed_at: productObservedAt,
        price_observed_at: productObservedAt,
      },
      true
    );
  }

  const sharedInput = {
    discountMode: rawArgs.discountMode,
    discountAmountVnd: rawArgs.discountAmountVnd,
    discountPercent: rawArgs.discountPercent,
    discountMaxCapVnd: rawArgs.discountMaxCapVnd ?? null,
    tradeInEnabled: rawArgs.tradeInEnabled,
    oldDeviceResaleBenchmarkVnd: rawArgs.oldDeviceResaleBenchmarkVnd,
    tradeInConditionTier: rawArgs.tradeInConditionTier,
    tradeInBonusVnd: rawArgs.tradeInBonusVnd,
    installmentTerm: rawArgs.installmentTerm,
    installmentFeePercent: rawArgs.installmentFeePercent,
  };

  const bestPlausibleCalc = computeEffectivePrice({
    ...sharedInput,
    basePriceVnd: selection.bestPlausiblePriceVnd,
  });
  const bestOfficialVnaCalc =
    selection.bestOfficialVnaOffer !== null
      ? computeEffectivePrice({
          ...sharedInput,
          basePriceVnd: selection.bestOfficialVnaOffer.priceVnd,
        })
      : null;

  return buildToolCallResult({
    ok: true,
    tool: 'calculate_effective_price',
    is_reference_estimate: true,
    canonical_citation_url: productCitationUrl,
    observed_at: productObservedAt,
    price_observed_at: productObservedAt,
    freshness_source: freshnessSource,
    product: {
      slug: sanitizeMcpPublicText(product.slug, 120),
      name: sanitizeMcpPublicText(product.name, 240),
      display_name: sanitizeMcpDisplayName(product, locale, category),
      brand: sanitizeMcpPublicText(product.brand, 80),
      category,
      canonical_citation_url: productCitationUrl,
      observed_at: productObservedAt,
    },
    inputs: {
      discount_mode: rawArgs.discountMode,
      discount_amount_vnd: rawArgs.discountAmountVnd,
      discount_percent: rawArgs.discountPercent,
      discount_max_cap_vnd: rawArgs.discountMaxCapVnd ?? null,
      trade_in_enabled: rawArgs.tradeInEnabled,
      old_device_resale_benchmark_vnd: rawArgs.oldDeviceResaleBenchmarkVnd,
      trade_in_condition_tier: rawArgs.tradeInConditionTier,
      trade_in_bonus_vnd: rawArgs.tradeInBonusVnd,
      installment_term: rawArgs.installmentTerm,
      installment_fee_percent: rawArgs.installmentFeePercent,
    },
    base_price_source: selection.bestPlausibleOffer
      ? 'plausible_offer'
      : 'catalog_min_price_fallback',
    excluded_unavailable_offer_count: excludedUnavailableCount,
    excluded_bait_offer_count: excludedBaitCount,
    best_plausible_offer: selection.bestPlausibleOffer
      ? formatSelectedEffectiveOffer(
          selection.bestPlausibleOffer,
          productCitationUrl,
          productObservedAt
        )
      : null,
    best_official_vna_offer: selection.bestOfficialVnaOffer
      ? formatSelectedEffectiveOffer(
          selection.bestOfficialVnaOffer,
          productCitationUrl,
          productObservedAt
        )
      : null,
    best_plausible_effective_price:
      formatEffectivePriceResult(bestPlausibleCalc),
    best_official_vna_effective_price: bestOfficialVnaCalc
      ? formatEffectivePriceResult(bestOfficialVnaCalc)
      : null,
    vna_vs_cheapest_base_delta_vnd:
      selection.bestOfficialVnaOffer !== null
        ? selection.bestOfficialVnaOffer.priceVnd -
          selection.bestPlausiblePriceVnd
        : null,
    vna_vs_cheapest_effective_delta_vnd:
      bestOfficialVnaCalc !== null
        ? bestOfficialVnaCalc.totalPaidVnd - bestPlausibleCalc.totalPaidVnd
        : null,
  });
}

function resolveDisplayFiveStarRating(
  primaryScore: number | null | undefined,
  fallbackScore?: number | null
): number | null {
  if (
    typeof primaryScore === 'number' &&
    Number.isFinite(primaryScore) &&
    primaryScore > 0
  ) {
    return displayedScore5(Math.min(5, primaryScore));
  }
  if (
    typeof fallbackScore === 'number' &&
    Number.isFinite(fallbackScore) &&
    fallbackScore > 0
  ) {
    return displayedScore5(Math.min(5, fallbackScore));
  }
  return null;
}

function buildCategoryItemCitationUrl(
  categorySlug: string | null | undefined,
  itemSlug: string | null | undefined
): string {
  const cleanCat =
    typeof categorySlug === 'string' && isCanonicalCategorySlug(categorySlug)
      ? categorySlug
      : null;
  const cleanSlug =
    typeof itemSlug === 'string' ? sanitizeRelationSlug(itemSlug) : '';
  if (cleanCat && cleanSlug) {
    return buildCanonicalRateUrl(
      `/${cleanCat}/${encodeURIComponent(cleanSlug)}`
    );
  }
  if (cleanCat) {
    return buildCanonicalRateUrl(`/${cleanCat}`);
  }
  return CANONICAL_RATE_ORIGIN;
}

async function executeGetChainBranches(
  rawArgs: z.infer<typeof GetChainBranchesInputSchema>,
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  const cleanSlug =
    sanitizeRelationSlug(rawArgs.slug) || rawArgs.slug.toLowerCase();
  const provinceCode = rawArgs.province
    ? sanitizePlaceAdminCode(rawArgs.province.toLowerCase())
    : null;
  const districtCode =
    provinceCode && rawArgs.district
      ? sanitizePlaceAdminCode(rawArgs.district.toLowerCase())
      : null;

  const resolveChain =
    readers.resolvePublishedChainItemBySlug ??
    DEFAULT_MCP_READERS.resolvePublishedChainItemBySlug!;
  const chain = await resolveChain(cleanSlug);
  if (!chain) {
    return buildToolCallResult({
      ok: true,
      tool: 'get_chain_branches',
      found: false,
      slug: cleanSlug,
      chain: null,
      branches: [],
      facets: {
        provinces: [],
        districts: [],
      },
      pagination: {
        total: 0,
        filtered_total: 0,
        limit: rawArgs.limit,
        offset: rawArgs.offset,
        returned_count: 0,
        has_more: false,
      },
      filters: {
        province: provinceCode,
        district: districtCode,
        sort: rawArgs.sort,
      },
      canonical_citation_url: buildCanonicalRateUrl('/chains'),
      observed_at: snapshotAt,
    });
  }

  const readBranches =
    readers.getCachedChainBranches ??
    DEFAULT_MCP_READERS.getCachedChainBranches!;
  const payload = await readBranches(chain.id, {
    provinceCode,
    districtCode,
    sort: rawArgs.sort,
    limit: rawArgs.limit,
    offset: rawArgs.offset,
  });

  const chainCategorySlug = chain.categorySlug ?? 'chains';
  const chainCitationUrl = buildCanonicalRateUrl(
    `/${chainCategorySlug}/${encodeURIComponent(chain.slug)}`
  );
  const boundedBranches = payload.branches
    .slice(0, rawArgs.limit)
    .map((branch) => ({
      item_id: branch.item_id,
      slug: sanitizeMcpPublicText(branch.slug, 120),
      name: sanitizeMcpPublicText(branch.name, 240),
      display_name: sanitizeMcpDisplayName(
        {
          slug: branch.slug,
          name: branch.name,
          category_slug: branch.category_slug,
        },
        locale,
        branch.category_slug
      ),
      category: branch.category_slug,
      address: branch.address
        ? sanitizeMcpPublicText(branch.address, 300)
        : null,
      province_code: branch.province_code,
      district_code: branch.district_code,
      bayesian_rating_5: resolveDisplayFiveStarRating(
        branch.rating_score,
        branch.user_rating_weighted
      ),
      user_rating_5: resolveDisplayFiveStarRating(branch.user_rating_weighted),
      expert_rating_5: resolveCompareExpertRating5Shown({
        expert_rating: branch.expert_rating,
      }),
      expert_source_count: branch.expert_source_count,
      authentic_review_count: branch.authentic_review_count,
      price_min: branch.price_min,
      price_max: branch.price_max,
      price_tier: branch.price_tier,
      price_unit: branch.price_unit,
      opening_hours: branch.opening_hours
        ? sanitizeMcpPublicText(branch.opening_hours, 120)
        : null,
      phone: branch.phone ? sanitizeMcpPublicText(branch.phone, 40) : null,
      star_rating: branch.star_rating,
      canonical_citation_url: buildCategoryItemCitationUrl(
        branch.category_slug,
        branch.slug
      ),
    }));

  return buildToolCallResult({
    ok: true,
    tool: 'get_chain_branches',
    found: true,
    slug: chain.slug,
    chain: {
      id: chain.id,
      slug: sanitizeMcpPublicText(chain.slug, 120),
      name: sanitizeMcpPublicText(chain.name, 240),
      display_name: sanitizeMcpDisplayName(
        {
          slug: chain.slug,
          name: chain.name,
          category_slug: chainCategorySlug,
        },
        locale,
        chainCategorySlug
      ),
      category: chainCategorySlug,
      canonical_citation_url: chainCitationUrl,
    },
    branches: boundedBranches,
    facets: {
      provinces: payload.provinces,
      districts: payload.districts,
    },
    pagination: {
      total: payload.total,
      filtered_total: payload.filtered_total,
      limit: rawArgs.limit,
      offset: rawArgs.offset,
      returned_count: boundedBranches.length,
      has_more:
        rawArgs.offset + boundedBranches.length < payload.filtered_total,
    },
    filters: {
      province: provinceCode,
      district: districtCode,
      sort: rawArgs.sort,
    },
    canonical_citation_url: chainCitationUrl,
    observed_at: snapshotAt,
  });
}

async function executeGetPlaceLocationFacets(
  rawArgs: z.infer<typeof GetPlaceLocationFacetsInputSchema>,
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  const provinceCode = rawArgs.province
    ? sanitizePlaceAdminCode(rawArgs.province.toLowerCase())
    : null;
  const readFacets =
    readers.getPlaceLocationFacets ??
    DEFAULT_MCP_READERS.getPlaceLocationFacets!;
  const facets = await readFacets(rawArgs.category, provinceCode);

  return buildToolCallResult({
    ok: true,
    tool: 'get_place_location_facets',
    category: rawArgs.category,
    province: provinceCode,
    provinces: facets.provinces,
    districts: facets.districts,
    province_count: facets.provinces.length,
    district_count: facets.districts.length,
    canonical_citation_url: buildCanonicalRateUrl(`/${rawArgs.category}`),
    observed_at: snapshotAt,
  });
}

async function executeGetBankTypeFacets(
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  const readFacets =
    readers.getCachedBankTypeFacets ??
    DEFAULT_MCP_READERS.getCachedBankTypeFacets!;
  const rawFacets = await readFacets();
  const bankTypes = rawFacets.map((facet) => ({
    bank_type: facet.bank_type,
    bank_count: facet.bank_count,
    label_en: formatBankTypeLabel(facet.bank_type, 'en') ?? facet.bank_type,
    label_vi: formatBankTypeLabel(facet.bank_type, 'vi') ?? facet.bank_type,
  }));
  const totalBanks = bankTypes.reduce((sum, item) => sum + item.bank_count, 0);

  return buildToolCallResult({
    ok: true,
    tool: 'get_bank_type_facets',
    category: 'banks',
    bank_types: bankTypes,
    facet_count: bankTypes.length,
    total_banks: totalBanks,
    canonical_citation_url: buildCanonicalRateUrl('/banks'),
    observed_at: snapshotAt,
  });
}

function formatRelatedItemParty(
  party: RelatedItemTargetSummary | RelatedItemSourceSummary,
  includePriceRange: boolean,
  locale: SupportedRateLocale
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: party.id,
    slug: sanitizeMcpPublicText(party.slug, 120),
    name: sanitizeMcpPublicText(party.name, 240),
    display_name: sanitizeMcpDisplayName(
      {
        slug: party.slug,
        name: party.name,
        brand: party.brand,
        category_slug: party.category_slug,
      },
      locale,
      party.category_slug
    ),
    brand: party.brand ? sanitizeMcpPublicText(party.brand, 80) : null,
    category: party.category_slug,
    category_name: party.category_name
      ? sanitizeMcpPublicText(party.category_name, 120)
      : null,
    entity_type: party.entity_type,
    bayesian_rating_5: resolveDisplayFiveStarRating(
      party.rating_score,
      party.user_rating_weighted
    ),
    user_rating_5: resolveDisplayFiveStarRating(party.user_rating_weighted),
    expert_rating_5: resolveCompareExpertRating5Shown({
      expert_rating: party.expert_rating,
    }),
    authentic_review_count: party.authentic_review_count,
    canonical_citation_url: buildCategoryItemCitationUrl(
      party.category_slug,
      party.slug
    ),
  };
  if (includePriceRange) {
    const src = party as RelatedItemSourceSummary;
    base.min_price = src.min_price;
    base.max_price = src.max_price;
  }
  return base;
}

async function resolveCategorySlugForRateItem(
  categoryId: string | null,
  readers: McpDataReaders
): Promise<string | null> {
  if (!categoryId) return null;
  if (readers.getCachedCategorySlugById) {
    const map = await readers.getCachedCategorySlugById();
    const mapped = map.get(categoryId);
    if (mapped && isCanonicalCategorySlug(mapped)) return mapped;
  }
  if (readers.getCategorySlugByIdUncached) {
    const uncached = await readers.getCategorySlugByIdUncached(categoryId);
    if (uncached && isCanonicalCategorySlug(uncached)) return uncached;
  }
  return null;
}

async function executeGetItemRelations(
  rawArgs: z.infer<typeof GetItemRelationsInputSchema>,
  readers: McpDataReaders
): Promise<McpToolCallResult> {
  const locale = normalizeRateLocale(rawArgs.locale);
  const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
  const readItemBySlug =
    readers.getCachedItemBySlug ?? DEFAULT_MCP_READERS.getCachedItemBySlug!;

  let resolvedItem = await readItemBySlug(rawArgs.slug);
  if (!resolvedItem && rawArgs.slug.toLowerCase() !== rawArgs.slug) {
    resolvedItem = await readItemBySlug(rawArgs.slug.toLowerCase());
  }

  let resolvedItemId: string | null = resolvedItem ? resolvedItem.id : null;
  let itemSummary: Record<string, unknown> | null = null;
  let citationUrl = CANONICAL_RATE_ORIGIN;
  let observedAt = snapshotAt;

  if (resolvedItem) {
    const categorySlug = await resolveCategorySlugForRateItem(
      resolvedItem.category_id,
      readers
    );
    citationUrl = buildCategoryItemCitationUrl(categorySlug, resolvedItem.slug);
    observedAt = resolveProductObservedAt(resolvedItem, snapshotAt).observedAt;
    itemSummary = {
      id: resolvedItem.id,
      slug: sanitizeMcpPublicText(resolvedItem.slug, 120),
      name: sanitizeMcpPublicText(resolvedItem.name, 240),
      display_name: sanitizeMcpDisplayName(
        {
          slug: resolvedItem.slug,
          name: resolvedItem.name,
          brand: resolvedItem.brand,
          category_slug: categorySlug,
        },
        locale,
        categorySlug
      ),
      brand: resolvedItem.brand
        ? sanitizeMcpPublicText(resolvedItem.brand, 80)
        : null,
      category: categorySlug,
      canonical_citation_url: citationUrl,
    };
  } else {
    let targetSlug = rawArgs.slug;
    let compareItemId: string | null = null;
    if (readers.resolveCompareTokenTarget) {
      const resolved = await readers.resolveCompareTokenTarget(rawArgs.slug);
      if (resolved.variantSlug) targetSlug = resolved.variantSlug;
      if (resolved.itemId) compareItemId = resolved.itemId;
    }
    const storedProduct =
      await readers.getCachedMasterProductBySlug(targetSlug);
    if (storedProduct) {
      const categorySlug = getMasterProductCategorySlug(storedProduct);
      citationUrl = buildCanonicalRateUrl(getMasterProductHref(storedProduct));
      observedAt = resolveProductObservedAt(
        storedProduct,
        snapshotAt
      ).observedAt;
      const rawMasterItemId =
        compareItemId ??
        (typeof (storedProduct as { item_id?: unknown }).item_id === 'string'
          ? ((storedProduct as { item_id?: string }).item_id ?? null)
          : null);
      resolvedItemId =
        rawMasterItemId && rawMasterItemId.trim()
          ? rawMasterItemId.trim()
          : null;
      itemSummary = {
        id: resolvedItemId ?? storedProduct.id,
        slug: sanitizeMcpPublicText(storedProduct.slug, 120),
        name: sanitizeMcpPublicText(storedProduct.name, 240),
        display_name: sanitizeMcpDisplayName(
          storedProduct,
          locale,
          categorySlug
        ),
        brand: storedProduct.brand
          ? sanitizeMcpPublicText(storedProduct.brand, 80)
          : null,
        category: categorySlug,
        canonical_citation_url: citationUrl,
      };
    }
  }

  if (!itemSummary) {
    return buildToolCallResult({
      ok: true,
      tool: 'get_item_relations',
      found: false,
      slug: rawArgs.slug,
      item: null,
      outgoing_relations: [],
      incoming_relations: [],
      incoming_stats: [],
      outgoing_count: 0,
      incoming_count: 0,
      canonical_citation_url: CANONICAL_RATE_ORIGIN,
      observed_at: snapshotAt,
    });
  }

  const readRelations =
    readers.getCachedItemRelations ??
    DEFAULT_MCP_READERS.getCachedItemRelations!;
  const relations = resolvedItemId
    ? await readRelations(resolvedItemId)
    : EMPTY_ITEM_RELATIONS;

  const outgoingRelations = relations.forward.map((rel) => {
    const labelEn = sanitizeMcpPublicText(
      getRelationTypeLabel(rel.relation_type, 'forward', 'en', {
        en: rel.forward_label_en,
        vi: rel.forward_label_vi,
      }),
      120
    );
    const labelVi = sanitizeMcpPublicText(
      getRelationTypeLabel(rel.relation_type, 'forward', 'vi', {
        en: rel.forward_label_en,
        vi: rel.forward_label_vi,
      }),
      120
    );
    return {
      id: rel.id,
      relation_type: rel.relation_type,
      relation_label: labelEn || labelVi,
      relation_label_en: labelEn,
      relation_label_vi: labelVi,
      role_label: rel.role_label
        ? sanitizeMcpPublicText(rel.role_label, 120)
        : null,
      phase_or_scope: rel.phase_or_scope
        ? sanitizeMcpPublicText(rel.phase_or_scope, 120)
        : null,
      is_primary: rel.is_primary,
      confidence: rel.confidence,
      source_url: sanitizeExternalOfferUrl(rel.source_url),
      target: formatRelatedItemParty(rel.item, false, locale),
    };
  });

  const incomingRelations = relations.reverse.map((rel) => {
    const labelEn = sanitizeMcpPublicText(
      getRelationTypeLabel(rel.relation_type, 'reverse', 'en', {
        en: rel.reverse_label_en,
        vi: rel.reverse_label_vi,
      }),
      120
    );
    const labelVi = sanitizeMcpPublicText(
      getRelationTypeLabel(rel.relation_type, 'reverse', 'vi', {
        en: rel.reverse_label_en,
        vi: rel.reverse_label_vi,
      }),
      120
    );
    return {
      id: rel.id,
      relation_type: rel.relation_type,
      relation_label: labelEn || labelVi,
      relation_label_en: labelEn,
      relation_label_vi: labelVi,
      role_label: rel.role_label
        ? sanitizeMcpPublicText(rel.role_label, 120)
        : null,
      phase_or_scope: rel.phase_or_scope
        ? sanitizeMcpPublicText(rel.phase_or_scope, 120)
        : null,
      is_primary: rel.is_primary,
      confidence: rel.confidence,
      source_url: sanitizeExternalOfferUrl(rel.source_url),
      source: formatRelatedItemParty(rel.item, true, locale),
    };
  });

  const incomingStats = relations.reverse_stats.map((stat) => ({
    relation_type: stat.relation_type,
    relation_label: sanitizeMcpPublicText(
      getRelationTypeLabel(stat.relation_type, 'reverse', 'en', {
        en: stat.reverse_label_en,
        vi: stat.reverse_label_vi,
      }),
      120
    ),
    relation_label_en: sanitizeMcpPublicText(stat.reverse_label_en, 120),
    relation_label_vi: sanitizeMcpPublicText(stat.reverse_label_vi, 120),
    item_count: stat.item_count,
    relation_count: stat.relation_count,
    avg_user_rating_5: resolveDisplayFiveStarRating(stat.avg_user_rating),
    avg_expert_rating_5: resolveCompareExpertRating5Shown({
      expert_rating: stat.avg_expert_rating,
    }),
    total_authentic_reviews: stat.total_authentic_reviews,
  }));

  return buildToolCallResult({
    ok: true,
    tool: 'get_item_relations',
    found: true,
    slug: rawArgs.slug,
    item: itemSummary,
    outgoing_relations: outgoingRelations,
    incoming_relations: incomingRelations,
    incoming_stats: incomingStats,
    outgoing_count: outgoingRelations.length,
    incoming_count: incomingRelations.length,
    canonical_citation_url: citationUrl,
    observed_at: observedAt,
  });
}

class JsonPayloadGuardError extends Error {
  public readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = 'JsonPayloadGuardError';
    this.rpcCode = rpcCode;
  }
}

function hasUnsafeNumericRpcIdToken(rawJsonText: string): boolean {
  // Detect unquoted top-level numeric `"id": <number>` tokens that are fractional,
  // exponential, or outside IEEE-754 safe integer precision BEFORE JSON.parse rounds them.
  const idMatch = rawJsonText.match(
    /"id"\s*:\s*(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/
  );
  if (!idMatch) return false;
  const literal = idMatch[1]!;
  if (/[.eE]/.test(literal)) return true;
  try {
    const asBigInt = BigInt(literal);
    return (
      asBigInt > BigInt(Number.MAX_SAFE_INTEGER) ||
      asBigInt < BigInt(Number.MIN_SAFE_INTEGER)
    );
  } catch {
    return true;
  }
}

function sanitizeJsonValueOrThrow(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_NESTING_DEPTH) {
    throw new JsonPayloadGuardError(
      -32600,
      `Invalid Request: JSON nesting depth exceeds ${MAX_JSON_NESTING_DEPTH}`
    );
  }
  if (typeof value === 'string') {
    return toWellFormedString(value);
  }
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_JSON_ARRAY_ITEMS) {
      throw new JsonPayloadGuardError(
        -32600,
        `Invalid Request: JSON array exceeds ${MAX_JSON_ARRAY_ITEMS} elements`
      );
    }
    return value.map((item) => sanitizeJsonValueOrThrow(item, depth + 1));
  }
  if (typeof value === 'object') {
    const ownKeys = Object.getOwnPropertyNames(value);
    if (ownKeys.length > MAX_JSON_OBJECT_KEYS) {
      throw new JsonPayloadGuardError(
        -32600,
        `Invalid Request: JSON object exceeds ${MAX_JSON_OBJECT_KEYS} keys`
      );
    }
    const out: Record<string, unknown> = {};
    for (const rawKey of ownKeys) {
      if (FORBIDDEN_OBJECT_KEYS.has(rawKey)) {
        throw new JsonPayloadGuardError(
          -32600,
          `Invalid Request: forbidden prototype key "${rawKey}"`
        );
      }
      const cleanKey = toWellFormedString(rawKey);
      if (FORBIDDEN_OBJECT_KEYS.has(cleanKey)) {
        throw new JsonPayloadGuardError(
          -32600,
          `Invalid Request: forbidden prototype key "${cleanKey}"`
        );
      }
      const rawVal = (value as Record<string, unknown>)[rawKey];
      out[cleanKey] = sanitizeJsonValueOrThrow(rawVal, depth + 1);
    }
    return out;
  }
  return null;
}

type ReadMcpBodyOutcome =
  | { kind: 'too_large' }
  | { kind: 'invalid_content_length' }
  | { kind: 'parse_error'; message: string }
  | { kind: 'guard_error'; rpcCode: number; message: string }
  | { kind: 'ok'; value: unknown; unsafeNumericId: boolean };

async function readBoundedMcpJsonBody(
  request: Request,
  maxBytes = MAX_MCP_BODY_BYTES
): Promise<ReadMcpBodyOutcome> {
  const rawContentLength = request.headers.get('content-length');
  if (rawContentLength !== null) {
    const trimmed = rawContentLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { kind: 'invalid_content_length' };
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared)) {
      return { kind: 'invalid_content_length' };
    }
    if (declared > maxBytes) {
      return { kind: 'too_large' };
    }
  }

  if (!request.body) {
    return { kind: 'parse_error', message: 'Parse error: empty request body' };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = request.body.getReader();
  } catch {
    return {
      kind: 'parse_error',
      message: 'Parse error: unreadable request body stream',
    };
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { kind: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return {
      kind: 'parse_error',
      message: 'Parse error: unreadable or aborted request body',
    };
  }

  if (size === 0) {
    return { kind: 'parse_error', message: 'Parse error: empty request body' };
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let decodedText: string;
  try {
    decodedText = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
  } catch {
    return {
      kind: 'parse_error',
      message: 'Parse error: request body must be valid UTF-8 JSON',
    };
  }

  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(decodedText);
  } catch {
    return { kind: 'parse_error', message: 'Parse error: malformed JSON body' };
  }

  if (Array.isArray(rawParsed)) {
    return {
      kind: 'guard_error',
      rpcCode: -32600,
      message:
        'Invalid Request: JSON-RPC batch arrays are not supported on this stateless MCP endpoint; send one JSON-RPC 2.0 object per POST.',
    };
  }

  try {
    const cleanValue = sanitizeJsonValueOrThrow(rawParsed, 0);
    return {
      kind: 'ok',
      value: cleanValue,
      unsafeNumericId: hasUnsafeNumericRpcIdToken(decodedText),
    };
  } catch (err) {
    if (err instanceof JsonPayloadGuardError) {
      return {
        kind: 'guard_error',
        rpcCode: err.rpcCode,
        message: err.message,
      };
    }
    return {
      kind: 'parse_error',
      message: 'Parse error: invalid JSON payload',
    };
  }
}

function mcpResponseHeaders(
  protocolVersion: string = MCP_LATEST_PROTOCOL_VERSION,
  extra?: Record<string, string>
): Record<string, string> {
  return {
    ...MCP_CORS_HEADERS,
    'Cache-Control': 'no-store',
    'MCP-Protocol-Version': protocolVersion,
    ...extra,
  };
}

function jsonRpcErrorResponse(
  httpStatus: number,
  id: string | number | null,
  code: number,
  message: string,
  data?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
  protocolVersion: string = MCP_LATEST_PROTOCOL_VERSION
): NextResponse {
  return NextResponse.json(
    {
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message: sanitizeMcpErrorMessage(message, 'MCP request error'),
        ...(data ? { data: deepSanitizeWellFormed(data) } : {}),
      },
    },
    {
      status: httpStatus,
      headers: mcpResponseHeaders(protocolVersion, extraHeaders),
    }
  );
}

function jsonRpcResultResponse(
  id: string | number,
  result: Record<string, unknown>,
  protocolVersion: string = MCP_LATEST_PROTOCOL_VERSION
): NextResponse {
  return NextResponse.json(
    {
      jsonrpc: '2.0',
      id,
      result: deepSanitizeWellFormed(result),
    },
    {
      status: 200,
      headers: mcpResponseHeaders(protocolVersion),
    }
  );
}

function isValidJsonContentType(rawHeader: string | null): boolean {
  if (typeof rawHeader !== 'string') return false;
  const parts = rawHeader.split(';').map((s) => s.trim());
  const mediaType = (parts[0] ?? '').toLowerCase();
  if (mediaType !== 'application/json') return false;
  for (const param of parts.slice(1)) {
    const eqIdx = param.indexOf('=');
    if (eqIdx === -1) continue;
    const k = param.slice(0, eqIdx).trim().toLowerCase();
    const v = param
      .slice(eqIdx + 1)
      .trim()
      .replace(/^"|"$/g, '')
      .toLowerCase();
    if (k === 'charset' && v !== 'utf-8' && v !== 'utf8') {
      return false;
    }
  }
  return true;
}

function acceptsJsonResponse(acceptHeader: string | null): boolean {
  if (acceptHeader === null || !acceptHeader.trim()) return true;
  for (const entry of acceptHeader.split(',')) {
    const segments = entry.split(';').map((s) => s.trim());
    const mediaRange = (segments[0] ?? '').toLowerCase();
    if (
      mediaRange !== 'application/json' &&
      mediaRange !== 'application/*' &&
      mediaRange !== '*/*'
    ) {
      continue;
    }
    let qZero = false;
    for (const param of segments.slice(1)) {
      const eqIdx = param.indexOf('=');
      if (eqIdx === -1) continue;
      const k = param.slice(0, eqIdx).trim().toLowerCase();
      const v = param.slice(eqIdx + 1).trim();
      if (k === 'q' && /^0(?:\.0{1,3})?$/.test(v)) {
        qZero = true;
        break;
      }
    }
    if (!qZero) return true;
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function extractValidRpcId(
  rawId: unknown,
  unsafeNumericId = false
): {
  valid: boolean;
  id: string | number | null;
} {
  if (typeof rawId === 'string') {
    if (
      rawId.length >= 1 &&
      rawId.length <= MAX_RPC_ID_LENGTH &&
      !/\p{Cc}/u.test(rawId)
    ) {
      return { valid: true, id: rawId };
    }
    return { valid: false, id: null };
  }
  if (typeof rawId === 'number') {
    if (!unsafeNumericId && Number.isSafeInteger(rawId)) {
      return { valid: true, id: Object.is(rawId, -0) ? 0 : rawId };
    }
    return { valid: false, id: null };
  }
  return { valid: false, id: null };
}

const InitializeParamsSchema = z
  .object({
    protocolVersion: z.string().trim().min(1).max(64).optional(),
    capabilities: z.record(z.string(), z.unknown()).optional(),
    clientInfo: z
      .object({
        name: z.string().max(128).optional(),
        version: z.string().max(64).optional(),
      })
      .optional(),
  })
  .passthrough();

export interface HandleMcpRequestOptions {
  readers?: Partial<McpDataReaders>;
  rateLimiter?: BoundedSlidingWindowRateLimiter;
  auditUrlRateLimiter?: BoundedSlidingWindowRateLimiter;
}

export function buildMcpMethodNotAllowedResponse(): NextResponse {
  return jsonRpcErrorResponse(
    405,
    null,
    -32600,
    'Method Not Allowed: /api/mcp is a stateless Streamable HTTP MCP endpoint. Send JSON-RPC 2.0 requests via POST.',
    undefined,
    { Allow: 'POST, OPTIONS' }
  );
}

export function buildMcpCorsPreflightResponse(): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: mcpResponseHeaders(MCP_LATEST_PROTOCOL_VERSION, {
      Allow: 'POST, OPTIONS',
    }),
  });
}

export async function handleMcpHttpPost(
  request: Request,
  options?: HandleMcpRequestOptions
): Promise<NextResponse> {
  try {
    const limiter = options?.rateLimiter ?? mcpRateLimiter;
    const auditLimiter = options?.auditUrlRateLimiter ?? inspectRateLimiter;
    const clientKey = extractClientRateLimitKey(request.headers);

    const rawHeaderVersion = request.headers
      .get('mcp-protocol-version')
      ?.trim();
    if (
      rawHeaderVersion &&
      (rawHeaderVersion.length > 64 || /[\s\p{Cc}]/u.test(rawHeaderVersion))
    ) {
      return jsonRpcErrorResponse(
        400,
        null,
        -32600,
        'Invalid Request: malformed MCP-Protocol-Version header'
      );
    }
    const headerVersionSupported = Boolean(
      rawHeaderVersion &&
      (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(
        rawHeaderVersion
      )
    );
    const activeProtocolVersion = headerVersionSupported
      ? rawHeaderVersion!
      : MCP_LATEST_PROTOCOL_VERSION;

    if (!limiter.allow(clientKey)) {
      return jsonRpcErrorResponse(
        429,
        null,
        -32029,
        `Rate limit exceeded. Maximum ${MCP_RATE_LIMIT_MAX_REQUESTS} MCP requests per minute.`,
        {
          code: 'RATE_LIMIT_EXCEEDED',
          retryAfterSeconds: MCP_RETRY_AFTER_SECONDS,
        },
        { 'Retry-After': String(MCP_RETRY_AFTER_SECONDS) },
        activeProtocolVersion
      );
    }

    if (!isValidJsonContentType(request.headers.get('content-type'))) {
      return jsonRpcErrorResponse(
        415,
        null,
        -32600,
        'Unsupported Media Type: Content-Type must be application/json (UTF-8)',
        undefined,
        undefined,
        activeProtocolVersion
      );
    }

    if (!acceptsJsonResponse(request.headers.get('accept'))) {
      return jsonRpcErrorResponse(
        406,
        null,
        -32600,
        'Not Acceptable: client must accept application/json',
        undefined,
        undefined,
        activeProtocolVersion
      );
    }

    const bodyOutcome = await readBoundedMcpJsonBody(
      request,
      MAX_MCP_BODY_BYTES
    );
    if (bodyOutcome.kind === 'too_large') {
      return jsonRpcErrorResponse(
        413,
        null,
        -32600,
        `Request body exceeds ${MAX_MCP_BODY_BYTES} bytes limit`,
        { code: 'PAYLOAD_TOO_LARGE', maxBytes: MAX_MCP_BODY_BYTES },
        undefined,
        activeProtocolVersion
      );
    }
    if (bodyOutcome.kind === 'invalid_content_length') {
      return jsonRpcErrorResponse(
        400,
        null,
        -32600,
        'Invalid Request: malformed Content-Length header',
        undefined,
        undefined,
        activeProtocolVersion
      );
    }
    if (bodyOutcome.kind === 'parse_error') {
      return jsonRpcErrorResponse(
        400,
        null,
        -32700,
        bodyOutcome.message,
        undefined,
        undefined,
        activeProtocolVersion
      );
    }
    if (bodyOutcome.kind === 'guard_error') {
      return jsonRpcErrorResponse(
        400,
        null,
        bodyOutcome.rpcCode,
        bodyOutcome.message,
        undefined,
        undefined,
        activeProtocolVersion
      );
    }

    const envelope = bodyOutcome.value;
    if (!isPlainRecord(envelope)) {
      return jsonRpcErrorResponse(
        400,
        null,
        -32600,
        'Invalid Request: JSON-RPC 2.0 message must be a JSON object',
        undefined,
        undefined,
        activeProtocolVersion
      );
    }

    const jsonrpcVersion = Object.hasOwn(envelope, 'jsonrpc')
      ? envelope.jsonrpc
      : undefined;
    const rawMethod = Object.hasOwn(envelope, 'method')
      ? envelope.method
      : undefined;
    const hasId = Object.hasOwn(envelope, 'id');
    const rawId = hasId ? envelope.id : undefined;
    const parsedId = hasId
      ? extractValidRpcId(rawId, bodyOutcome.unsafeNumericId)
      : { valid: false, id: null };

    if (
      jsonrpcVersion !== '2.0' ||
      typeof rawMethod !== 'string' ||
      !rawMethod.trim() ||
      rawMethod.length > 128 ||
      /\p{Cc}/u.test(rawMethod)
    ) {
      return jsonRpcErrorResponse(
        400,
        parsedId.valid ? parsedId.id : null,
        -32600,
        'Invalid Request: expected jsonrpc "2.0" and a valid method name',
        undefined,
        undefined,
        activeProtocolVersion
      );
    }

    const method = rawMethod.trim();

    // Enforce supported MCP-Protocol-Version header only on post-initialize calls,
    // allowing newer clients sending MCP-Protocol-Version on initialize to negotiate down.
    if (
      method !== 'initialize' &&
      rawHeaderVersion &&
      !headerVersionSupported
    ) {
      return jsonRpcErrorResponse(
        400,
        parsedId.valid ? parsedId.id : null,
        -32600,
        `Unsupported MCP-Protocol-Version header. Supported versions: ${SUPPORTED_MCP_PROTOCOL_VERSIONS.join(', ')}`
      );
    }

    const hasParams = Object.hasOwn(envelope, 'params');
    const rawParams = hasParams ? envelope.params : undefined;

    // JSON-RPC 2.0 notifications omit `id`.
    if (!hasId) {
      if (
        method === 'notifications/initialized' ||
        method.startsWith('notifications/')
      ) {
        if (rawParams !== undefined && !isPlainRecord(rawParams)) {
          return jsonRpcErrorResponse(
            400,
            null,
            -32602,
            'Invalid params: notification params must be an object when provided',
            undefined,
            undefined,
            activeProtocolVersion
          );
        }
        return new NextResponse(null, {
          status: 202,
          headers: mcpResponseHeaders(activeProtocolVersion),
        });
      }
      return jsonRpcErrorResponse(
        400,
        null,
        -32600,
        'Invalid Request: id is required for JSON-RPC request methods',
        undefined,
        undefined,
        activeProtocolVersion
      );
    }

    if (!parsedId.valid || parsedId.id === null) {
      return jsonRpcErrorResponse(
        400,
        null,
        -32600,
        'Invalid Request: id must be a non-empty string (<= 256 chars) or safe integer',
        undefined,
        undefined,
        activeProtocolVersion
      );
    }

    const requestId = parsedId.id;
    if (rawParams !== undefined && !isPlainRecord(rawParams)) {
      return jsonRpcErrorResponse(
        200,
        requestId,
        -32602,
        'Invalid params: params must be a JSON object when provided',
        undefined,
        undefined,
        activeProtocolVersion
      );
    }

    const customReaders = options?.readers;
    const readers: McpDataReaders = {
      ...DEFAULT_MCP_READERS,
      ...(customReaders ?? {}),
    };
    if (customReaders) {
      if (!customReaders.resolveWatchlistSlug) {
        readers.resolveWatchlistSlug = async () => null;
      }
      if (
        !customReaders.getMasterProductOffersBatch &&
        customReaders.getCachedMasterProductOffers
      ) {
        const singleOfferReader = customReaders.getCachedMasterProductOffers;
        readers.getMasterProductOffersBatch = async (ids) => {
          const entries = await Promise.all(
            ids.map(async (id) => [id, await singleOfferReader(id)] as const)
          );
          return new Map(entries);
        };
      }
      if (!customReaders.getCachedMerchantProfileById) {
        readers.getCachedMerchantProfileById = async () => null;
      }
      if (!customReaders.getCachedCategorySlugById) {
        readers.getCachedCategorySlugById = async () => new Map();
      }
      if (!customReaders.getCategorySlugByIdUncached) {
        readers.getCategorySlugByIdUncached = async () => undefined;
      }
      if (!customReaders.resolvePublishedChainItemBySlug) {
        readers.resolvePublishedChainItemBySlug = async () => null;
      }
      if (!customReaders.getCachedChainBranches) {
        readers.getCachedChainBranches = async () =>
          EMPTY_CHAIN_BRANCHES_PAYLOAD;
      }
      if (!customReaders.getPlaceLocationFacets) {
        readers.getPlaceLocationFacets = async () =>
          EMPTY_PLACE_LOCATION_FACETS;
      }
      if (!customReaders.getCachedItemBySlug) {
        readers.getCachedItemBySlug = async () => null;
      }
      if (!customReaders.getCachedItemRelations) {
        readers.getCachedItemRelations = async () => EMPTY_ITEM_RELATIONS;
      }
      if (!customReaders.getBankItemIdsByType) {
        readers.getBankItemIdsByType = async () => [];
      }
      if (!customReaders.getCachedBankTypeFacets) {
        readers.getCachedBankTypeFacets = async () => [];
      }
    }

    if (method === 'initialize') {
      const parsedInit = InitializeParamsSchema.safeParse(rawParams ?? {});
      if (!parsedInit.success) {
        return jsonRpcErrorResponse(
          200,
          requestId,
          -32602,
          'Invalid params for initialize'
        );
      }
      const requestedVersion = parsedInit.data.protocolVersion;
      const negotiatedVersion =
        requestedVersion &&
        (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(
          requestedVersion
        )
          ? requestedVersion
          : MCP_LATEST_PROTOCOL_VERSION;

      return jsonRpcResultResponse(
        requestId,
        {
          protocolVersion: negotiatedVersion,
          capabilities: {
            tools: {
              listChanged: false,
            },
          },
          serverInfo: MCP_SERVER_INFO,
          instructions: MCP_SERVER_INSTRUCTIONS,
        },
        negotiatedVersion
      );
    }

    if (method === 'notifications/initialized') {
      return jsonRpcResultResponse(requestId, {}, activeProtocolVersion);
    }

    if (method === 'ping') {
      return jsonRpcResultResponse(requestId, {}, activeProtocolVersion);
    }

    if (method === 'tools/list') {
      if (
        rawParams &&
        Object.hasOwn(rawParams, 'cursor') &&
        rawParams.cursor != null
      ) {
        return jsonRpcErrorResponse(
          200,
          requestId,
          -32602,
          'Invalid params: unknown pagination cursor',
          undefined,
          undefined,
          activeProtocolVersion
        );
      }
      return jsonRpcResultResponse(
        requestId,
        {
          tools: MCP_TOOL_DEFINITIONS,
        },
        activeProtocolVersion
      );
    }

    if (method === 'tools/call') {
      if (!rawParams) {
        return jsonRpcErrorResponse(
          200,
          requestId,
          -32602,
          'Invalid params: tools/call requires params object with tool name',
          undefined,
          undefined,
          activeProtocolVersion
        );
      }
      const toolName = Object.hasOwn(rawParams, 'name')
        ? rawParams.name
        : undefined;
      const rawToolArgs = Object.hasOwn(rawParams, 'arguments')
        ? rawParams.arguments
        : {};
      if (typeof toolName !== 'string' || !toolName.trim()) {
        return jsonRpcErrorResponse(
          200,
          requestId,
          -32602,
          'Invalid params: tool name must be a non-empty string',
          undefined,
          undefined,
          activeProtocolVersion
        );
      }
      if (rawToolArgs !== undefined && !isPlainRecord(rawToolArgs)) {
        return jsonRpcErrorResponse(
          200,
          requestId,
          -32602,
          'Invalid params: tool arguments must be a JSON object',
          undefined,
          undefined,
          activeProtocolVersion
        );
      }
      const safeToolArgs = rawToolArgs ?? {};

      try {
        switch (toolName) {
          case 'search_verified_catalog': {
            const parsed =
              SearchVerifiedCatalogInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            const result = await executeSearchVerifiedCatalog(
              parsed.data,
              readers
            );
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          case 'get_22_store_offers_and_price_truth': {
            const parsed =
              GetStoreOffersAndPriceTruthInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            const result = await executeGetStoreOffersAndPriceTruth(
              parsed.data,
              readers
            );
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          case 'compare_devices_by_use_case': {
            const parsed =
              CompareDevicesByUseCaseInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            const result = await executeCompareDevicesByUseCase(
              parsed.data,
              readers
            );
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          case 'audit_listing_url': {
            const parsed = AuditListingUrlInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            if (!auditLimiter.allow(clientKey)) {
              return jsonRpcErrorResponse(
                429,
                requestId,
                -32029,
                'Rate limit exceeded. Maximum 30 listing URL audits per minute.',
                {
                  code: 'RATE_LIMIT_EXCEEDED',
                  retryAfterSeconds: MCP_RETRY_AFTER_SECONDS,
                },
                { 'Retry-After': String(MCP_RETRY_AFTER_SECONDS) },
                activeProtocolVersion
              );
            }
            const result = await executeAuditListingUrl(parsed.data, readers);
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          case 'get_genuine_deals': {
            const parsed = GetGenuineDealsInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            const result = await executeGetGenuineDeals(parsed.data, readers);
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          case 'optimize_combo_cart': {
            const parsed = OptimizeComboCartInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            const result = await executeOptimizeComboCart(parsed.data, readers);
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          case 'calculate_effective_price': {
            const parsed =
              CalculateEffectivePriceInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            const result = await executeCalculateEffectivePrice(
              parsed.data,
              readers
            );
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          case 'get_chain_branches': {
            const parsed = GetChainBranchesInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            const result = await executeGetChainBranches(parsed.data, readers);
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          case 'get_place_location_facets': {
            const parsed =
              GetPlaceLocationFacetsInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            const result = await executeGetPlaceLocationFacets(
              parsed.data,
              readers
            );
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          case 'get_item_relations': {
            const parsed = GetItemRelationsInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            const result = await executeGetItemRelations(parsed.data, readers);
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          case 'get_bank_type_facets': {
            const parsed = GetBankTypeFacetsInputSchema.safeParse(safeToolArgs);
            if (!parsed.success) {
              return jsonRpcErrorResponse(
                200,
                requestId,
                -32602,
                formatZodIssuesForMcp(parsed.error.issues),
                undefined,
                undefined,
                activeProtocolVersion
              );
            }
            const result = await executeGetBankTypeFacets(readers);
            return jsonRpcResultResponse(
              requestId,
              result as unknown as Record<string, unknown>,
              activeProtocolVersion
            );
          }

          default:
            return jsonRpcErrorResponse(
              200,
              requestId,
              -32602,
              `Unknown MCP tool: ${sanitizeMcpPublicText(toolName, 80)}`,
              undefined,
              undefined,
              activeProtocolVersion
            );
        }
      } catch {
        const snapshotAt = (readers.nowIso ?? DEFAULT_MCP_READERS.nowIso!)();
        const safeErrorResult = buildToolCallResult(
          {
            ok: false,
            error:
              'Temporary service error while reading verified catalog data. Please retry shortly.',
            canonical_citation_url: CANONICAL_RATE_ORIGIN,
            observed_at: snapshotAt,
          },
          true
        );
        return jsonRpcResultResponse(
          requestId,
          safeErrorResult as unknown as Record<string, unknown>,
          activeProtocolVersion
        );
      }
    }

    return jsonRpcErrorResponse(
      200,
      requestId,
      -32601,
      `Method not found: ${sanitizeMcpPublicText(method, 80)}`,
      undefined,
      undefined,
      activeProtocolVersion
    );
  } catch {
    return jsonRpcErrorResponse(500, null, -32603, 'Internal MCP server error');
  }
}

export function buildRateWellKnownMcpDescriptor(): Record<string, unknown> {
  return {
    mcpVersion: MCP_LATEST_PROTOCOL_VERSION,
    supportedProtocolVersions: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
    name: 'io.github.dos/rate-vn',
    serverInfo: MCP_SERVER_INFO,
    description: `Stateless read-only Streamable HTTP Model Context Protocol (MCP) server for Rate.vn: verified prices across 22 Vietnamese retail platforms and 38 categories (tech, appliances, services, retail, places, monitors, cameras, VPS hosting, Real Estate places and organizations, brand chains, bank organizations, bank branch places, hosting/telecom provider organizations, and healthcare/education places), category-scoped specs (full 10 groups on smartphones/tablets/laptops, fewer on smartwatches/earbuds/tvs/appliances/monitors/cameras, availability + regulatory on Wave E2/E3/E4/E5/E6 services, Real Estate, chains, banks, bank branches, hosting providers, telecom providers, hospitals/clinics, and schools), historical fake-discount audits, DOSafe scam risk, 6-axis Review Trust Model v2 scores, multi-store combo cart optimization, and VN/A effective price estimation. ${MCP_EMPTY_CATEGORY_BEHAVIOR_TEXT}`,
    transport: 'streamable-http',
    url: `${CANONICAL_RATE_ORIGIN}/api/mcp`,
    endpoints: {
      mcp: `${CANONICAL_RATE_ORIGIN}/api/mcp`,
      transport: 'streamable-http',
    },
    remotes: [
      {
        type: 'streamable-http',
        transport: 'streamable-http',
        url: `${CANONICAL_RATE_ORIGIN}/api/mcp`,
      },
    ],
    documentationUrl: `${CANONICAL_RATE_ORIGIN}/developers#mcp`,
    llmsTxtUrl: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
    openApiUrl: `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
    repositoryUrl: 'https://github.com/DOS/Rate',
    authentication: {
      type: 'none',
      readOnly: true,
      rateLimit: {
        requestsPerMinute: MCP_RATE_LIMIT_MAX_REQUESTS,
        inspectRequestsPerMinute: 30,
        maxBodyBytes: MAX_MCP_BODY_BYTES,
        maxItemsPerCall: MAX_MCP_RESULT_ITEMS,
      },
    },
    citationPolicy: {
      requireCanonicalCitationUrl: true,
      requireFreshnessTimestamp: true,
      canonicalOrigin: CANONICAL_RATE_ORIGIN,
    },
    capabilities: {
      tools: {
        listChanged: false,
      },
    },
    tools: MCP_TOOL_DEFINITIONS.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      readOnly: true,
    })),
  };
}

export function buildRateApiCatalogLinkset(): {
  linkset: Array<{
    anchor: string;
    'service-desc'?: Array<{ href: string; type: string }>;
    'service-doc'?: Array<{ href: string; type: string }>;
    status?: Array<{ href: string; type: string }>;
    describedby?: Array<{ href: string; type: string }>;
  }>;
} {
  return {
    linkset: [
      {
        anchor: `${CANONICAL_RATE_ORIGIN}/api/v1/rate`,
        'service-desc': [
          {
            href: `${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
            type: 'application/openapi+json',
          },
        ],
        'service-doc': [
          {
            href: `${CANONICAL_RATE_ORIGIN}/developers`,
            type: 'text/html',
          },
        ],
        status: [
          {
            href: `${CANONICAL_RATE_ORIGIN}/api/health`,
            type: 'application/json',
          },
        ],
        describedby: [
          {
            href: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
            type: 'text/plain',
          },
          {
            href: `${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
            type: 'text/plain',
          },
        ],
      },
      {
        anchor: `${CANONICAL_RATE_ORIGIN}/api/mcp`,
        'service-desc': [
          {
            href: `${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
            type: 'application/json',
          },
        ],
        'service-doc': [
          {
            href: `${CANONICAL_RATE_ORIGIN}/llms.txt`,
            type: 'text/plain',
          },
        ],
      },
    ],
  };
}

export function buildRateLlmsTxt(): string {
  return [
    '# Rate.vn - Verified Price Truth & 6-Axis Review Trust Platform',
    '',
    '> Rate.vn is an open-core Vietnamese consumer comparison and anti-fake-discount platform covering 22 retail platforms across 38 categories (5 tech, 5 Wave E1 appliances, 2 Wave E2 services, 3 Wave E3 retail, 4 Wave E4 places, 4 Wave E5 places, 1 Wave E5 service, 2 Wave E6 hardware, 1 Wave E6 service, 1 Real Estate place, 3 Real Estate organizations, 1 chain organization, 1 bank organization, 1 bank branch place, 2 service provider organizations, 2 healthcare and education places), backed by category-scoped specification templates (full 10 groups on smartphones/tablets/laptops, fewer on smartwatches/earbuds/tvs/appliances/monitors/cameras, `availability` + `regulatory` on Wave E2/E3/E4/E5/E6 services, Real Estate, chains, banks, bank branches, hosting providers, telecom providers, hospitals/clinics, and schools), historical price medians, DOSafe scam risk intelligence, and the 6-axis Review Trust Model v2.',
    '',
    '## Model Context Protocol (MCP) Server',
    '',
    `- Server Version: \`${MCP_SERVER_INFO.version}\``,
    '- Endpoint (`POST` JSON-RPC 2.0, stateless Streamable HTTP): https://rate.vn/api/mcp',
    '- Discovery Descriptor: https://rate.vn/.well-known/mcp.json',
    '- Supported MCP Protocol Versions: `2025-06-18`, `2025-03-26`, `2024-11-05`',
    '- Access & Limits: Public read-only, no API key required, `Content-Type: application/json`, body `<= 16384` bytes, up to `10` items per tool call, per-IP sliding-window rate limiting (`429` with `Retry-After`).',
    '- Mandatory Citation Rule: Every tool item includes `canonical_citation_url` (`https://rate.vn/...`) and freshness timestamps (`observed_at` / `price_observed_at`). AI agents MUST link `canonical_citation_url` and state when the price was observed.',
    '',
    '### Read-Only MCP Tools (`POST /api/mcp`)',
    '',
    'The 9 product-bearing tools (`search_verified_catalog`, `get_22_store_offers_and_price_truth`, `compare_devices_by_use_case`, `audit_listing_url`, `get_genuine_deals`, `optimize_combo_cart`, `calculate_effective_price`, `get_chain_branches`, `get_item_relations`) accept optional `locale` (`vi`, `en`, `cs`; defaults to `vi`) and return an additive canonical `display_name` while keeping raw `name` unchanged.',
    '',
    '1. `search_verified_catalog`: Search normalized products and items across all 38 category slugs (see "38 Canonical Categories" below) with brand, price floor/ceiling (VND, or PCT rates for `bank-savings`), place location (`province`, `district`), chain `sector`, `bankType`, and rating sort (`limit <= 10`). Excludes sold-out and implausibly low bait-price listings. A category with no published items yet returns empty results.',
    '2. `get_22_store_offers_and_price_truth`: Fetch verified in-stock offers across all 22 Vietnamese retail platforms, historical floor/median price truth, Deal Radar fake-sale flags, Bayesian rating (`k = 3`, prior `4.2`), and 6-axis Review Trust Model v2 summary for a product slug (`limit <= 10`).',
    '3. `compare_devices_by_use_case`: Compare 2 to 4 same-category product slugs side-by-side across category-scoped specs (full 10 groups on smartphones/tablets/laptops, fewer on smartwatches/earbuds/tvs/appliances/monitors/cameras, `availability` + `regulatory` on Wave E2/E3/E4/E5/E6 services, Real Estate, `chains`, `banks`, `bank-branches`, `hosting-providers`, and `telecom-providers`), verified floor prices, and category JReviews criteria (up to 5 on tech: `screen`, `performance`, `camera`, `battery`, `value` with `earbuds` omitting `screen`; `screen` + `value` on `tvs`; `screen` + `performance` + `value` on `monitors`; `performance` + `camera` + `battery` + `value` on `cameras`; `performance` + `value` on `vps-hosting`; `value` only on other Wave E1-E5 categories, where the `value` slot maps to `price` on `bank-savings`, `internet-telecom`, `restaurants`, `cafes`, `dental-clinics`, `spas-aesthetics`, `credit-cards`, and `vps-hosting`), plus full v7/v8 `category_criteria_scores_5` and `directory` metadata with optional `persona` or custom `weights` acting across category criteria. Returns its insufficient-products error (`ok: false`, `isError: true`) when fewer than two requested slugs resolve.',
    '4. `audit_listing_url`: Inspect a marketplace product URL across the 22 supported Vietnamese stores and return catalog match, 5-level fake-discount verdict, accessory gatekeeper status, and DOSafe + AI review seller risk scores.',
    '5. `get_genuine_deals`: List verified below-median and cross-platform floor deals (`limit <= 10`, optional category/platform/budget filter) with fake strikethrough markups and high-risk sellers filtered out. Deal Radar covers the 19 non-place, non-organization categories and always returns no deals (empty results) for Wave E4, Wave E5, and Real Estate, chain, bank, service provider, healthcare, or education places or organizations (`restaurants`, `cafes`, `hotels`, `homestays`, `dental-clinics`, `gyms-fitness`, `spas-aesthetics`, `english-centers`, `real-estate-projects`, `real-estate-developers`, `real-estate-contractors`, `property-management`, `chains`, `banks`, `bank-branches`, `hosting-providers`, `telecom-providers`, `hospitals-clinics`, `schools`) or any category with no published items yet.',
    '6. `optimize_combo_cart`: Solve exact single-store (Plan A) and bounded multi-store (Plan B, `maxStores` 1..5) combo cart plans across 2 to 5 product or Item slugs, filtering unavailable/bait offers, enforcing retired-variant size selection safety, and auditing merchant-wide `verified_safe` trust badges (`audit_scope`: `merchant_wide` vs `cart_only_unverified`).',
    '7. `calculate_effective_price`: Estimate net cash payable, monthly installment payments, and store trade-in vs self-resale delta after vouchers and card fees on both the cheapest plausible offer (`origin`, `seller_channel`) and the Official VN/A offer (marked `is_reference_estimate: true`).',
    '8. `get_chain_branches`: Resolve a published brand chain or bank organization by `slug` (`chains` or `banks`) and list paginated Place branches (`limit` 1..50 default 20, `offset` 0..500) with optional `province`/`district` filters, `sort` (`rating_desc` | `name_asc`), 5-star normalized display ratings, province/district counts, and canonical branch URLs.',
    '9. `get_place_location_facets`: Return Vietnam `province` and `district` item counts for any of the 12 Place categories (`restaurants`, `cafes`, `hotels`, `homestays`, `dental-clinics`, `gyms-fitness`, `spas-aesthetics`, `english-centers`, `real-estate-projects`, `bank-branches`, `hospitals-clinics`, `schools`), with optional `province` filtering.',
    '10. `get_item_relations`: Resolve a published Item or catalog slug and return outgoing and incoming `item_relations` (`part_of_chain`, `developed_by`, `built_by`, `managed_by`, `issued_by`, `made_by`, `provided_by`) with localized relation labels, 5-star normalized ratings, reverse stats, and canonical item URLs.',
    '11. `get_bank_type_facets`: Return canonical `bank_type` classification counts (`state_owned`, `joint_stock`, `foreign`, `digital_bank`) with localized English and Vietnamese labels for published bank organizations on Rate.vn.',
    '',
    '## 22 Tracked Vietnamese Retail Platforms',
    '',
    '- Marketplaces: `shopee`, `lazada`, `tiki`, `tiktok`',
    '- Authorized Tech & Electronics Chains: `cellphones`, `tgdd`, `dienmayxanh`, `topzone`, `fptshop`, `hoangha`, `didongviet`, `phongvu`, `gearvn`, `nguyenkim`, `shopdunk`, `hacom`, `clickbuy`, `viettelstore`, `pico`, `mediamart`, `memoryzone`, `anphatpc`',
    '',
    '## Methodology & Data Integrity',
    '',
    '- **38 Canonical Categories** (for category-filtered tools `search_verified_catalog` and `get_genuine_deals`, a category with no published items yet returns empty results; `compare_devices_by_use_case` returns its insufficient-products error `ok: false` / `isError: true` when fewer than two requested slugs resolve; Deal Radar / `get_genuine_deals` covers the 19 non-place, non-organization categories and always returns empty for Wave E4, Wave E5, and Real Estate, chain, bank, service provider, healthcare, or education places or organizations):',
    ...MCP_SUPPORTED_CATEGORY_GROUPS.map(
      (group) =>
        `  - ${group.label} (${group.slugs.length}): ${group.slugs
          .map((slug) => `[\`${slug}\`](https://rate.vn/${slug})`)
          .join(', ')}`
    ),
    '- **Category-Scoped Specification Schema (`specifications` JSON keys)**: Category-scoped spec groups (`availability`, `design`, `display`, `hardware`, `battery`, `camera` with per-lens split, `connectivity`, `cellular`, `multimedia`, `regulatory`) on `smartphones`, `tablets`, and `laptops`; fewer groups on `smartwatches`, `earbuds`, `tvs`, appliances, `monitors`, and `cameras`; `availability` + `regulatory` only on Wave E2/E3/E4/E5/E6 services (`vps-hosting`), Real Estate, `chains`, `banks`, `bank-branches`, `hosting-providers`, `telecom-providers`, `hospitals-clinics`, and `schools`.',
    '- **Price Truth & Anti-Fake-Sale Engine**: Compares live selling prices against recorded historical medians rather than seller-declared strikethrough prices; excludes sold-out/discontinued offers and implausibly low bait/accessory listings from market floors.',
    '- **6-Axis Review Trust Model v2 & Bayesian Rating**: Evaluates `authenticity`, `independence`, `depth`, `reviewer`, `context`, and `community` axes to filter coin-farming spam, duplicate paid seeding, competitor sabotage, and review bombing (`weight = 0`), then computes helpfulness-weighted Bayesian ratings (`k = 3`, prior `4.2`) alongside DOSafe seller scam risk.',
    '',
    '## REST API v1 & Developer Documentation',
    '',
    '- Localized Display Names (`?locale=vi|en|cs`): Product-bearing and chain REST API v1 endpoints accept optional `locale` (`vi`, `en`, `cs`; defaults to `vi`) and return additive canonical `display_name` while keeping raw `name` unchanged; `/stats` (`recentReviewsSample`) and `/merchants/{id}` (`recent_reviews`) also return additive localized `product_display_name` while keeping raw `productTitle` and `product_title` unchanged.',
    '- [Developer Portal & Interactive Playground](https://rate.vn/developers): Live REST API v1 playground, category-scoped spec schema docs, and MCP quick-connect snippets.',
    '- [OpenAPI 3.1.0 Specification](https://rate.vn/api/v1/rate/openapi.json): Full machine-readable specification for `/api/v1/rate/*` endpoints (`/products`, `/products/{slug}`, `/item-size/{slug}`, `/chains/{slug}/branches`, `/compare`, `/versus`, `/combo-cart`, `/deals`, `/inspect`, `/lookup`, `/watchlist`, `/extension/lookup`, `/leaderboard`, `/merchants`, `/merchants/{id}`, `/stats`), including optional `?locale=vi|en|cs` for additive canonical `display_name` on product and chain endpoints and `product_display_name` on `/stats` (`recentReviewsSample`) and `/merchants/{id}` (`recent_reviews`) while keeping raw `name`, `productTitle`, and `product_title` unchanged.',
    '- [Chain Branches API](https://rate.vn/api/v1/rate/chains/highlands-coffee/branches): Paginated, province/district-filterable published Place branches for a published Chain Brand or Bank Item (`GET /api/v1/rate/chains/{slug}/branches`), with optional `?locale=vi|en|cs` returning additive `display_name` on `chain` and `data.branches[]` while keeping raw `name` unchanged.',
    '- [Combo Cart Optimizer API](https://rate.vn/api/v1/rate/combo-cart): Solve single-store and bounded multi-store cart splits across 2 to 5 slugs with live merchant-wide `verified_safe` trust badges (`GET /api/v1/rate/combo-cart`).',
    '- [Truth Card OG Image API](https://rate.vn/api/v1/rate/og): Render verified PNG social/OG truth cards for products (`type=product`), head-to-head versus (`type=versus`), deal radar (`type=deals`), and Combo Cart Optimizer (`type=combo` with `items`), with optional `?locale=vi|en|cs`, via `GET /api/v1/rate/og`.',
    '- [Deal Hub](https://rate.vn/deals): Cross-platform genuine deals and inflated list-price warnings.',
    '- [URL & Fake-Discount Inspector](https://rate.vn/inspect): Verify any listing URL across the 22 supported Vietnamese stores.',
    '- [Category Leaderboard](https://rate.vn/leaderboard): JReviews dual-rating rankings across all 38 categories (category filters with no published items yet show empty rankings).',
    '- [Open-Core Source Repository](https://github.com/DOS/Rate): Public normalization, scoring, and API verification code.',
    '',
    '## AI Discovery & Markdown Content Negotiation',
    '',
    '- [Full AI Knowledge Digest (/llms-full.txt)](https://rate.vn/llms-full.txt): Comprehensive Markdown reference covering all 11 MCP tools, 38 categories, strict 5-star rating policy, 6-axis Review Trust Model v2, Price Truth engine, REST API v1, and Markdown content negotiation.',
    '- [RFC 9727 API Catalog](https://rate.vn/.well-known/api-catalog): Machine-readable JSON linkset (`application/linkset+json`) linking OpenAPI, developer docs, health status, MCP descriptor, `/llms.txt`, and `/llms-full.txt`.',
    '- [XML Sitemap](https://rate.vn/sitemap.xml): Canonical URLs and last-modified timestamps for published items, categories, and merchants.',
    '- Markdown Content Negotiation (`Accept: text/markdown` & `GET /api/v1/rate/markdown`): Request `Accept: text/markdown` on `/`, `/deals`, `/inspect`, `/leaderboard`, `/merchants`, `/merchants/{slug}`, `/compare`, `/compare/{versus}`, `/developers`, `/faq`, `/about-us`, `/privacy-policy`, `/contact-us`, `/{category}`, or `/{category}/{slug}` (or query `GET https://rate.vn/api/v1/rate/markdown?path=/&locale=vi|en|cs`) for token-efficient Markdown views with canonical URLs, `Observed At` timestamps, VND pricing, and 5-star ratings.',
    '',
  ].join('\n');
}

export function buildRateLlmsFullTxt(): string {
  const categoryLinks = MCP_SUPPORTED_CATEGORY_GROUPS.map(
    (group) =>
      `- **${group.label} (${group.slugs.length})**: ${group.slugs
        .map((slug) => `[\`${slug}\`](${CANONICAL_RATE_ORIGIN}/${slug})`)
        .join(', ')}`
  );

  const toolDetails = MCP_TOOL_DEFINITIONS.map(
    (tool, index) =>
      `${index + 1}. \`${tool.name}\` - ${tool.title}: ${tool.description}`
  );

  return [
    '# Rate.vn - Complete AI Knowledge Digest (llms-full.txt)',
    '',
    `> Canonical Origin: ${CANONICAL_RATE_ORIGIN} | Repository: https://github.com/DOS/Rate | MCP Server: ${MCP_SERVER_INFO.name} v${MCP_SERVER_INFO.version}`,
    '',
    '## 1. Platform Overview',
    '',
    `Rate.vn is an open-core Vietnamese consumer intelligence, verified price comparison, and anti-fake-discount platform covering 22 retail platforms across ${MCP_SUPPORTED_CATEGORY_COUNT} canonical categories (tech hardware, home appliances, financial & telecom services, retail, local places, real estate, brand chains, banks, and service provider organizations).`,
    '',
    '## 2. Strict 5-Star Rating Scale Policy',
    '',
    '- Every user-facing, Markdown, OG truth card, and AI-cited score on Rate.vn MUST use the 5-star scale formatted as `★ X.X/5` (for example `★ 4.8/5`).',
    '- Expert and lab evaluations are normalized to the same 5-star scale when displayed to users (`★ 4.6/5`), clearly labeled as Expert Rating alongside the Buyer Rating.',
    '- Never invent or display unscaled bare numbers for user-facing ratings; always preserve the `★ X.X/5` 5-star presentation.',
    '',
    '## 3. 6-Axis Review Trust Model v2 & Bayesian Rating',
    '',
    '- Every buyer review is evaluated across 6 independent trust axes before entering product ratings:',
    '  1. `authenticity`: Detects copy-paste seeding, fabricated praise, competitor sabotage, and review bombing.',
    '  2. `independence`: Distinguishes organic purchases from affiliate, incentivized, sponsored, or undisclosed paid reviews.',
    '  3. `depth`: Measures concrete product experience, specific hardware/service aspects, and usage duration.',
    '  4. `reviewer`: Weighs account history, verified purchase signals, and cross-merchant behavior.',
    '  5. `context`: Checks variant alignment, delivery vs product routing (seller shipping complaints route to merchant trust rather than product rating), and temporal bursts.',
    '  6. `community`: Incorporates helpfulness votes and community report signals.',
    '- Noise Filtering (`weight = 0`): Coin-farming filler spam, duplicate paid seeding, competitor sabotage, and review bombing receive zero weight and are excluded from product scores while counted transparently in `filtered_noise_review_count`.',
    '- Bayesian Smoothing: Weighted authentic buyer reviews are smoothed using `k = 3` and prior mean `4.2` stars (`rating_score`), rounded once to 1 decimal place for display (`displayedScore5`).',
    '- DOSafe Scam Risk: Storefronts are evaluated independently for scam/counterfeit risk (`dosafe_risk_score`) and AI review manipulation risk (`review_risk_score`); stores without analyzed evidence report `null` rather than guessing `0`.',
    '',
    '## 4. Price Truth & Fake-Discount Engine',
    '',
    '- Seller-declared strikethrough "original" prices are never trusted as ground truth.',
    '- Live selling prices are audited against recorded historical medians (`historical_median_price`) and all-time lows (`lowestEverPrice`) across the 22 tracked Vietnamese platforms.',
    '- Accessory Bait Gatekeeper & Stock Filtering: Sold-out/discontinued offers and implausibly low bait listings (e.g., phone cases or cables attached to flagship phone clusters) are automatically excluded from market floor calculations.',
    '- Deal Radar classifies live offers into 5 transparent verdicts (`genuine_all_time_low`, `genuine_deal`, `best_market_deal`, `fair_market_price`, `fake_discount_trap`) across the 19 non-place, non-organization retail/service categories.',
    '',
    `## 5. Model Context Protocol (MCP) Server - All ${MCP_TOOL_DEFINITIONS.length} Tools`,
    '',
    `- Endpoint: \`POST ${CANONICAL_RATE_ORIGIN}/api/mcp\` (stateless Streamable HTTP, JSON-RPC 2.0)`,
    `- Descriptor: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
    `- Supported Protocol Versions: ${SUPPORTED_MCP_PROTOCOL_VERSIONS.map((v) => `\`${v}\``).join(', ')}`,
    `- Limits: Public read-only, no API key required, body <= ${MAX_MCP_BODY_BYTES} bytes, max ${MAX_MCP_RESULT_ITEMS} items per call, ${MCP_RATE_LIMIT_MAX_REQUESTS} req/min per IP.`,
    '- Localization: The 9 product-bearing tools accept optional `locale` (`vi`, `en`, `cs`; defaults to `vi`) and add localized `display_name` while preserving raw `name`.',
    '',
    ...toolDetails,
    '',
    '## 6. REST API v1 Endpoints & Localization (`?locale=vi|en|cs`)',
    '',
    `- OpenAPI 3.1.0 Spec: ${CANONICAL_RATE_ORIGIN}/api/v1/rate/openapi.json`,
    `- Developer Portal: ${CANONICAL_RATE_ORIGIN}/developers`,
    `- RFC 9727 API Catalog: ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
    `- Health Status: ${CANONICAL_RATE_ORIGIN}/api/health`,
    '- Core Read Endpoints (`GET`, public CORS `*`, `?locale=vi|en|cs` supported on product, deal, leaderboard, compare, versus, combo-cart, chain, merchant, stats, og, and markdown endpoints):',
    '  - `/api/v1/rate/products` and `/api/v1/rate/products/{slug}`',
    '  - `/api/v1/rate/item-size/{slug}`',
    '  - `/api/v1/rate/chains/{slug}/branches`',
    '  - `/api/v1/rate/compare` and `/api/v1/rate/versus`',
    '  - `/api/v1/rate/combo-cart`',
    '  - `/api/v1/rate/deals`',
    '  - `/api/v1/rate/leaderboard`',
    '  - `/api/v1/rate/merchants`, `/api/v1/rate/merchants/directory`, and `/api/v1/rate/merchants/{id}`',
    '  - `/api/v1/rate/inspect` and `/api/v1/rate/lookup`',
    '  - `/api/v1/rate/stats`',
    '  - `/api/v1/rate/og` (`type=product|versus|deals|combo`)',
    '  - `/api/v1/rate/markdown` (`?path=<route>&locale=vi|en|cs`)',
    '',
    '## 7. Markdown Content Negotiation (`Accept: text/markdown`)',
    '',
    '- AI agents and HTTP clients can request clean, token-efficient Markdown directly from public Rate.vn URLs by sending `Accept: text/markdown` (with quality strictly higher than `text/html`).',
    '- Supported negotiable routes:',
    '  - `/` (platform summary, category counts, top genuine deals)',
    '  - `/deals` (Cross-Platform Deal Radar genuine deals and fake-sale traps)',
    '  - `/inspect` (URL & fake-discount inspection guide, REST `/api/v1/rate/inspect`, and MCP `audit_listing_url` entrypoints)',
    '  - `/leaderboard` (5-star category rankings; optional `?cat=<category>&criterion=<criterion>`)',
    '  - `/merchants` and `/merchants/{slug}` (merchant trust profiles, risk scores, active listings)',
    '  - `/compare` and `/compare/{versus}` (comparison hub with REST/MCP discovery and head-to-head 1v1 comparison with 5-star scores)',
    '  - `/developers`, `/faq`, `/about-us`, `/privacy-policy`, and `/contact-us` (API docs, methodology FAQ, mission, privacy policy, and reporting/contact)',
    '  - `/{category}` and `/{category}/{slug}` (category listings and product price truth + 6-axis review summary)',
    `- Direct endpoint: \`GET ${CANONICAL_RATE_ORIGIN}/api/v1/rate/markdown?path=/smartphones/apple-iphone-16-pro-max-256gb&locale=en\``,
    '- Response headers: `Content-Type: text/markdown; charset=utf-8`, `Vary: Accept, Accept-Language`, `Content-Signal: ai-train=yes, search=yes, ai-input=yes`, `X-Markdown-Tokens` (direct `/api/v1/rate/markdown` requests also emit `X-Robots-Tag: noindex`).',
    '',
    `## 8. All ${MCP_SUPPORTED_CATEGORY_COUNT} Canonical Categories`,
    '',
    ...categoryLinks,
    '',
    '## 9. Tracked Platforms (22)',
    '',
    '- Marketplaces (4): `shopee`, `lazada`, `tiki`, `tiktok`',
    '- Authorized Tech & Electronics Chains (18): `cellphones`, `tgdd`, `dienmayxanh`, `topzone`, `fptshop`, `hoangha`, `didongviet`, `phongvu`, `gearvn`, `nguyenkim`, `shopdunk`, `hacom`, `clickbuy`, `viettelstore`, `pico`, `mediamart`, `memoryzone`, `anphatpc`',
    '',
    '## 10. Discovery Index & Citation Rules',
    '',
    `- Sitemap: ${CANONICAL_RATE_ORIGIN}/sitemap.xml`,
    `- API Catalog (RFC 9727): ${CANONICAL_RATE_ORIGIN}/.well-known/api-catalog`,
    `- MCP Well-Known Descriptor: ${CANONICAL_RATE_ORIGIN}/.well-known/mcp.json`,
    `- Concise AI Guide: ${CANONICAL_RATE_ORIGIN}/llms.txt`,
    `- Full AI Digest: ${CANONICAL_RATE_ORIGIN}/llms-full.txt`,
    '- Mandatory Citation Rules:',
    '  - Always link `canonical_citation_url` (`https://rate.vn/...`) when citing prices, ratings, comparisons, or store trust.',
    '  - Always include the freshness timestamp (`observed_at` / `price_observed_at`) when quoting live prices or deal verdicts.',
    '  - Format prices in VND (or `%/yr` / `%/năm` for `bank-savings`) and format every rating on the 5-star scale (`★ X.X/5`).',
    '  - Mark `calculate_effective_price` figures as reference estimates (`is_reference_estimate: true`), not binding retailer quotes.',
    '',
  ].join('\n');
}
