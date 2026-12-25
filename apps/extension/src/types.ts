export const CANONICAL_CATEGORY_SLUGS = [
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
] as const;

export type CanonicalCategorySlug = (typeof CANONICAL_CATEGORY_SLUGS)[number];

export type ExtensionEntityType =
  'product' | 'service' | 'place' | 'organization';

export type ExtensionPriceCurrency = 'VND' | 'PCT';

export const ORGANIZATION_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'hosting-providers',
  'telecom-providers',
] as const;

export const PLACE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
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
] as const;

export const STORAGE_VARIANT_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  ['smartphones', 'tablets', 'laptops', 'smartwatches'] as const;

export const SERVICE_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] = [
  'bank-savings',
  'internet-telecom',
  'credit-cards',
  'vps-hosting',
] as const;

export type SupportedEcommercePlatform =
  | 'shopee'
  | 'lazada'
  | 'tiki'
  | 'tiktok'
  | 'cellphones'
  | 'tgdd'
  | 'dienmayxanh'
  | 'topzone'
  | 'fptshop'
  | 'hoangha'
  | 'didongviet'
  | 'phongvu'
  | 'gearvn'
  | 'nguyenkim'
  | 'shopdunk'
  | 'hacom'
  | 'clickbuy'
  | 'viettelstore'
  | 'pico'
  | 'mediamart'
  | 'memoryzone'
  | 'anphatpc';

export type ExtensionPriceVerdict =
  | 'genuine_deal'
  | 'fair_market_price'
  | 'above_market'
  | 'inflated_fake_sale'
  | 'insufficient_data'
  | 'accessory_skip';

export type ExtensionMatchStatus =
  | 'exact_listing'
  | 'canonical_model'
  | 'ambiguous_variant'
  | 'accessory_skip'
  | 'not_found';

export interface ExtensionVariantCandidate {
  storageGb: number | null;
  label: string;
  slug: string;
  minPrice: number;
  maxPrice: number;
}

export interface ExtensionPriceAssessment {
  verdict: ExtensionPriceVerdict;
  /** Vietnamese text from the server; shown when `messageKey` is unknown. */
  badgeLabel: string;
  explanation: string;
  /**
   * Names the verdict text so the extension shows it in its own language
   * (DOS/Rate#1326); absent from older servers.
   */
  messageKey?: string;
  /** The values that text interpolates: numbers, or `keyword` as text. */
  messageParams?: Record<string, number | string>;
  currency?: ExtensionPriceCurrency;
  observedPrice: number | null;
  observedOriginalPrice: number | null;
  claimedDiscountPct: number;
  vsMarketMedianPct: number | null;
  marketMinPrice: number | null;
  marketMedianPrice: number | null;
  marketMaxPrice: number | null;
  historicalMinPrice: number | null;
  historicalMaxPrice: number | null;
  cheaperOfferCount: number;
  maxSavingsAmount: number;
  /**
   * Set with `insufficient_data` when the page's price is far below every
   * other store (DOS/Rate#797): a warning, never "OK" (DOS/Rate#1298).
   */
  implausiblyLow?: boolean;
}

export interface ExtensionMerchantPricingRisk {
  score: number;
  reason_codes: string[];
  fake_sale_ratio_pct: number | null;
  bait_price_ratio_pct: number | null;
  seo_bait_oos_ratio_pct: number | null;
}

export interface ExtensionOfferItem {
  id: string;
  platform: string;
  title: string;
  currency?: ExtensionPriceCurrency | string | null;
  price_current: number;
  price_original: number | null;
  rating_star: number;
  rating_count: number;
  historical_sold: number;
  url: string;
  /**
   * A sold-out or discontinued listing keeps its last price
   * (DOS/Rate#1141, #1297); absent when the server did not read it.
   */
  availability?: 'in_stock' | 'out_of_stock' | 'discontinued' | null;
  /** A bait price far below every other in-stock store (DOS/Rate#1297). */
  implausiblyLow?: boolean;
  /** An already-activated or non-new unit listing (DOS/Rate#4818). */
  isNonNew?: boolean;
  merchant: {
    id: string;
    name: string;
    is_official: boolean;
    /** Optional verified store flag returned by the Rate lookup API (DOS/Rate#3819). */
    is_verified?: boolean | null;
    /** Optional alias for verified store flag from lookup payloads (DOS/Rate#3819). */
    verified?: boolean | null;
    /** Optional HTTPS merchant logo URL returned by the Rate lookup API (DOS/Rate#3819). */
    logo_url?: string | null;
    /** Null for a seller with no DOSafe score and no stored review score (DOS/Rate#1484). */
    risk_score: number | null;
    /** `null` when no verified DOSafe threat_intel provenance exists (#1099, #4817). */
    dosafe_risk_score: number | null;
    /** Rate's own pricing-anomaly risk score (0-100), separate from DOSafe (#4817). */
    pricing_risk_score?: number | null;
    pricing_risk?: ExtensionMerchantPricingRisk | null;
    review_risk_score: number | null;
  };
}

export interface ExtensionPriceHistoryPoint {
  id: string;
  product_id: string;
  merchant_name: string;
  platform: string;
  price: number;
  price_original: number | null;
  recorded_at: string;
}

export interface ExtensionLookupData {
  matchStatus: ExtensionMatchStatus;
  platform: SupportedEcommercePlatform | null;
  canonicalUrl: string | null;
  detectedStorageGb: number | null;
  isAccessoryOrPart: boolean;
  accessoryReason: string | null;
  variantCandidates: ExtensionVariantCandidate[];
  priceAssessment: ExtensionPriceAssessment | null;
  masterProduct: {
    id: string;
    slug: string;
    name: string;
    display_name?: string;
    brand: string;
    model: string;
    storage_gb: number | null;
    ram_gb: number | null;
    min_price: number;
    max_price: number;
    merchant_count: number;
    average_rating: number;
    user_rating_weighted: number;
    rating_score?: number | null;
    rating_score_5?: number | null;
    expert_rating: number | null;
    expert_score_origin?:
      'external_expert' | 'automated_benchmark' | 'mixed' | null;
    authentic_review_count: number;
    total_reviews: number;
    key_specs?: {
      screen?: string;
      chip?: string;
      camera?: string;
      battery?: string;
      storage?: string;
      ram?: string;
    } | null;
  } | null;
  matchedOffer: ExtensionOfferItem | null;
  topCheaperOffers: ExtensionOfferItem[];
  allOffers: ExtensionOfferItem[];
  merchantProfile: {
    id: string;
    name: string;
    is_official: boolean;
    /** Optional verified store flag returned by the Rate lookup API (DOS/Rate#3819). */
    is_verified?: boolean | null;
    /** Optional alias for verified store flag from lookup payloads (DOS/Rate#3819). */
    verified?: boolean | null;
    /** Optional HTTPS merchant logo URL returned by the Rate lookup API (DOS/Rate#3819). */
    logo_url?: string | null;
    /** Null for a store with neither a DOSafe score nor analysed reviews (DOS/Rate#1484). */
    trust_score: number | null;
    risk_score: number | null;
    /** Null when no verified DOSafe threat_intel provenance exists (DOS/Rate#1465, #4817). */
    dosafe_risk_score: number | null;
    /** Rate's own pricing-anomaly risk score (0-100), separate from DOSafe (#4817). */
    pricing_risk_score?: number | null;
    pricing_risk?: ExtensionMerchantPricingRisk | null;
    /** Null when the store has no analysed review (DOS/Rate#1258). */
    review_risk_score: number | null;
    /** True when automated SEO bait or >= 3 community bait reports are active. */
    bait_price_warning?: boolean;
    /** Number of independent buyers reporting bait pricing in last 90 days (>= 3). */
    community_bait_reporters_90d?: number;
  } | null;
  reviewSummary: {
    total_analyzed: number;
    authentic_pct: number;
    suspicious_pct: number;
    fake_pct: number;
    pros: string[];
    cons: string[];
    ai_summary: string | null;
  } | null;
  priceHistory: {
    points: ExtensionPriceHistoryPoint[];
    lowestEverPrice: number | null;
    highestEverPrice: number | null;
    currentMinPrice: number | null;
  } | null;
  categorySlug?: CanonicalCategorySlug | null;
  entityType?: ExtensionEntityType | null;
  currency?: ExtensionPriceCurrency;
  compareUrl: string | null;
  productDetailUrl: string | null;
  /**
   * Set when rate.vn runs the Item model (DOS/Rate#1158): the product line
   * across sizes, and the size the page states (null: not stated).
   */
  item?: {
    id: string;
    slug: string;
    name: string;
    min_price: number;
    max_price: number;
    price_variant_count: number;
  };
  selectedVariant?: string | null;
  leaderboardUrl?: string | null;
  versusUrl?: string | null;
  topRivalName?: string | null;
  leaderboardStandings?: Array<{
    criterion: string;
    rank: number;
    totalInCategory: number;
    score5: number;
    score10: number;
    categorySlug: string;
  }> | null;
  radarSignal?: {
    verdict: 'genuine_deal' | 'fake_sale_trap' | 'none';
    savingsPct: number;
    fakeMarkupPct: number;
    spreadPct: number;
    /** Only `genuine_all_time_low` (3+ offers) is the multi-platform floor (DOS/Rate#1145). */
    genuineDeal?: { verdict?: string } | null;
  } | null;
}

export type ExtractedStockState =
  'in_stock' | 'low_stock' | 'out_of_stock' | 'unknown';

export interface ExtractedPageProductSignal {
  platform: SupportedEcommercePlatform;
  canonicalUrl: string;
  externalItemId: string | null;
  externalShopId: string | null;
  title: string;
  selectedVariant: string | null;
  price: number | null;
  originalPrice: number | null;
  ratingStar: number | null;
  ratingCount: number | null;
  /**
   * Read for ExtensionObservation v1 (DOS/Rate#1606) and not sent yet:
   * neither the lookup nor the opt-in signal carries them.
   */
  skuId?: string | null;
  stockState?: ExtractedStockState;
  stockQty?: number | null;
  /** Where the title and price came from. */
  extractorSource?: 'json_ld' | 'dom' | 'mixed';
}

export interface ExtensionSettings {
  apiBaseUrl: string;
  crowdContributeOptIn: boolean;
  checkoutGuardEnabled?: boolean;
}

export interface ExtractedCartLineItem {
  title: string;
  productUrl: string | null;
  unitPriceVnd: number;
}

export type CheckoutAlertReason = 'cheaper_official' | 'markup_trap';

export interface CheckoutPriceTrapWarning {
  reason: CheckoutAlertReason;
  itemTitle: string;
  cartUnitPriceVnd: number;
  referencePriceVnd: number;
  savingsVnd: number;
  savingsPct: number;
  markupPct: number;
  cheaperMerchantName: string | null;
  cheaperPlatform: string | null;
  comparisonUrl: string;
}

export interface PinnedPriceAlert {
  slug: string;
  productName: string;
  categorySlug: CanonicalCategorySlug;
  targetPriceVnd: number;
  bestPriceAtPinVnd: number;
  pinnedAt: string;
  /** Last refreshed live lowest offer price in VND (optional for backward compatibility). */
  currentPriceVnd?: number;
}

// Minimal Chrome Extension Manifest V3 Ambient Declarations for strict TS 7.0.2
export interface ChromeTab {
  id?: number;
  windowId?: number;
  active?: boolean;
  url?: string;
  title?: string;
}

export interface ChromeMessageSender {
  tab?: ChromeTab;
  url?: string;
}

declare global {
  const chrome: {
    runtime: {
      id: string;
      getURL: (path: string) => string;
      getManifest: () => { version: string };
      sendMessage: <T = unknown>(message: unknown) => Promise<T>;
      onMessage: {
        addListener: (
          callback: (
            message: Record<string, unknown>,
            sender: ChromeMessageSender,
            sendResponse: (response: unknown) => void
          ) => boolean | void
        ) => void;
      };
      onStartup?: {
        addListener: (callback: () => void) => void;
      };
      onInstalled: {
        addListener: (
          callback: (details: { reason: string }) => void | Promise<void>
        ) => void;
      };
    };
    storage: {
      local: {
        get: (
          keys?: string | string[] | Record<string, unknown>
        ) => Promise<Record<string, unknown>>;
        set: (items: Record<string, unknown>) => Promise<void>;
        remove: (keys: string | string[]) => Promise<void>;
      };
      session: {
        get: (
          keys?: string | string[] | Record<string, unknown>
        ) => Promise<Record<string, unknown>>;
        set: (items: Record<string, unknown>) => Promise<void>;
      };
      onChanged?: {
        addListener: (
          callback: (
            changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
            areaName: string
          ) => void
        ) => void;
      };
    };
    sidePanel: {
      setPanelBehavior: (behavior: {
        openPanelOnActionClick: boolean;
      }) => Promise<void>;
      open: (options: { tabId?: number; windowId?: number }) => Promise<void>;
    };
    action: {
      setBadgeText: (details: {
        text: string;
        tabId?: number;
      }) => Promise<void>;
      setBadgeBackgroundColor: (details: {
        color: string;
        tabId?: number;
      }) => Promise<void>;
      onClicked: {
        addListener: (
          callback: (tab: ChromeTab) => void | Promise<void>
        ) => void;
      };
    };
    /** Absent outside the extension, e.g. in tests (DOS/Rate#1304). */
    i18n?: {
      getMessage: (name: string, substitutions?: string | string[]) => string;
    };
    tabs: {
      query: (queryInfo: {
        active?: boolean;
        currentWindow?: boolean;
      }) => Promise<ChromeTab[]>;
      create: (createProperties: { url: string }) => Promise<ChromeTab>;
    };
  };
}
