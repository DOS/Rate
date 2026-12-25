// Route-scoped CSS for /inspect (statically imported on /inspect/page.tsx so both
// this SSR facade and the lazy DeepInspectWorkspace share responsive-table.css and export-menu.css).
import '@/app/style/responsive-table.css';
import '@/components/elementary/export-menu.css';
import { useLocale, useTranslations } from 'next-intl';
import type { KeySpecs } from '@repo/shared-data';
import {
  IMPLAUSIBLY_LOW_RATIO,
  MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  implausiblyLowIndexes,
  isImplausiblyLowPrice,
  isOfferImplausiblyLowAgainstInStock,
  minimumListingPriceVnd,
  normalizeOfferId,
  plausibleMinPrice,
  plausibleOffers,
} from '@repo/shared-data/rules';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import ContentText from '@/components/elementary/ContentText';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import { isRecordAutomatedBenchmarkOnly } from '@/lib/expert-citations';
import SpecText from '@/components/elementary/SpecText';
import StarRating from '@/components/elementary/StarRating';
import { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import { InspectIcon } from '@/components/inspect/InspectIcon';
import RadarBadge from '@/components/radar/RadarBadge';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { TableContainer } from '@/components/ui/table';
import { analyzerCopy } from '@/lib/analyzer-copy';
import {
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { contentLang } from '@/lib/content-lang';
import { EMPTY_RADAR_SIGNAL, isMultiPlatformFloor } from '@/lib/deal-radar';
import {
  discountVerdictCopy,
  resolveInspectDiscountBadgeTone,
  type VerdictTranslator,
} from '@/lib/discount-verdict-copy';
import { SAMPLE_AUDIT_URLS } from '@/lib/inspect-samples';
import {
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainPercent,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  extractMerchantLogoUrl,
  sanitizeMerchantLogoUrl,
} from '@/lib/merchant-logo';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  merchantRiskTone,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import {
  formatMerchantPricingRiskSummaryText,
  resolveMerchantPricingRisk,
} from '@/lib/merchant-pricing-risk';
import {
  evaluateOmnibusPriceAudit,
  formatOmnibusAuditCopy,
  resolveOmnibusReferenceAnchorMs,
  sanitizeOmnibusPriceVnd,
  type OmnibusPriceAuditResult,
  type OmnibusVerdictTranslator,
} from '@/lib/omnibus-price-audit';
import { isSensitiveSerialOrImei } from '@/lib/origin-code-verify';
import { formatProductDisplayTitle } from '@/lib/product-display-title';
import {
  isOfferCurrent,
  isOfferNonNew,
  isOfferUnavailable,
  type OfferAvailability,
} from '@/lib/product-market-stats';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  resolveCompareBatteryMah,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveEffectiveReviewCount,
  resolveCompareRamGb,
  resolveCompareStorageGb,
  type OfferDiscountAnalysis,
  type UrlInspectionResult,
} from '@/lib/rate-domain';
import { resolveListingPriceCurrency } from '@/lib/rate-domain-core';
import { cn } from '@/lib/utils';

const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const PATH_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/;

export interface DeepInspectSsrFacadeProps {
  readonly initialQuery?: string;
  readonly initialInspection?: UrlInspectionResult | null;
  readonly locale?: string;
  readonly breadcrumbAriaLabel?: string;
  readonly homeLabel?: string;
  readonly inspectLabel?: string;
}

function sanitizeQueryText(rawQuery: unknown, maxLen = 512): string {
  if (typeof rawQuery !== 'string') return '';
  const cleaned = stripLoneSurrogates(rawQuery)
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/`+/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen
    ? sliceUtf16Safe(cleaned, maxLen).trim()
    : cleaned;
}

function safeInternalHref(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = stripLoneSurrogates(raw).replace(CONTROL_CHARS_RE, '').trim();
  if (
    !cleaned ||
    cleaned.length > 2048 ||
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    cleaned.startsWith('/\\') ||
    cleaned.includes('\\') ||
    PATH_TRAVERSAL_RE.test(cleaned)
  ) {
    return fallback;
  }
  return cleaned;
}

function safeMerchantHref(rawId: unknown): string | null {
  if (typeof rawId !== 'string') return null;
  const cleaned = stripLoneSurrogates(rawId)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned === '..' ||
    cleaned.length > 256 ||
    cleaned.includes('/') ||
    cleaned.includes('\\')
  ) {
    return null;
  }
  return `/merchants/${encodeURIComponent(cleaned)}`;
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const cleaned = value.replace(CONTROL_CHARS_RE, '').trim();
    if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
      return null;
    }
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function sanitizePriceVnd(value: unknown, currency?: string | null): number {
  const num = parseFiniteNumber(value);
  if (num == null || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  const sanitized = sanitizeCurrencyPriceValue(num, currency);
  return sanitized > 0 && sanitized <= MAX_VALID_VND_PRICE ? sanitized : 0;
}

function sanitizeOriginalPriceVnd(
  priceOriginal: unknown,
  priceCurrent: unknown,
  currency?: string | null
): number {
  const safeCurrent = sanitizePriceVnd(priceCurrent, currency);
  const safeOrig = sanitizePriceVnd(priceOriginal, currency);
  return safeCurrent > 0 && safeOrig > safeCurrent ? safeOrig : 0;
}

function formatPriceOrDash(
  value: unknown,
  locale?: string | null,
  currency?: string | null
): string {
  const safePrice = sanitizePriceVnd(value, currency);
  if (safePrice <= 0) return '-';
  return currency === 'PCT'
    ? formatListingPrice(safePrice, currency, locale)
    : formatPriceVnd(safePrice, locale);
}

function formatSuggestionLabel(
  name: string,
  minPrice: unknown,
  locale?: string | null,
  currency?: string | null
): string {
  const safePrice = sanitizePriceVnd(minPrice, currency);
  if (safePrice <= 0) return name;
  const formatted =
    currency === 'PCT'
      ? formatListingPrice(safePrice, currency, locale)
      : formatPriceVnd(safePrice, locale);
  return `${name} (${formatted})`;
}

function resolveProductDisplayName(
  product:
    | (Parameters<typeof formatProductDisplayTitle>[0] & {
        readonly display_name?: string | null;
      })
    | null
    | undefined,
  locale?: string | null,
  options?: Parameters<typeof formatProductDisplayTitle>[2]
): string {
  const apiDisplayName =
    typeof product?.display_name === 'string'
      ? product.display_name.trim()
      : '';
  if (apiDisplayName) return apiDisplayName;
  return formatProductDisplayTitle(product, locale, options);
}

function resolveOfferPlatform(offer: {
  platform?: string | null;
  merchant?: { platform?: string | null } | null;
}): string {
  return offer.platform || offer.merchant?.platform || 'shopee';
}

function resolveOfferMerchantLogoUrl(
  offer:
    | {
        readonly merchant?: { readonly id?: string | null } | null;
      }
    | null
    | undefined,
  fallbackMerchant?: {
    readonly id?: string | null;
    readonly logo_url?: string | null;
  } | null
): string | null {
  const direct = extractMerchantLogoUrl(offer?.merchant);
  if (direct) return direct;
  if (
    offer?.merchant?.id &&
    fallbackMerchant?.id &&
    offer.merchant.id === fallbackMerchant.id
  ) {
    return extractMerchantLogoUrl(fallbackMerchant);
  }
  return null;
}

function riskTailwindClasses(tone: MerchantRiskTone): {
  textClass: string;
  barClass: string;
} {
  return {
    textClass:
      tone === 'good'
        ? 'text-ink-success'
        : tone === 'warn'
          ? 'text-ink-warning'
          : 'text-ink-danger',
    barClass:
      tone === 'good'
        ? 'bg-ink-success'
        : tone === 'warn'
          ? 'bg-ink-warning'
          : 'bg-ink-danger',
  };
}

function computeDosafeDisplay(
  merchant: Parameters<typeof knownDosafeRiskScore>[0] | null | undefined
): {
  score: number;
  tone: MerchantRiskTone;
  widthPct: number;
} | null {
  if (!merchant) return null;
  const rawDosafeScore = knownDosafeRiskScore(merchant);
  if (rawDosafeScore == null) return null;
  const dosafeScore = Math.min(100, Math.max(0, Math.round(rawDosafeScore)));
  return {
    score: dosafeScore,
    tone: merchantRiskTone(dosafeScore),
    widthPct: Math.min(100, Math.max(4, dosafeScore)),
  };
}

function computeReviewRiskDisplay(
  merchant:
    | {
        review_risk_score?: number | string | null;
        review_risk_breakdown?: { total_reviews?: unknown } | null;
      }
    | null
    | undefined
): {
  score: number;
  tone: MerchantRiskTone;
  widthPct: number;
} | null {
  if (!merchant || !hasReviewRiskEvidence(merchant.review_risk_breakdown)) {
    return null;
  }
  const rawReviewScore = parseFiniteNumber(merchant.review_risk_score);
  if (rawReviewScore == null) return null;
  const reviewScore = Math.min(100, Math.max(0, Math.round(rawReviewScore)));
  return {
    score: reviewScore,
    tone: merchantRiskTone(reviewScore),
    widthPct: Math.min(100, Math.max(4, reviewScore)),
  };
}

function isOfferBait(
  offer:
    | {
        id: string;
        price_current: number;
        availability?: OfferAvailability | null;
        implausiblyLow?: boolean | null;
      }
    | null
    | undefined,
  implausibleOfferIds: ReadonlySet<string>,
  inStockOffers: readonly { id?: string | null; price_current: number }[],
  minFloorVnd = MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  currency?: string | null
): boolean {
  if (!offer) return false;
  if (offer.implausiblyLow === true) return true;
  const safeFloor =
    typeof minFloorVnd === 'number' &&
    Number.isFinite(minFloorVnd) &&
    minFloorVnd >= 0
      ? minFloorVnd
      : MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  const safePrice = sanitizePriceVnd(offer.price_current, currency);
  if (safeFloor > 0 && safePrice > 0 && safePrice < safeFloor) {
    return true;
  }
  return isOfferImplausiblyLowAgainstInStock(
    offer,
    inStockOffers,
    implausibleOfferIds
  );
}

function orderOffers<
  T extends {
    id: string;
    price_current: number;
    availability?: OfferAvailability | null;
  },
>(
  offers: readonly T[] | null | undefined,
  minFloorVnd = MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  currency?: string | null
): {
  inStockOffers: T[];
  plausibilityOffers: T[];
  implausibleOfferIds: Set<string>;
  listedOffers: T[];
} {
  const safeOffers = Array.isArray(offers) ? offers : [];
  const inStockOffers = safeOffers.filter((o) => isOfferCurrent(o));
  const hasInStock = inStockOffers.length > 0;
  const plausibilityOffers = hasInStock ? inStockOffers : safeOffers;
  const flaggedIndexes = implausiblyLowIndexes(
    plausibilityOffers.map((o) => o?.price_current)
  );
  const implausibleOfferIds = new Set<string>();
  for (const idx of flaggedIndexes) {
    const cleanId = normalizeOfferId(plausibilityOffers[idx]?.id);
    if (cleanId) implausibleOfferIds.add(cleanId);
  }

  let plausibleCutoff = 0;
  if (hasInStock && flaggedIndexes.size === 0 && inStockOffers.length >= 2) {
    const validPrices: number[] = [];
    for (let i = 0; i < inStockOffers.length; i += 1) {
      const p = inStockOffers[i]!.price_current;
      if (
        typeof p === 'number' &&
        Number.isFinite(p) &&
        p > 0 &&
        p <= MAX_VALID_VND_PRICE
      ) {
        validPrices.push(p);
      } else {
        const sp = sanitizePriceVnd(p, currency);
        if (sp > 0) validPrices.push(sp);
      }
    }
    if (validPrices.length >= 2) {
      validPrices.sort((a, b) => a - b);
      plausibleCutoff =
        validPrices[Math.floor((validPrices.length - 1) / 2)]! *
        IMPLAUSIBLY_LOW_RATIO;
    }
  }

  const inStockPlausible: T[] = [];
  const inStockBait: T[] = [];
  const unavailablePlausible: T[] = [];
  const unavailableBait: T[] = [];
  let inStockCursor = 0;
  for (let i = 0; i < safeOffers.length; i += 1) {
    const offer = safeOffers[i]!;
    const unavailable = isOfferUnavailable(offer);
    const rawPrice = offer.price_current;
    const safePrice =
      typeof rawPrice === 'number'
        ? Number.isFinite(rawPrice) &&
          rawPrice > 0 &&
          rawPrice <= MAX_VALID_VND_PRICE
          ? sanitizeCurrencyPriceValue(rawPrice, currency)
          : 0
        : sanitizePriceVnd(rawPrice, currency);
    const subFloorOrExplicit =
      (offer as { implausiblyLow?: boolean | null }).implausiblyLow === true ||
      (safePrice > 0 && minFloorVnd > 0 && safePrice < minFloorVnd);

    if (!unavailable) {
      const idx = inStockCursor++;
      if (subFloorOrExplicit || flaggedIndexes.has(idx)) {
        inStockBait.push(offer);
      } else {
        inStockPlausible.push(offer);
      }
    } else if (!hasInStock) {
      if (subFloorOrExplicit || flaggedIndexes.has(i)) {
        unavailableBait.push(offer);
      } else {
        unavailablePlausible.push(offer);
      }
    } else if (subFloorOrExplicit) {
      unavailableBait.push(offer);
    } else if (
      flaggedIndexes.size === 0 &&
      !(plausibleCutoff > 0 && safePrice > 0 && safePrice < plausibleCutoff)
    ) {
      unavailablePlausible.push(offer);
    } else if (
      isOfferBait(
        offer,
        implausibleOfferIds,
        plausibilityOffers,
        minFloorVnd,
        currency
      )
    ) {
      unavailableBait.push(offer);
    } else {
      unavailablePlausible.push(offer);
    }
  }

  return {
    inStockOffers,
    plausibilityOffers,
    implausibleOfferIds,
    listedOffers: [
      ...inStockPlausible,
      ...inStockBait,
      ...unavailablePlausible,
      ...unavailableBait,
    ],
  };
}

function filterOfferDiscount<T extends { verdict?: string | null }>(
  analysis: T | null | undefined,
  unavailable: boolean
): T | null {
  if (!analysis) return null;
  if (
    unavailable &&
    analysis.verdict !== 'fake_discount' &&
    analysis.verdict !== 'suspicious_discount'
  ) {
    return null;
  }
  return analysis;
}

function resolveMasterMinPriceVnd(params: {
  matchedOffer?: {
    id?: string | null;
    price_current?: unknown;
    availability?: OfferAvailability | null;
    implausiblyLow?: boolean | null;
  } | null;
  allOffers?:
    | readonly {
        id: string;
        title?: unknown;
        price_current: number;
        availability?: OfferAvailability | null;
        implausiblyLow?: boolean | null;
      }[]
    | null;
  inStockOffers?:
    | readonly {
        id?: string | null;
        title?: unknown;
        price_current: number;
        availability?: OfferAvailability | null;
        implausiblyLow?: boolean | null;
      }[]
    | null;
  offerImplausiblyLow?: boolean;
  master?: { min_price?: unknown } | null;
  minFloorVnd?: number;
  currency?: string | null;
}): number {
  const { matchedOffer, allOffers, master } = params;
  const currency = params.currency ?? null;
  const minFloorVnd =
    typeof params.minFloorVnd === 'number' &&
    Number.isFinite(params.minFloorVnd) &&
    params.minFloorVnd >= 0
      ? params.minFloorVnd
      : MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  const rawMasterMin = sanitizePriceVnd(master?.min_price, currency);
  const safeOfferCurrent = sanitizePriceVnd(
    matchedOffer?.price_current,
    currency
  );
  const hasAllOffers = Array.isArray(allOffers) && allOffers.length > 0;
  const hasExplicitInStock =
    Array.isArray(params.inStockOffers) && params.inStockOffers.length > 0;

  if (!hasAllOffers && !hasExplicitInStock) {
    if (minFloorVnd > 0 && rawMasterMin > 0 && rawMasterMin < minFloorVnd) {
      return 0;
    }
    const explicitBait =
      params.offerImplausiblyLow === true ||
      matchedOffer?.implausiblyLow === true ||
      (minFloorVnd > 0 &&
        safeOfferCurrent > 0 &&
        safeOfferCurrent < minFloorVnd);
    if (
      explicitBait &&
      safeOfferCurrent > 0 &&
      rawMasterMin === safeOfferCurrent
    ) {
      return 0;
    }
    return rawMasterMin;
  }

  const candidateOffers = hasExplicitInStock
    ? params.inStockOffers!
    : allOffers!;
  const matchedCanonicalId = normalizeOfferId(matchedOffer?.id);
  const excludeMatchedBait =
    params.offerImplausiblyLow === true ||
    matchedOffer?.implausiblyLow === true ||
    (minFloorVnd > 0 && safeOfferCurrent > 0 && safeOfferCurrent < minFloorVnd);

  const pricedNonBaitInStock = candidateOffers.filter((o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
    if (!isOfferCurrent(o) || isOfferNonNew(o)) return false;
    if (o.implausiblyLow === true) return false;
    const price = sanitizePriceVnd(o.price_current, currency);
    if (price <= 0 || (minFloorVnd > 0 && price < minFloorVnd)) return false;
    if (excludeMatchedBait && matchedOffer) {
      if (o === matchedOffer) return false;
      if (
        price === safeOfferCurrent &&
        ((typeof o.id === 'string' && o.id === matchedOffer.id) ||
          (matchedCanonicalId !== '' &&
            normalizeOfferId(o.id) === matchedCanonicalId))
      ) {
        return false;
      }
    }
    return true;
  });

  if (pricedNonBaitInStock.length === 0) {
    return 0;
  }
  return plausibleMinPrice(0, pricedNonBaitInStock);
}

function resolvePriceVerdictPrices(params: {
  matchedOffer?: {
    id?: string | null;
    price_current?: unknown;
    price_original?: unknown;
    availability?: OfferAvailability | null;
    implausiblyLow?: boolean | null;
  } | null;
  allOffers?:
    | readonly {
        id: string;
        title?: unknown;
        price_current: number;
        availability?: OfferAvailability | null;
        implausiblyLow?: boolean | null;
      }[]
    | null;
  inStockOffers?:
    | readonly {
        id?: string | null;
        title?: unknown;
        price_current: number;
        availability?: OfferAvailability | null;
        implausiblyLow?: boolean | null;
      }[]
    | null;
  offerUnavailable?: boolean;
  offerImplausiblyLow?: boolean;
  master?: {
    min_price?: unknown;
    max_price?: unknown;
  } | null;
  priceHistory?: {
    lowestEverPrice?: unknown;
    highestEverPrice?: unknown;
  } | null;
  minFloorVnd?: number;
  currency?: string | null;
}): {
  currentPriceVnd: number;
  claimedOriginalVnd: number;
  historicalLowVnd: number;
  historicalHighVnd: number;
} {
  const { matchedOffer, allOffers, master, priceHistory } = params;
  const currency = params.currency ?? null;
  const minFloorVnd =
    typeof params.minFloorVnd === 'number' &&
    Number.isFinite(params.minFloorVnd) &&
    params.minFloorVnd >= 0
      ? params.minFloorVnd
      : MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  const safeOfferCurrent = sanitizePriceVnd(
    matchedOffer?.price_current,
    currency
  );
  const rawMasterMin = sanitizePriceVnd(master?.min_price, currency);
  const hasAllOffers = Array.isArray(allOffers) && allOffers.length > 0;
  let cachedOrdered: ReturnType<typeof orderOffers> | null = null;
  const getOrdered = () => {
    if (!hasAllOffers) return null;
    if (!cachedOrdered) {
      cachedOrdered = orderOffers(allOffers, minFloorVnd, currency);
    }
    return cachedOrdered;
  };

  const unavailable = Boolean(
    params.offerUnavailable ||
    (matchedOffer && isOfferUnavailable(matchedOffer))
  );
  const bait = (() => {
    if (
      params.offerImplausiblyLow === true ||
      matchedOffer?.implausiblyLow === true
    ) {
      return true;
    }
    if (
      minFloorVnd > 0 &&
      safeOfferCurrent > 0 &&
      safeOfferCurrent < minFloorVnd
    ) {
      return true;
    }
    if (
      minFloorVnd > 0 &&
      rawMasterMin >= minFloorVnd &&
      safeOfferCurrent > 0 &&
      safeOfferCurrent < rawMasterMin * IMPLAUSIBLY_LOW_RATIO
    ) {
      return true;
    }
    if (params.offerImplausiblyLow === false) {
      return false;
    }
    if (!matchedOffer || safeOfferCurrent <= 0) {
      return false;
    }
    const candidate =
      typeof matchedOffer.id === 'string' &&
      typeof matchedOffer.price_current === 'number'
        ? (matchedOffer as {
            id: string;
            price_current: number;
            availability?: OfferAvailability | null;
          })
        : {
            id: typeof matchedOffer.id === 'string' ? matchedOffer.id : '',
            price_current: safeOfferCurrent,
            availability: matchedOffer.availability ?? null,
          };
    const matchedCanonicalId = normalizeOfferId(matchedOffer.id);
    const isPeerOffer = (o: { id?: string | null; price_current: number }) => {
      if (o === matchedOffer) return false;
      if (
        ((typeof o.id === 'string' && o.id === matchedOffer.id) ||
          (matchedCanonicalId !== '' &&
            normalizeOfferId(o.id) === matchedCanonicalId)) &&
        sanitizePriceVnd(o.price_current, currency) === safeOfferCurrent
      ) {
        return false;
      }
      return true;
    };

    const ordered = getOrdered();
    if (ordered) {
      if (
        isOfferBait(
          candidate,
          ordered.implausibleOfferIds,
          ordered.plausibilityOffers,
          minFloorVnd,
          currency
        )
      ) {
        return true;
      }
      return isImplausiblyLowPrice(
        safeOfferCurrent,
        plausibleOffers(ordered.plausibilityOffers.filter(isPeerOffer))
      );
    }
    if (
      Array.isArray(params.inStockOffers) &&
      params.inStockOffers.length > 0
    ) {
      if (
        isOfferImplausiblyLowAgainstInStock(candidate, params.inStockOffers)
      ) {
        return true;
      }
      return isImplausiblyLowPrice(
        safeOfferCurrent,
        plausibleOffers(params.inStockOffers.filter(isPeerOffer))
      );
    }
    return false;
  })();

  const safeFallbackMin = resolveMasterMinPriceVnd({
    matchedOffer,
    allOffers,
    inStockOffers:
      params.inStockOffers ??
      (hasAllOffers ? (getOrdered()?.inStockOffers ?? null) : null),
    offerImplausiblyLow: bait,
    master,
    minFloorVnd,
    currency,
  });

  const suppressOfferPrices = unavailable || bait;
  const currentPriceVnd =
    (suppressOfferPrices ? 0 : safeOfferCurrent) || safeFallbackMin;
  const claimedOriginalVnd = suppressOfferPrices
    ? 0
    : sanitizeOriginalPriceVnd(
        matchedOffer?.price_original,
        currentPriceVnd,
        currency
      );

  return {
    currentPriceVnd,
    claimedOriginalVnd,
    historicalLowVnd:
      sanitizePriceVnd(priceHistory?.lowestEverPrice, currency) ||
      safeFallbackMin,
    historicalHighVnd:
      sanitizePriceVnd(priceHistory?.highestEverPrice, currency) ||
      sanitizePriceVnd(master?.max_price, currency),
  };
}

function clampPercent(value: unknown): number {
  const num = parseFiniteNumber(value);
  if (num == null) return 0;
  return Math.min(100, Math.max(0, num));
}

function resolveRiskLevelKey(
  score: number
): 'riskLevelSafe' | 'riskLevelLow' | 'riskLevelCaution' | 'riskLevelHigh' {
  if (score < 10) return 'riskLevelSafe';
  if (score < 20) return 'riskLevelLow';
  if (score < 50) return 'riskLevelCaution';
  return 'riskLevelHigh';
}

function resolveReviewBarWidths(
  reviewSummary:
    | {
        authentic_pct?: unknown;
        suspicious_pct?: unknown;
        fake_pct?: unknown;
      }
    | null
    | undefined
): { authenticPct: number; suspiciousPct: number; fakePct: number } {
  const authentic = clampPercent(reviewSummary?.authentic_pct);
  const suspicious = clampPercent(reviewSummary?.suspicious_pct);
  const fake = clampPercent(reviewSummary?.fake_pct);
  const sum = authentic + suspicious + fake;
  if (sum <= 0) {
    return { authenticPct: 0, suspiciousPct: 0, fakePct: 0 };
  }
  if (sum <= 100) {
    return {
      authenticPct: Math.round(authentic * 10) / 10,
      suspiciousPct: Math.round(suspicious * 10) / 10,
      fakePct: Math.round(fake * 10) / 10,
    };
  }
  return {
    authenticPct: Math.round((authentic / sum) * 1000) / 10,
    suspiciousPct: Math.round((suspicious / sum) * 1000) / 10,
    fakePct: Math.round((fake / sum) * 1000) / 10,
  };
}

function resolveReviewTaxonomyDisplay(
  reviewSummary:
    | {
        total_analyzed?: unknown;
        authentic_pct?: unknown;
        suspicious_pct?: unknown;
        fake_pct?: unknown;
        ai_summary?: string | null;
      }
    | null
    | undefined,
  locale: string
):
  | {
      hasAnalyzedReviews: true;
      totalAnalyzed: number;
      authenticPctText: string;
      suspiciousPctText: string;
      fakePctText: string;
      aiSummary: string | null;
    }
  | {
      hasAnalyzedReviews: false;
      totalAnalyzed: 0;
      aiSummary: null;
    }
  | null {
  if (!reviewSummary) return null;
  const rawTotal = parseFiniteNumber(reviewSummary.total_analyzed);
  const totalAnalyzed =
    rawTotal != null && rawTotal > 0 ? Math.floor(rawTotal) : 0;
  if (totalAnalyzed <= 0) {
    return {
      hasAnalyzedReviews: false,
      totalAnalyzed: 0,
      aiSummary: null,
    };
  }
  const cleanSummary =
    typeof reviewSummary.ai_summary === 'string' &&
    reviewSummary.ai_summary.trim()
      ? reviewSummary.ai_summary
      : null;
  return {
    hasAnalyzedReviews: true,
    totalAnalyzed,
    authenticPctText: formatPercent(
      clampPercent(reviewSummary.authentic_pct),
      locale
    ),
    suspiciousPctText: formatPercent(
      clampPercent(reviewSummary.suspicious_pct),
      locale
    ),
    fakePctText: formatPercent(clampPercent(reviewSummary.fake_pct), locale),
    aiSummary: cleanSummary,
  };
}

function resolveEntityFlags(
  master:
    | (Pick<NonNullable<UrlInspectionResult['masterProduct']>, 'slug'> & {
        name?: string | null;
        model?: string | null;
        entity_type?: string | null;
        category_id?: string | null;
        category_slug?: string | null;
        metadata?: Record<string, unknown> | null;
        specifications?: Record<string, unknown> | null;
      })
    | null
    | undefined
): {
  categorySlug: string | null;
  isOrganization: boolean;
  isPlace: boolean;
} {
  if (!master) {
    return { categorySlug: null, isOrganization: false, isPlace: false };
  }
  const categorySlug = getMasterProductCategorySlug(master);
  const directCategorySlug = master.category_slug;
  const metadataCategorySlug = master.metadata?.category_slug;
  const specCategorySlug = master.specifications?.category_slug;
  const rawCategoryHints = [
    categorySlug,
    typeof directCategorySlug === 'string'
      ? directCategorySlug.trim().toLowerCase()
      : null,
    typeof metadataCategorySlug === 'string'
      ? metadataCategorySlug.trim().toLowerCase()
      : null,
    typeof specCategorySlug === 'string'
      ? specCategorySlug.trim().toLowerCase()
      : null,
  ];
  const isOrganization =
    master.entity_type === 'organization' ||
    (master.entity_type !== 'place' &&
      rawCategoryHints.some((slug) => isOrganizationCategorySlug(slug)));
  const isPlace =
    master.entity_type === 'place' ||
    (!isOrganization &&
      rawCategoryHints.some((slug) => isPlaceCategorySlug(slug)));
  return { categorySlug, isOrganization, isPlace };
}

function shouldShowPriceVerdictCard(params: {
  isOrganization: boolean;
  isPlace: boolean;
  matchedOffer: UrlInspectionResult['matchedOffer'] | null;
  priceHistory: UrlInspectionResult['priceHistory'] | null;
  allOffers?: UrlInspectionResult['allOffers'] | null;
  verdictPrices: { currentPriceVnd: number };
  currency?: string | null;
}): boolean {
  const {
    isOrganization,
    isPlace,
    matchedOffer,
    priceHistory,
    allOffers,
    verdictPrices,
    currency,
  } = params;
  if (isOrganization) return false;
  if (!matchedOffer && !priceHistory) return false;
  if (!isPlace) return true;
  const hasMatchedOfferPrice =
    sanitizePriceVnd(matchedOffer?.price_current, currency) > 0;
  const hasAnyOfferPrice = Boolean(
    Array.isArray(allOffers) &&
    allOffers.some(
      (offer) => sanitizePriceVnd(offer?.price_current, currency) > 0
    )
  );
  return (
    verdictPrices.currentPriceVnd > 0 ||
    hasMatchedOfferPrice ||
    hasAnyOfferPrice
  );
}

function sanitizeAnalyzerString(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(LONE_SURROGATE_RE, '').replace(CONTROL_CHARS_RE, '');
}

function SsrAnalyzerText({
  text,
  locale,
}: {
  readonly text: string;
  readonly locale: string;
}) {
  const tAnalyzer = useTranslations('analyzerCopy');
  const copy = analyzerCopy(typeof text === 'string' ? text : '');
  if ('key' in copy) {
    return <>{sanitizeAnalyzerString(tAnalyzer(copy.key, copy.values))}</>;
  }
  const clean = sanitizeAnalyzerString(copy.text);
  if (locale === 'vi' || !copy.lang) return <>{clean}</>;
  return (
    <>
      <span lang="vi">{clean}</span>{' '}
      <span className="text-[13px] text-fg-secondary">
        ({tAnalyzer('originalVietnamese')})
      </span>
    </>
  );
}

function SsrMerchantAvatar({
  name,
  platform,
  logoUrl,
}: {
  readonly name: string;
  readonly platform: string;
  readonly logoUrl?: string | null;
}) {
  const safeLogoUrl = sanitizeMerchantLogoUrl(logoUrl);
  const safeAlt = sanitizeInlineText(name, 160, true) || platform;
  if (!safeLogoUrl) {
    return <StoreLogoIcon platform={platform} size="md" />;
  }
  return (
    <span
      data-merchant-avatar="logo"
      className="relative inline-flex h-[40px] w-[40px] shrink-0"
    >
      <span className="flex h-full w-full items-center justify-center overflow-hidden rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface">
        <img
          loading="lazy"
          width={40}
          height={40}
          src={safeLogoUrl}
          alt={safeAlt}
          decoding="async"
          referrerPolicy="no-referrer"
          data-rate-image=""
          className="h-full w-full object-contain p-[2px]"
        />
      </span>
      <span
        aria-hidden="true"
        data-merchant-avatar-badge=""
        className="pointer-events-none absolute -right-[3px] -bottom-[3px] inline-flex rounded-[5px] bg-surface p-[1px] ring-1 ring-border-subtle"
      >
        <StoreLogoIcon platform={platform} size="2xs" />
      </span>
    </span>
  );
}

/**
 * Pure Server Component SSR facade for `/inspect` (DOS/Rate#3998).
 *
 * Mirrors the exact above-the-fold `.rate-scoreboard-dark` hero, form, sample
 * pills, static `<details className="rate-export-menu">`, and sample inspection
 * result cards of `DeepInspectWorkspace` with zero `'use client'` modules so
 * clean `/inspect` visits keep initial client JS at 0 B for
 * `DeepInspectWorkspace`, `rate-domain-core`, and export/watch widgets while
 * preserving CLS 0.000 and full localization across vi/en.
 */
export default function DeepInspectSsrFacade({
  initialQuery = '',
  initialInspection = null,
  locale: localeProp,
  breadcrumbAriaLabel,
  homeLabel,
  inspectLabel,
}: DeepInspectSsrFacadeProps) {
  const t = useTranslations('inspect');
  const tVerdict = useTranslations('priceVerdict');
  const tOffers = useTranslations('productDetail');
  const tCompare = useTranslations('compare');
  const tWatchlist = useTranslations('watchlist');
  const hookLocale = useLocale();
  const locale = localeProp || hookLocale;
  const isVi = locale.toLowerCase().startsWith('vi');
  const resolvedBreadcrumbAriaLabel =
    sanitizeInlineText(breadcrumbAriaLabel, 120, true) ||
    (isVi ? 'Đường dẫn trang' : 'Breadcrumb');
  const resolvedHomeLabel =
    sanitizeInlineText(homeLabel, 80, true) || (isVi ? 'Trang chủ' : 'Home');
  const resolvedInspectLabel =
    sanitizeInlineText(inspectLabel, 80, true) ||
    (isVi ? 'Kiểm tra link' : 'Inspect');

  const initialCleanQuery = sanitizeQueryText(initialQuery);
  const prefilledQuery = isSensitiveSerialOrImei(initialCleanQuery)
    ? ''
    : initialCleanQuery || SAMPLE_AUDIT_URLS[0]!.query;
  const result = initialInspection;

  const master = result?.masterProduct ?? null;
  const matchedRawOffer = result?.matchedOffer ?? null;
  const {
    categorySlug: inspectCategorySlug,
    isOrganization,
    isPlace,
  } = resolveEntityFlags(master);
  const inspectCurrency = resolveListingPriceCurrency({
    categorySlug: inspectCategorySlug,
    currency:
      matchedRawOffer?.currency ??
      result?.allOffers?.find((o) => o?.currency)?.currency,
    metadata: master?.metadata,
  });
  const rawCategoryOfferFloor = minimumListingPriceVnd(
    [master?.name ?? '', matchedRawOffer?.title ?? '', result?.query ?? ''],
    {
      categorySlug: inspectCategorySlug,
      entityType: master?.entity_type,
      currency: inspectCurrency,
    }
  );
  const inspectOfferFloorVnd =
    rawCategoryOfferFloor < MINIMUM_EARBUDS_PRICE_FLOOR_VND
      ? rawCategoryOfferFloor
      : MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  const {
    inStockOffers,
    plausibilityOffers,
    implausibleOfferIds,
    listedOffers,
  } = orderOffers(result?.allOffers, inspectOfferFloorVnd, inspectCurrency);

  const matchedOffer =
    result?.matchedOffer ??
    plausibleOffers(
      inStockOffers.filter((o) => {
        const safePrice = sanitizePriceVnd(o.price_current, inspectCurrency);
        return (
          safePrice > 0 &&
          (inspectOfferFloorVnd === 0 || safePrice >= inspectOfferFloorVnd) &&
          !isOfferBait(
            o,
            implausibleOfferIds,
            plausibilityOffers,
            inspectOfferFloorVnd,
            inspectCurrency
          )
        );
      })
    )[0] ??
    null;

  const apiVerdictImplausiblyLow = Boolean(
    (
      result as {
        priceVerdict?: { implausiblyLow?: boolean | null } | null;
      } | null
    )?.priceVerdict?.implausiblyLow === true
  );
  const rawMasterMinForBait = sanitizePriceVnd(
    master?.min_price,
    inspectCurrency
  );
  const safeMatchedOfferPrice = sanitizePriceVnd(
    matchedOffer?.price_current,
    inspectCurrency
  );
  const offerImplausiblyLow = Boolean(
    matchedOffer &&
    (apiVerdictImplausiblyLow ||
      isOfferBait(
        matchedOffer,
        implausibleOfferIds,
        plausibilityOffers,
        inspectOfferFloorVnd,
        inspectCurrency
      ) ||
      (rawMasterMinForBait > 0 &&
        (inspectOfferFloorVnd === 0 ||
          rawMasterMinForBait >= inspectOfferFloorVnd) &&
        safeMatchedOfferPrice > 0 &&
        safeMatchedOfferPrice < rawMasterMinForBait * IMPLAUSIBLY_LOW_RATIO))
  );
  const hasAllOffersList = Boolean(
    Array.isArray(result?.allOffers) && result.allOffers.length > 0
  );
  const allOffersUnavailable = Boolean(
    hasAllOffersList &&
    !inStockOffers.some(
      (o) => sanitizePriceVnd(o.price_current, inspectCurrency) > 0
    )
  );
  const matchedOfferUnavailable = Boolean(
    (matchedOffer && isOfferUnavailable(matchedOffer)) ||
    (!matchedOffer && allOffersUnavailable)
  );
  const matchedOfferNonNew = Boolean(
    matchedOffer && isOfferNonNew(matchedOffer)
  );

  const discount: OfferDiscountAnalysis | null = (() => {
    const rawDiscount = result?.discountAnalysis ?? null;
    if (
      !rawDiscount ||
      offerImplausiblyLow ||
      matchedOfferUnavailable ||
      matchedOfferNonNew
    ) {
      return null;
    }
    if (
      matchedOffer &&
      (safeMatchedOfferPrice <= 0 ||
        (inspectOfferFloorVnd > 0 &&
          safeMatchedOfferPrice < inspectOfferFloorVnd))
    ) {
      return null;
    }
    const safeDiscountPrice = sanitizePriceVnd(
      rawDiscount.price_current,
      inspectCurrency
    );
    if (
      safeDiscountPrice <= 0 ||
      (inspectOfferFloorVnd > 0 && safeDiscountPrice < inspectOfferFloorVnd)
    ) {
      return null;
    }
    if (
      isOfferBait(
        {
          id:
            typeof rawDiscount.product_id === 'string'
              ? rawDiscount.product_id
              : '',
          price_current: safeDiscountPrice,
        },
        implausibleOfferIds,
        plausibilityOffers,
        inspectOfferFloorVnd,
        inspectCurrency
      )
    ) {
      return null;
    }
    return filterOfferDiscount(rawDiscount, matchedOfferUnavailable);
  })();

  const priceHistory = result?.priceHistory ?? null;
  const reviewSummary = result?.reviewSummary ?? null;
  const merchant = result?.merchantProfile ?? null;
  const dosafeDisplay = computeDosafeDisplay(merchant);
  const pricingRisk = resolveMerchantPricingRisk(merchant);
  const pricingRiskTone =
    pricingRisk == null ? null : merchantRiskTone(pricingRisk.score);
  const pricingRiskTailwind = pricingRiskTone
    ? riskTailwindClasses(pricingRiskTone)
    : null;
  const pricingRiskReason = formatMerchantPricingRiskSummaryText(
    pricingRisk,
    locale
  );
  const reviewRiskDisplay = computeReviewRiskDisplay(merchant);
  const dosafeTailwind = dosafeDisplay
    ? riskTailwindClasses(dosafeDisplay.tone)
    : null;
  const reviewRiskTailwind = reviewRiskDisplay
    ? riskTailwindClasses(reviewRiskDisplay.tone)
    : null;
  const reviewTaxonomyDisplay = resolveReviewTaxonomyDisplay(
    reviewSummary,
    locale
  );
  const reviewBarWidths = resolveReviewBarWidths(reviewSummary);
  const verdictPrices = resolvePriceVerdictPrices({
    matchedOffer,
    allOffers: result?.allOffers,
    inStockOffers,
    offerUnavailable: matchedOfferUnavailable,
    offerImplausiblyLow,
    master,
    priceHistory,
    minFloorVnd: inspectOfferFloorVnd,
    currency: inspectCurrency,
  });
  const safeMasterMinPriceVnd = resolveMasterMinPriceVnd({
    matchedOffer,
    allOffers: result?.allOffers,
    inStockOffers,
    offerImplausiblyLow,
    master,
    minFloorVnd: inspectOfferFloorVnd,
    currency: inspectCurrency,
  });
  const watchableMinPriceVnd = isOrganization
    ? 0
    : safeMasterMinPriceVnd ||
      (matchedOfferNonNew ? 0 : verdictPrices.currentPriceVnd);
  const showPriceVerdictCard = shouldShowPriceVerdictCard({
    isOrganization,
    isPlace,
    matchedOffer,
    priceHistory,
    allOffers: result?.allOffers,
    verdictPrices,
    currency: inspectCurrency,
  });
  const suppressRetailPriceVerdict =
    isOrganization || (isPlace && !showPriceVerdictCard);

  const radarSignal = result?.radarSignal ?? EMPTY_RADAR_SIGNAL;
  const matchedGenuineDeal = radarSignal.genuineDeal ?? null;
  const genuineDealCurrency = matchedGenuineDeal?.currency ?? inspectCurrency;
  const genuinePillKey = isMultiPlatformFloor(matchedGenuineDeal)
    ? genuineDealCurrency === 'PCT'
      ? 'radarGenuinePillCurrency'
      : 'radarGenuinePill'
    : genuineDealCurrency === 'PCT'
      ? 'radarBelowMedianPillCurrency'
      : 'radarBelowMedianPill';
  const matchedFakeTrap = radarSignal.fakeSaleTrap ?? null;
  const matchedPriceSpread = radarSignal.priceSpread ?? null;
  const priceSpreadCurrency = matchedPriceSpread?.currency ?? inspectCurrency;

  const masterUserRating = master
    ? resolveCompareEffectiveUserRating(master)
    : 0;
  const masterExpertRating10 = master
    ? resolveCompareExpertRating10(master)
    : null;
  const explicitMatchedOffer = result?.matchedOffer ?? null;

  const inspectOmnibusState: {
    audit: OmnibusPriceAuditResult;
    listingScoped: boolean;
  } | null = (() => {
    if (
      offerImplausiblyLow ||
      matchedOfferUnavailable ||
      matchedOfferNonNew ||
      verdictPrices.currentPriceVnd <= 0 ||
      !priceHistory ||
      !Array.isArray(priceHistory.points) ||
      priceHistory.points.length === 0
    ) {
      return null;
    }

    const minValidPriceVnd =
      inspectCategorySlug === 'earbuds'
        ? MINIMUM_EARBUDS_PRICE_FLOOR_VND
        : minimumListingPriceVnd(
            [
              master?.name ?? '',
              explicitMatchedOffer?.title ?? matchedOffer?.title ?? '',
              result?.query ?? '',
            ],
            {
              categorySlug: inspectCategorySlug,
              entityType: master?.entity_type,
              currency: resolveListingPriceCurrency({
                categorySlug: inspectCategorySlug,
                currency:
                  explicitMatchedOffer?.currency ?? matchedOffer?.currency,
                metadata: master?.metadata,
              }),
            }
          );

    const anchorMs = resolveOmnibusReferenceAnchorMs({
      points: priceHistory.points,
      referenceOffers: result?.allOffers,
      implausibleOfferIds,
      minValidPriceVnd,
      currency: inspectCurrency,
    });

    if (explicitMatchedOffer?.id) {
      if (
        isOfferUnavailable(explicitMatchedOffer) ||
        isOfferNonNew(explicitMatchedOffer) ||
        isOfferBait(
          explicitMatchedOffer,
          implausibleOfferIds,
          plausibilityOffers,
          minValidPriceVnd,
          inspectCurrency
        )
      ) {
        return null;
      }
      const listingCurrentVnd = sanitizeOmnibusPriceVnd(
        explicitMatchedOffer.price_current,
        minValidPriceVnd,
        inspectCurrency
      );
      if (listingCurrentVnd == null) {
        return null;
      }
      const rawListingOrig = sanitizeOriginalPriceVnd(
        explicitMatchedOffer.price_original,
        listingCurrentVnd,
        inspectCurrency
      );
      const listingOrigVnd = rawListingOrig > 0 ? rawListingOrig : null;

      const targetCanon = normalizeOfferId(explicitMatchedOffer.id);
      const offerPts = priceHistory.points.filter((pt) => {
        if (pt.source === 'live_listing') return false;
        if (pt.product_id === explicitMatchedOffer.id) return true;
        return Boolean(
          targetCanon && normalizeOfferId(pt.product_id) === targetCanon
        );
      });
      const marketCycleForListing = evaluateOmnibusPriceAudit({
        points: priceHistory.points,
        currentPriceVnd: listingCurrentVnd,
        claimedOriginalPriceVnd: listingOrigVnd,
        currentInStockPriceVnd: listingCurrentVnd,
        mode: 'market',
        referenceOffers: result?.allOffers,
        implausibleOfferIds,
        minValidPriceVnd,
        referenceTimestampMs: anchorMs,
        currency: inspectCurrency,
      });
      const offerAudit = evaluateOmnibusPriceAudit({
        points: offerPts,
        currentPriceVnd: listingCurrentVnd,
        claimedOriginalPriceVnd: listingOrigVnd,
        currentInStockPriceVnd: listingCurrentVnd,
        mode: 'offer',
        referenceOffers: result?.allOffers,
        implausibleOfferIds,
        minValidPriceVnd,
        referenceTimestampMs: anchorMs,
        currency: inspectCurrency,
      });
      return {
        audit: {
          ...offerAudit,
          cycle90d:
            marketCycleForListing.cycle90d.signal !== 'insufficient_data'
              ? marketCycleForListing.cycle90d
              : offerAudit.cycle90d,
        },
        listingScoped: true,
      };
    }

    const inStockFloorVnd =
      safeMasterMinPriceVnd > 0
        ? safeMasterMinPriceVnd
        : verdictPrices.currentPriceVnd;
    let bestInStockOrig: number | null = null;
    for (const off of inStockOffers) {
      if (
        isOfferBait(
          off,
          implausibleOfferIds,
          plausibilityOffers,
          minValidPriceVnd,
          inspectCurrency
        )
      ) {
        continue;
      }
      if (
        sanitizePriceVnd(off.price_current, inspectCurrency) !== inStockFloorVnd
      ) {
        continue;
      }
      const orig = sanitizeOriginalPriceVnd(
        off.price_original,
        inStockFloorVnd,
        inspectCurrency
      );
      if (orig > 0 && (bestInStockOrig == null || orig > bestInStockOrig)) {
        bestInStockOrig = orig;
      }
    }

    const marketAudit = evaluateOmnibusPriceAudit({
      points: priceHistory.points,
      currentPriceVnd: inStockFloorVnd,
      claimedOriginalPriceVnd: bestInStockOrig,
      currentInStockPriceVnd:
        safeMasterMinPriceVnd > 0 ? safeMasterMinPriceVnd : null,
      mode: 'market',
      referenceOffers: result?.allOffers,
      implausibleOfferIds,
      minValidPriceVnd,
      referenceTimestampMs: anchorMs,
      currency: inspectCurrency,
    });

    return {
      audit: marketAudit,
      listingScoped: false,
    };
  })();

  const tVerdictTranslator: VerdictTranslator = (key, values) =>
    tVerdict(key, values);
  const tOmnibus: OmnibusVerdictTranslator = (key, values) =>
    tVerdict(key, values);
  const inspectOmnibusCopy =
    inspectOmnibusState && inspectOmnibusState.audit.currentPriceVnd != null
      ? formatOmnibusAuditCopy(
          inspectOmnibusState.audit,
          tOmnibus,
          locale,
          inspectCurrency
        )
      : null;

  const keySpecs = (master?.key_specs || {}) as KeySpecs;
  const chipSpec =
    keySpecs.chip || master?.specifications?.hardware?.chipset || null;
  const resolvedRamGb = master ? resolveCompareRamGb(master) : null;
  const resolvedStorageGb = master ? resolveCompareStorageGb(master) : null;
  const ramSpec = keySpecs.ram || (resolvedRamGb ? `${resolvedRamGb}GB` : null);
  const storageSpec =
    keySpecs.storage ||
    (resolvedStorageGb
      ? resolvedStorageGb >= 1024
        ? `${Number((resolvedStorageGb / 1024).toFixed(1))}TB`
        : `${resolvedStorageGb}GB`
      : null);
  const resolvedBatteryMah = master ? resolveCompareBatteryMah(master) : null;
  const batterySpec =
    keySpecs.battery ||
    (resolvedBatteryMah ? `${resolvedBatteryMah} mAh` : null);
  const masterHref = master ? getMasterProductHref(master) : '/smartphones';
  const productHref = safeInternalHref(
    (master && result?.canonicalHrefs?.[master.id]) || masterHref,
    '/smartphones'
  );
  const masterDisplayName = master
    ? resolveProductDisplayName(master, locale, {
        categorySlug: inspectCategorySlug,
      })
    : '';
  const compareBtnLabel = tCompare('quickToggleAddBtn');
  const compareAriaLabel = masterDisplayName
    ? `${compareBtnLabel}: ${masterDisplayName}`
    : compareBtnLabel;
  const watchlistBtnLabel = tWatchlist('quickToggleBtnUnwatched');
  const watchlistAriaLabel = masterDisplayName
    ? `${watchlistBtnLabel}: ${masterDisplayName}`
    : watchlistBtnLabel;
  const merchantProfileHref = merchant ? safeMerchantHref(merchant.id) : null;

  return (
    <div className="bg-canvas py-[48px]" data-inspect-ssr-facade="true">
      <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
        {/* Top Hero Inspector Card */}
        <div className="rate-scoreboard-dark rate-surface-dark mb-[24px] p-[24px] lg:p-[48px]">
          <nav
            aria-label={resolvedBreadcrumbAriaLabel}
            data-testid="breadcrumb"
            className="mb-[12px]"
          >
            <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
              <li>
                <a
                  href="/"
                  data-slot="link"
                  className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
                >
                  {resolvedHomeLabel}
                </a>
              </li>
              <li aria-hidden="true" className="text-fg-secondary">
                /
              </li>
              <li aria-current="page" className="font-semibold text-fg-primary">
                {resolvedInspectLabel}
              </li>
            </ol>
          </nav>

          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
            <span className="rate-eyebrow">{t('badge')}</span>
            <details className="rate-export-menu ml-auto">
              <summary
                data-slot="button"
                className={cn(
                  buttonVariants({ variant: 'outline', size: 'sm' }),
                  'min-h-[44px] sm:min-h-9'
                )}
              >
                <CatalogUiIcon
                  name="download"
                  aria-hidden="true"
                  className="shrink-0"
                />
                {t('exportMenu')}
              </summary>
              <div className="rate-export-menu-list">
                <button type="button" data-testid="inspect-copy-md-btn">
                  {t('copyAuditMdBtn')}
                </button>
                <button type="button" data-testid="inspect-export-csv-btn">
                  {t('exportCsvBtn')}
                </button>
                <button type="button" data-testid="inspect-export-json-btn">
                  {t('exportJsonBtn')}
                </button>
                <button type="button" data-inspect-facade-control="copy-link">
                  {t('copyLinkBtn')}
                </button>
              </div>
            </details>
          </div>

          <h1 className="mt-[0px]! mb-[8px]! text-[26px]! leading-[1.2]! font-bold! text-fg-primary! sm:text-[32px]!">
            {t('title')}
          </h1>
          <p className="mb-[16px]! text-[15px]! leading-[1.6]! text-fg-secondary!">
            {t('subtitle')}
          </p>

          {/* Mode tabs & progressive camera trigger (SSR facade parity) */}
          <div className="mb-[16px] flex flex-wrap items-center gap-[8px]">
            <div
              className="flex flex-wrap items-center gap-[8px]"
              role="tablist"
              aria-label={t('badge')}
            >
              <Button
                type="button"
                id="inspect-tab-url"
                role="tab"
                aria-selected="true"
                aria-controls="inspect-panel-url"
                variant="primary"
                size="sm"
                data-testid="inspect-mode-url"
                className="min-h-[44px] max-w-full whitespace-normal text-left motion-reduce:transition-none sm:min-h-9"
              >
                <InspectIcon name="link45Deg" aria-hidden="true" />
                <span>{t('originModeUrlTab')}</span>
              </Button>
              <Button
                type="button"
                id="inspect-tab-origin"
                role="tab"
                aria-selected="false"
                aria-controls="inspect-panel-origin"
                variant="outline"
                size="sm"
                data-testid="inspect-mode-origin"
                data-inspect-facade-control="origin-mode"
                className="min-h-[44px] max-w-full whitespace-normal text-left motion-reduce:transition-none sm:min-h-9"
              >
                <InspectIcon name="shieldCheck" aria-hidden="true" />
                <span>{t('originModeCodeTab')}</span>
              </Button>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-expanded={false}
              data-testid="inspect-open-camera-btn"
              data-inspect-facade-control="open-camera"
              className="min-h-[44px] max-w-full whitespace-normal text-left motion-reduce:transition-none sm:min-h-9"
            >
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="currentColor"
                aria-hidden="true"
                className="shrink-0"
              >
                <path d="M10.5 8.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0" />
                <path d="M2 4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-1.172a2 2 0 0 1-1.414-.586l-.828-.828A2 2 0 0 0 9.172 2H6.828a2 2 0 0 0-1.414.586l-.828.828A2 2 0 0 1 3.172 4zm.5 2a.5.5 0 1 1 0-1 .5.5 0 0 1 0 1m9 2.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0" />
              </svg>
              <span>{t('originCameraBtn')}</span>
            </Button>
          </div>

          <form
            method="get"
            action="/inspect"
            data-inspect-facade-form="true"
            className="mb-[16px] grid grid-cols-1 gap-[8px] lg:grid-cols-12"
          >
            <div className="min-w-0 lg:col-span-9">
              <div className="relative flex items-center">
                <InspectIcon
                  name="link45Deg"
                  aria-hidden="true"
                  className="pointer-events-none absolute left-[14px] text-[20px] text-ink-primary"
                />
                <Input
                  type="text"
                  name="q"
                  data-inspect-facade-input="true"
                  className="h-12 pl-[42px] text-[15px]"
                  placeholder={t('inputPlaceholder')}
                  aria-label={t('inputAria')}
                  defaultValue={prefilledQuery}
                />
              </div>
            </div>
            <div className="grid lg:col-span-3">
              <Button
                type="submit"
                variant="primary"
                size="default"
                wrap
                data-inspect-facade-submit="true"
                className="min-h-12 w-full motion-reduce:transition-none"
              >
                <InspectIcon name="search" aria-hidden="true" />
                <span>{t('inspectBtn')}</span>
              </Button>
            </div>
          </form>

          {/* Sample quick-test pills */}
          <div className="flex max-w-full min-w-0 flex-nowrap items-center gap-[8px] overflow-x-auto pt-[8px] pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]">
            <span className="shrink-0 text-[13px] text-fg-secondary">
              {t('sampleLabel')}
            </span>
            {SAMPLE_AUDIT_URLS.map((s, idx) => (
              <Button
                key={s.label}
                type="button"
                variant="outline"
                size="sm"
                data-inspect-facade-sample={String(idx)}
                className="min-h-[44px] shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
              >
                {s.label}
              </Button>
            ))}
          </div>
        </div>

        <div
          id="inspect-panel-url"
          role="tabpanel"
          aria-labelledby="inspect-tab-url"
        >
          {result && (master || merchant) ? (
            <div className="grid grid-cols-1 gap-[24px] lg:grid-cols-12">
              {/* Left 8 Columns: Price Verdict, Master Product & Cross-Merchant Offers */}
              <div className="flex min-w-0 flex-col gap-[24px] lg:col-span-8">
                {/* 1. Price & Fake Discount Verdict Card */}
                {showPriceVerdictCard && (
                  <Card
                    className="p-[20px] shadow-xs sm:p-[24px]"
                    data-testid="inspect-price-verdict-card"
                  >
                    <h2 className="mt-[0px]! mb-[12px]! flex items-center gap-[8px] text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                      <InspectIcon
                        name="graphDownArrow"
                        aria-hidden="true"
                        className="shrink-0 text-ink-primary"
                      />
                      <span>{t('verdictTitle')}</span>
                    </h2>

                    <div className="flex flex-wrap items-baseline gap-x-[12px] gap-y-[8px]">
                      <span
                        className={`rate-tabular text-[26px] leading-[1.15] font-bold sm:text-[30px] ${
                          verdictPrices.currentPriceVnd > 0
                            ? 'text-ink-danger'
                            : 'text-fg-secondary'
                        }`}
                      >
                        <span className="sr-only">
                          {t('currentPriceLabel')}:{' '}
                        </span>
                        {formatPriceOrDash(
                          verdictPrices.currentPriceVnd,
                          locale,
                          inspectCurrency
                        )}
                      </span>
                      {verdictPrices.claimedOriginalVnd > 0 && (
                        <span className="rate-tabular text-[15px] font-medium text-fg-secondary line-through">
                          <span className="sr-only">
                            {t('claimedOriginalLabel')}:{' '}
                          </span>
                          {formatPriceOrDash(
                            verdictPrices.claimedOriginalVnd,
                            locale,
                            inspectCurrency
                          )}
                        </span>
                      )}
                      {offerImplausiblyLow ? (
                        <Badge
                          variant="warning"
                          className="max-w-full self-center text-left whitespace-normal"
                          data-testid="inspect-implausibly-low"
                          title={t('implausiblyLowTitle')}
                        >
                          <InspectIcon
                            name="exclamationTriangleFill"
                            aria-hidden="true"
                          />
                          {t('implausiblyLowBadge')}
                        </Badge>
                      ) : matchedOfferNonNew ? (
                        <Badge
                          variant="warning"
                          className="max-w-full self-center text-left whitespace-normal"
                          data-testid="inspect-non-new-listing"
                          title={t('nonNewListingExplain')}
                        >
                          <InspectIcon
                            name="exclamationTriangleFill"
                            aria-hidden="true"
                          />
                          {t('nonNewListingBadge')}
                        </Badge>
                      ) : discount ? (
                        (() => {
                          const badgeTone =
                            resolveInspectDiscountBadgeTone(discount);
                          if (badgeTone === 'danger') {
                            return (
                              <Badge
                                variant="danger"
                                className="max-w-full self-center text-left whitespace-normal"
                              >
                                <InspectIcon
                                  name="exclamationTriangleFill"
                                  aria-hidden="true"
                                />
                                {t('fakeSaleWarning')}
                              </Badge>
                            );
                          }
                          if (badgeTone === 'warning') {
                            return (
                              <Badge
                                variant="warning"
                                className="max-w-full self-center text-left whitespace-normal"
                              >
                                <InspectIcon
                                  name="exclamationTriangleFill"
                                  aria-hidden="true"
                                />
                                {
                                  discountVerdictCopy(
                                    tVerdictTranslator,
                                    discount,
                                    locale
                                  ).label
                                }
                              </Badge>
                            );
                          }
                          if (badgeTone === 'success') {
                            return (
                              <Badge
                                variant="success"
                                className="max-w-full self-center text-left whitespace-normal"
                              >
                                <InspectIcon
                                  name="checkCircleFill"
                                  aria-hidden="true"
                                />
                                {t('genuineDiscountBadge')}
                              </Badge>
                            );
                          }
                          return (
                            <Badge
                              variant="secondary"
                              className="max-w-full self-center text-left whitespace-normal"
                            >
                              {discount.verdict === 'genuine_deal'
                                ? t('limitedPriceHistoryBadge')
                                : discountVerdictCopy(
                                    tVerdictTranslator,
                                    discount,
                                    locale
                                  ).label}
                            </Badge>
                          );
                        })()
                      ) : matchedOfferUnavailable ? (
                        <Badge
                          variant="secondary"
                          className="max-w-full self-center text-left whitespace-normal"
                          data-testid="inspect-unavailable"
                          title={tOffers('offersUnavailableTitle')}
                        >
                          {matchedOffer?.availability === 'discontinued'
                            ? tOffers('offersDiscontinuedBadge')
                            : tOffers('offersUnavailableBadge')}
                        </Badge>
                      ) : null}
                    </div>

                    {matchedOfferNonNew ? (
                      <p className="mt-[8px] mb-[0px]! text-[13px] leading-[1.5] text-fg-secondary">
                        {t('nonNewListingExplain')}
                      </p>
                    ) : (
                      discount?.explanation && (
                        <p className="mt-[8px] mb-[0px]! text-[13px] leading-[1.5] text-fg-secondary">
                          {discount.verdict === 'genuine_deal' &&
                          resolveInspectDiscountBadgeTone(discount) ===
                            'secondary'
                            ? t('limitedPriceHistoryExplain')
                            : discountVerdictCopy(
                                tVerdictTranslator,
                                discount,
                                locale
                              ).explanation}
                        </p>
                      )
                    )}

                    <div className="mt-[16px] grid grid-cols-1 gap-[10px] sm:grid-cols-3">
                      <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                        <div className="mb-[2px] text-[12px] text-fg-secondary">
                          {inspectOmnibusCopy &&
                          inspectOmnibusState &&
                          inspectOmnibusState.audit.windowStatus !==
                            'omnibus_30d_certified' &&
                          inspectOmnibusCopy.floorPriceText !== '-'
                            ? inspectOmnibusCopy.colFloorTitle
                            : t('statFloor30dLabel')}
                        </div>
                        <div
                          className={`rate-tabular text-[15px] font-bold ${
                            inspectOmnibusCopy &&
                            inspectOmnibusCopy.floorPriceText !== '-'
                              ? 'text-fg-primary'
                              : 'text-fg-secondary'
                          }`}
                        >
                          {inspectOmnibusCopy
                            ? inspectOmnibusCopy.floorPriceText
                            : '-'}
                        </div>
                        {inspectOmnibusCopy &&
                          inspectOmnibusCopy.floorPriceText !== '-' && (
                            <div
                              className={`mt-[2px] text-[12px] leading-[1.35] ${
                                inspectOmnibusCopy.floorDeltaTone === 'good'
                                  ? 'font-medium text-ink-success'
                                  : inspectOmnibusCopy.floorDeltaTone === 'bad'
                                    ? 'font-medium text-ink-danger'
                                    : 'text-fg-secondary'
                              }`}
                            >
                              {inspectOmnibusCopy.floorDeltaText}
                            </div>
                          )}
                        {inspectOmnibusCopy &&
                          inspectOmnibusCopy.floorDisclaimerText && (
                            <div className="mt-[2px] text-[12px] leading-[1.35] text-fg-secondary">
                              {inspectOmnibusCopy.floorDisclaimerText}
                            </div>
                          )}
                      </div>

                      <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                        <div className="mb-[2px] text-[12px] text-fg-secondary">
                          {t('statHistoricalLowLabel')}
                        </div>
                        <div
                          className={`rate-tabular text-[15px] font-bold ${
                            verdictPrices.historicalLowVnd > 0
                              ? 'text-ink-success'
                              : 'text-fg-secondary'
                          }`}
                        >
                          {formatPriceOrDash(
                            verdictPrices.historicalLowVnd,
                            locale,
                            inspectCurrency
                          )}
                        </div>
                      </div>

                      <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[10px]">
                        <div className="mb-[2px] text-[12px] text-fg-secondary">
                          {t('statHistoricalHighLabel')}
                        </div>
                        <div
                          className={`rate-tabular text-[15px] font-bold ${
                            verdictPrices.historicalHighVnd > 0
                              ? 'text-fg-primary'
                              : 'text-fg-secondary'
                          }`}
                        >
                          {formatPriceOrDash(
                            verdictPrices.historicalHighVnd,
                            locale,
                            inspectCurrency
                          )}
                        </div>
                      </div>
                    </div>

                    {((matchedGenuineDeal &&
                      sanitizePriceVnd(
                        matchedGenuineDeal.priceCurrent,
                        genuineDealCurrency
                      ) > 0) ||
                      matchedFakeTrap ||
                      (matchedPriceSpread &&
                        sanitizePriceVnd(
                          matchedPriceSpread.spreadVnd,
                          priceSpreadCurrency
                        ) > 0)) && (
                      <div
                        className="mt-[14px] flex flex-wrap items-center justify-between gap-x-[12px] gap-y-[6px] border-t-[1px] border-t-solid border-t-border-subtle pt-[12px] text-[13px] text-fg-secondary"
                        data-testid="inspect-deal-radar-verdict"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-x-[10px] gap-y-[4px]">
                          {matchedGenuineDeal &&
                            sanitizePriceVnd(
                              matchedGenuineDeal.priceCurrent,
                              genuineDealCurrency
                            ) > 0 && (
                              <span className="font-medium text-fg-primary">
                                {t(genuinePillKey, {
                                  pct: formatPlainPercent(
                                    matchedGenuineDeal.savingsVsMedianPct,
                                    locale
                                  ),
                                  platform:
                                    matchedGenuineDeal.platform.toUpperCase(),
                                  price:
                                    genuineDealCurrency === 'PCT'
                                      ? formatListingPrice(
                                          sanitizePriceVnd(
                                            matchedGenuineDeal.priceCurrent,
                                            genuineDealCurrency
                                          ),
                                          genuineDealCurrency,
                                          locale
                                        )
                                      : formatNumber(
                                          sanitizePriceVnd(
                                            matchedGenuineDeal.priceCurrent,
                                            genuineDealCurrency
                                          ),
                                          locale
                                        ),
                                })}
                              </span>
                            )}
                          {matchedFakeTrap && (
                            <span className="font-medium text-ink-danger">
                              {t('radarFakePill', {
                                pct: formatPlainPercent(
                                  matchedFakeTrap.fakeMarkupPct,
                                  locale
                                ),
                                platform:
                                  matchedFakeTrap.platform.toUpperCase(),
                              })}
                            </span>
                          )}
                          {matchedPriceSpread &&
                            sanitizePriceVnd(
                              matchedPriceSpread.spreadVnd,
                              priceSpreadCurrency
                            ) > 0 && (
                              <span>
                                {t(
                                  priceSpreadCurrency === 'PCT'
                                    ? 'radarSpreadPillCurrency'
                                    : 'radarSpreadPill',
                                  {
                                    pct: formatPlainPercent(
                                      matchedPriceSpread.spreadPct,
                                      locale
                                    ),
                                    vnd:
                                      priceSpreadCurrency === 'PCT'
                                        ? formatListingPrice(
                                            sanitizePriceVnd(
                                              matchedPriceSpread.spreadVnd,
                                              priceSpreadCurrency
                                            ),
                                            priceSpreadCurrency,
                                            locale
                                          )
                                        : formatNumber(
                                            sanitizePriceVnd(
                                              matchedPriceSpread.spreadVnd,
                                              priceSpreadCurrency
                                            ),
                                            locale
                                          ),
                                    cheapest: (
                                      matchedPriceSpread.cheapestPlatform ?? ''
                                    ).toUpperCase(),
                                    priciest: (
                                      matchedPriceSpread.priciestPlatform ?? ''
                                    ).toUpperCase(),
                                  }
                                )}
                              </span>
                            )}
                        </div>
                        <a
                          href="/deals"
                          data-slot="link"
                          className="inline-flex min-h-[44px] shrink-0 items-center text-[13px] font-semibold text-ink-primary no-underline transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:min-h-[24px]"
                        >
                          {t('openDealRadarLink')}
                        </a>
                      </div>
                    )}

                    {inspectOmnibusCopy && inspectOmnibusState && (
                      <details
                        className="group mt-[14px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated"
                        data-testid="inspect-omnibus-audit-card"
                      >
                        <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-[8px] px-[14px] py-[10px] text-[13px] font-semibold text-fg-primary select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[40px] [&::-webkit-details-marker]:hidden">
                          <span className="flex items-center gap-[8px]">
                            <InspectIcon
                              name="shieldCheck"
                              aria-hidden="true"
                              className="shrink-0 text-ink-primary"
                            />
                            <span>{t('cycleDetailsSummary')}</span>
                          </span>
                          <span
                            aria-hidden="true"
                            className="text-[11px] text-fg-secondary transition-transform duration-150 group-open:rotate-180 motion-reduce:transition-none"
                          >
                            ▾
                          </span>
                        </summary>

                        <div className="border-t-[1px] border-t-solid border-t-border-subtle px-[14px] pt-[12px] pb-[14px]">
                          <div className="mb-[10px] flex flex-wrap items-center justify-between gap-[8px]">
                            <div className="text-[13px] text-fg-secondary">
                              {inspectOmnibusState.listingScoped &&
                              explicitMatchedOffer
                                ? (() => {
                                    const resolvedMerchantName =
                                      explicitMatchedOffer.merchant?.name ||
                                      merchant?.name ||
                                      t('unknownShop');
                                    const scopeParts = t(
                                      'omnibusScopeListing',
                                      {
                                        merchant: '\u0000',
                                        platform:
                                          resolveOfferPlatform(
                                            explicitMatchedOffer
                                          ).toUpperCase(),
                                      }
                                    ).split('\u0000');
                                    return (
                                      <>
                                        {scopeParts[0]}
                                        <ContentText
                                          text={resolvedMerchantName}
                                          locale={locale}
                                        />
                                        {scopeParts[1] ?? ''}
                                      </>
                                    );
                                  })()
                                : t('omnibusScopeProduct')}
                            </div>
                            <Badge
                              data-testid="inspect-omnibus-window-badge"
                              variant={
                                inspectOmnibusCopy.statusBadgeTone === 'good'
                                  ? 'success'
                                  : inspectOmnibusCopy.statusBadgeTone === 'bad'
                                    ? 'danger'
                                    : inspectOmnibusCopy.statusBadgeTone ===
                                        'warn'
                                      ? 'warning'
                                      : 'secondary'
                              }
                              className="max-w-full text-left whitespace-normal"
                            >
                              {inspectOmnibusCopy.statusBadgeText}
                            </Badge>
                          </div>

                          <div className="grid grid-cols-1 gap-[10px] md:grid-cols-3">
                            <div>
                              <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]">
                                <div className="mb-[4px] text-[13px] text-fg-secondary">
                                  {inspectOmnibusCopy.colCurrentTitle}
                                </div>
                                <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                                  <span className="rate-tabular text-[15px] font-bold text-ink-danger">
                                    {inspectOmnibusCopy.currentPriceText}
                                  </span>
                                  {inspectOmnibusCopy.claimedBadgeText && (
                                    <Badge variant="warning">
                                      {inspectOmnibusCopy.claimedBadgeText}
                                    </Badge>
                                  )}
                                </div>
                                <div
                                  className={`text-[13px] ${
                                    inspectOmnibusCopy.currentSubTone === 'bad'
                                      ? 'font-semibold text-ink-danger'
                                      : inspectOmnibusCopy.currentSubTone ===
                                          'good'
                                        ? 'text-ink-success'
                                        : 'text-fg-secondary'
                                  }`}
                                >
                                  {inspectOmnibusCopy.currentSubText}
                                </div>
                              </div>
                            </div>

                            <div>
                              <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]">
                                <div className="mb-[4px] text-[13px] text-fg-secondary">
                                  {inspectOmnibusCopy.colFloorTitle}
                                </div>
                                <div className="rate-tabular mb-[4px] text-[15px] font-bold text-fg-primary">
                                  {inspectOmnibusCopy.floorPriceText}
                                </div>
                                <div
                                  className={`text-[13px] ${
                                    inspectOmnibusCopy.floorDeltaTone === 'good'
                                      ? 'font-semibold text-ink-success'
                                      : inspectOmnibusCopy.floorDeltaTone ===
                                          'bad'
                                        ? 'font-semibold text-ink-danger'
                                        : 'text-fg-secondary'
                                  }`}
                                >
                                  {inspectOmnibusCopy.floorDeltaText}
                                </div>
                                {inspectOmnibusCopy.floorDisclaimerText && (
                                  <div className="mt-[4px] text-[13px] text-fg-secondary">
                                    {inspectOmnibusCopy.floorDisclaimerText}
                                  </div>
                                )}
                              </div>
                            </div>

                            <div>
                              <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]">
                                <div className="mb-[4px] text-[13px] text-fg-secondary">
                                  {inspectOmnibusCopy.colCycleTitle}
                                </div>
                                <div
                                  data-testid="inspect-omnibus-cycle-signal"
                                  className={`mb-[4px] font-bold ${
                                    inspectOmnibusCopy.cycleValueTone === 'good'
                                      ? 'text-ink-success'
                                      : inspectOmnibusCopy.cycleValueTone ===
                                          'bad'
                                        ? 'text-ink-danger'
                                        : 'text-fg-primary'
                                  }`}
                                >
                                  {inspectOmnibusCopy.cycleValueText}
                                </div>
                                <div className="text-[13px] text-fg-secondary">
                                  {inspectOmnibusCopy.cycleSubText}
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      </details>
                    )}
                  </Card>
                )}

                {/* 2. Canonical Master Product Card */}
                {master && (
                  <Card className="p-[20px] shadow-xs sm:p-[24px]">
                    <div className="mb-[16px] flex flex-wrap items-start justify-between gap-[12px]">
                      <div className="min-w-0">
                        <Badge variant="default" className="mb-[8px]">
                          {t('masterProductSection')}
                        </Badge>
                        <h3 className="mt-[0px]! mb-[4px]! text-[22px]! leading-[1.25]! font-bold! text-fg-primary!">
                          {masterDisplayName}
                        </h3>
                        <div className="text-[13px] text-fg-secondary">
                          {t('specModelKey')}:{' '}
                          <code className="rounded-[4px] bg-elevated px-[5px] py-[1px] font-mono text-[12px] text-fg-primary">
                            {master.model_key}
                          </code>{' '}
                          | {t('specBrand')}:{' '}
                          <strong className="text-fg-primary">
                            {master.brand}
                          </strong>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-[8px]">
                        <div className="inline-flex flex-wrap items-center gap-[4px]">
                          {!isOrganization && watchableMinPriceVnd <= 0 && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              title={tWatchlist('quickToggleTitleUnwatched')}
                              aria-label={watchlistAriaLabel}
                              aria-pressed={false}
                              data-inspect-facade-control="watchlist"
                            >
                              <span>{watchlistBtnLabel}</span>
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            title={tCompare('quickToggleAddTitle')}
                            aria-label={compareAriaLabel}
                            aria-pressed={false}
                            data-inspect-facade-control="compare"
                          >
                            <span>{compareBtnLabel}</span>
                          </Button>
                        </div>
                        {!isOrganization && watchableMinPriceVnd > 0 && (
                          <div className="relative inline-block">
                            <Button
                              type="button"
                              variant="outline-primary"
                              size="default"
                              aria-expanded={false}
                              title={tWatchlist('btnTitle')}
                              data-inspect-facade-control="price-watch"
                            >
                              {tWatchlist('btnWatch')}
                            </Button>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Quick Key Specs Strip */}
                    <div className="mb-[16px] grid grid-cols-1 gap-[8px] sm:grid-cols-2 md:grid-cols-3">
                      {chipSpec && (
                        <div>
                          <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-[13px] text-fg-primary">
                            <InspectIcon
                              name="cpu"
                              aria-hidden="true"
                              className="mr-[4px] inline-block text-ink-primary"
                            />
                            <strong>{t('specChip')}:</strong>{' '}
                            <SpecText text={chipSpec} locale={locale} />
                          </div>
                        </div>
                      )}
                      {(ramSpec || storageSpec) && (
                        <div>
                          <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-[13px] text-fg-primary">
                            <strong>RAM/ROM:</strong>{' '}
                            {[ramSpec, storageSpec].filter(Boolean).join(' / ')}
                          </div>
                        </div>
                      )}
                      {batterySpec && (
                        <div>
                          <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-[13px] text-fg-primary">
                            <strong>{t('specBattery')}:</strong>{' '}
                            <SpecText text={batterySpec} locale={locale} />
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[14px]">
                      <div className="flex flex-wrap items-center gap-[8px]">
                        <StarRating
                          value={masterUserRating}
                          count={
                            masterUserRating > 0
                              ? resolveEffectiveReviewCount(master)
                              : null
                          }
                          size="sm"
                          emptyLabel={t('userNoScore')}
                        />
                        <ExpertStarRating
                          score10={masterExpertRating10}
                          size="sm"
                          isAutomatedBenchmark={isRecordAutomatedBenchmarkOnly(
                            master
                          )}
                          emptyLabel={`${t(isRecordAutomatedBenchmarkOnly(master) ? 'automatedBenchmarkLabel' : 'expertLabel')} ${t('expertNoScore')}`}
                        />
                        {!suppressRetailPriceVerdict && (
                          <RadarBadge signal={radarSignal} />
                        )}
                      </div>
                      <Button
                        variant="primary"
                        size="sm"
                        wrap
                        className="min-h-[44px] motion-reduce:transition-none sm:min-h-9"
                        asChild
                      >
                        <a href={productHref}>
                          <span>{t('viewFullSpecsBtn')}</span>
                          <InspectIcon name="arrowRight" aria-hidden="true" />
                        </a>
                      </Button>
                    </div>
                  </Card>
                )}

                {/* 3. Cross-Merchant Offers Table */}
                {!isOrganization &&
                  result.allOffers &&
                  result.allOffers.length > 0 && (
                    <Card
                      data-testid="inspect-offers-card"
                      className={`p-[20px] shadow-xs sm:p-[24px]${
                        showPriceVerdictCard || master
                          ? ' [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_360px]'
                          : ''
                      }`}
                    >
                      <h3
                        id="inspect-offers-heading"
                        className="mt-[0px]! mb-[14px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!"
                      >
                        {t('offersTableTitle')} ({result.allOffers.length})
                      </h3>
                      <TableContainer
                        role="region"
                        tabIndex={0}
                        aria-labelledby="inspect-offers-heading"
                        className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                      >
                        <table className="w-full border-collapse text-left text-[13px] text-fg-primary">
                          <caption className="sr-only">
                            {t('offersTableTitle')}
                          </caption>
                          <thead>
                            <tr className="border-b-[1px] border-solid border-border-subtle bg-elevated">
                              <th
                                scope="col"
                                className="px-[12px] py-[10px] text-[13px] font-semibold text-fg-primary"
                              >
                                {t('colMerchant')}
                              </th>
                              <th
                                scope="col"
                                className="px-[12px] py-[10px] text-[13px] font-semibold text-fg-primary"
                              >
                                {t('colListingTitle')}
                              </th>
                              <th
                                scope="col"
                                className="px-[12px] py-[10px] text-[13px] font-semibold text-fg-primary"
                              >
                                {t('colCurrentPrice')}
                              </th>
                              <th
                                scope="col"
                                className="px-[12px] py-[10px] text-[13px] font-semibold text-fg-primary"
                              >
                                {t('colOriginalPrice')}
                              </th>
                              <th
                                scope="col"
                                className="px-[12px] py-[10px] text-[13px] font-semibold text-fg-primary"
                              >
                                {t('colAction')}
                              </th>
                            </tr>
                          </thead>
                          <tbody>
                            {listedOffers.map((offer) => {
                              const offerMerchantHref = safeMerchantHref(
                                offer.merchant?.id
                              );
                              const offerCurrency =
                                offer.currency ?? inspectCurrency;
                              const safeOfferOrig = sanitizeOriginalPriceVnd(
                                offer.price_original,
                                offer.price_current,
                                offerCurrency
                              );
                              return (
                                <tr
                                  key={offer.id}
                                  className="border-b-[1px] border-solid border-border-subtle last:border-b-0"
                                >
                                  <th
                                    scope="row"
                                    data-label={t('colMerchant')}
                                    className="overflow-hidden px-[12px] py-[10px] text-left align-middle font-normal max-[991.98px]:flex max-[991.98px]:items-center max-[991.98px]:justify-between max-[991.98px]:gap-[12px] max-[991.98px]:border-b-[1px] max-[991.98px]:border-solid max-[991.98px]:border-border-subtle max-[991.98px]:before:shrink-0 max-[991.98px]:before:text-[13px] max-[991.98px]:before:font-semibold max-[991.98px]:before:uppercase max-[991.98px]:before:content-[attr(data-label)] lg:overflow-visible"
                                  >
                                    <div className="flex items-center gap-[10px]">
                                      <SsrMerchantAvatar
                                        name={
                                          offer.merchant?.name ||
                                          t('unknownShop')
                                        }
                                        platform={resolveOfferPlatform(offer)}
                                        logoUrl={resolveOfferMerchantLogoUrl(
                                          offer,
                                          merchant
                                        )}
                                      />
                                      <div className="min-w-0">
                                        <div className="font-semibold text-fg-primary">
                                          {offer.merchant?.name ? (
                                            <ContentText
                                              text={offer.merchant.name}
                                              locale={locale}
                                            />
                                          ) : (
                                            t('unknownShop')
                                          )}
                                        </div>
                                        <div className="mt-[4px]">
                                          <Badge
                                            variant="secondary"
                                            className="uppercase"
                                          >
                                            {resolveOfferPlatform(offer)}
                                          </Badge>
                                        </div>
                                      </div>
                                    </div>
                                  </th>
                                  <td
                                    data-label={t('colListingTitle')}
                                    className="overflow-hidden px-[12px] py-[10px] align-middle text-[13px] break-words text-fg-secondary lg:overflow-visible"
                                    lang={contentLang(offer.title, locale)}
                                  >
                                    {offer.title}
                                  </td>
                                  <td
                                    data-label={t('colCurrentPrice')}
                                    className={`rate-tabular overflow-hidden px-[12px] py-[10px] align-middle font-bold lg:overflow-visible ${
                                      sanitizePriceVnd(
                                        offer.price_current,
                                        offerCurrency
                                      ) > 0
                                        ? 'text-ink-danger'
                                        : 'text-fg-secondary'
                                    }`}
                                  >
                                    {formatPriceOrDash(
                                      offer.price_current,
                                      locale,
                                      offerCurrency
                                    )}
                                    {isOfferBait(
                                      offer,
                                      implausibleOfferIds,
                                      plausibilityOffers,
                                      inspectOfferFloorVnd,
                                      offerCurrency
                                    ) && (
                                      <div className="mt-[4px]">
                                        <Badge
                                          variant="warning"
                                          className="max-w-full text-left whitespace-normal"
                                          data-testid="inspect-offer-implausibly-low"
                                          title={t('implausiblyLowTitle')}
                                        >
                                          {t('implausiblyLowBadge')}
                                        </Badge>
                                      </div>
                                    )}
                                    {isOfferUnavailable(offer) && (
                                      <div className="mt-[4px]">
                                        <Badge
                                          variant="secondary"
                                          className="max-w-full text-left whitespace-normal"
                                          data-testid="inspect-offer-unavailable"
                                          title={tOffers(
                                            'offersUnavailableTitle'
                                          )}
                                        >
                                          {offer.availability === 'discontinued'
                                            ? tOffers('offersDiscontinuedBadge')
                                            : tOffers('offersUnavailableBadge')}
                                        </Badge>
                                      </div>
                                    )}
                                  </td>
                                  <td
                                    data-label={t('colOriginalPrice')}
                                    className={`rate-tabular overflow-hidden px-[12px] py-[10px] align-middle text-[13px] text-fg-secondary lg:overflow-visible ${
                                      safeOfferOrig > 0 ? 'line-through' : ''
                                    }`}
                                  >
                                    {formatPriceOrDash(
                                      safeOfferOrig,
                                      locale,
                                      offerCurrency
                                    )}
                                  </td>
                                  <td
                                    data-label={t('colAction')}
                                    className="overflow-hidden px-[12px] py-[10px] align-middle lg:overflow-visible"
                                  >
                                    {offerMerchantHref && (
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        wrap
                                        className="min-h-[44px] motion-reduce:transition-none sm:min-h-9"
                                        asChild
                                      >
                                        <a href={offerMerchantHref}>
                                          {t('auditShopBtn')}
                                        </a>
                                      </Button>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </TableContainer>
                    </Card>
                  )}
              </div>

              {/* Right 4 Columns: Merchant Profile & Review Breakdown */}
              <div className="flex min-w-0 flex-col gap-[24px] lg:col-span-4">
                {merchant && (
                  <Card className="p-[20px] shadow-xs sm:p-[24px]">
                    <div className="mb-[16px] flex items-center gap-[8px]">
                      <h3 className="m-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                        {t('merchantAuditSection')}
                      </h3>
                    </div>

                    <div className="mb-[16px] flex items-center gap-[12px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
                      <SsrMerchantAvatar
                        name={merchant.name || t('unknownShop')}
                        platform={merchant.platform || 'shopee'}
                        logoUrl={extractMerchantLogoUrl(merchant)}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="mb-[4px] text-[17px] font-bold text-fg-primary">
                          <ContentText text={merchant.name} locale={locale} />
                        </div>
                        <div className="flex flex-wrap items-center gap-[8px] text-[13px] text-fg-secondary">
                          <Badge variant="default" className="uppercase">
                            {merchant.platform}
                          </Badge>
                          {merchant.is_official && (
                            <Badge variant="brand">{t('officialStore')}</Badge>
                          )}
                        </div>
                        {merchant.platform_shop_id && (
                          <div className="mt-[4px] truncate text-[12px] text-fg-secondary/80">
                            ID: {merchant.platform_shop_id}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="mb-[16px]">
                      <div className="mb-[4px] flex flex-wrap items-baseline justify-between gap-x-[8px] gap-y-[2px] text-[13px]">
                        <span className="text-fg-secondary">
                          {t('dosafeRiskLabel')}
                        </span>
                        {dosafeDisplay == null ? (
                          <span className="text-fg-secondary">
                            {t('reviewRiskNoData')}
                          </span>
                        ) : (
                          <strong
                            className={`rate-tabular ${dosafeTailwind?.textClass ?? ''}`}
                          >
                            {t(resolveRiskLevelKey(dosafeDisplay.score))} ·{' '}
                            {Number(dosafeDisplay.score).toFixed(0)}/100
                          </strong>
                        )}
                      </div>
                      {dosafeDisplay != null && (
                        <div
                          role="progressbar"
                          aria-label={t('dosafeRiskLabel')}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round(
                            Number(dosafeDisplay.score)
                          )}
                          className="h-[8px] w-full overflow-hidden rounded-[6px] bg-elevated"
                        >
                          <div
                            className={`h-full rounded-[6px] transition-[width] duration-200 motion-reduce:transition-none ${dosafeTailwind?.barClass ?? ''}`}
                            style={{ width: `${dosafeDisplay.widthPct}%` }}
                          />
                        </div>
                      )}
                    </div>

                    {pricingRisk != null && (
                      <div
                        className="mb-[16px]"
                        data-testid="inspect-pricing-risk"
                      >
                        <div className="mb-[4px] flex flex-wrap items-baseline justify-between gap-x-[8px] gap-y-[2px] text-[13px]">
                          <span className="text-fg-secondary">
                            {t('pricingRiskLabel')}
                          </span>
                          <strong
                            className={`rate-tabular ${pricingRiskTailwind?.textClass ?? ''}`}
                          >
                            {t(resolveRiskLevelKey(pricingRisk.score))} ·{' '}
                            {pricingRisk.score}/100
                          </strong>
                        </div>
                        <div
                          role="progressbar"
                          aria-label={t('pricingRiskLabel')}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round(pricingRisk.score)}
                          className="h-[8px] w-full overflow-hidden rounded-[6px] bg-elevated"
                        >
                          <div
                            className={`h-full rounded-[6px] transition-[width] duration-200 motion-reduce:transition-none ${pricingRiskTailwind?.barClass ?? ''}`}
                            style={{
                              width: `${Math.min(100, Math.max(4, pricingRisk.score))}%`,
                            }}
                          />
                        </div>
                        {pricingRiskReason && (
                          <div className="mt-[4px] text-[12px] text-fg-secondary">
                            {pricingRiskReason}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="mb-[24px]">
                      <div className="mb-[4px] flex flex-wrap items-baseline justify-between gap-x-[8px] gap-y-[2px] text-[13px]">
                        <span className="text-fg-secondary">
                          {t('reviewRiskLabel')}
                        </span>
                        {reviewRiskDisplay == null ? (
                          <span className="text-fg-secondary">
                            {t('reviewRiskNoData')}
                          </span>
                        ) : (
                          <strong
                            className={`rate-tabular ${reviewRiskTailwind?.textClass ?? ''}`}
                          >
                            {t(resolveRiskLevelKey(reviewRiskDisplay.score))} ·{' '}
                            {reviewRiskDisplay.score}/100
                          </strong>
                        )}
                      </div>
                      {reviewRiskDisplay != null && (
                        <div
                          role="progressbar"
                          aria-label={t('reviewRiskLabel')}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round(
                            Number(reviewRiskDisplay.score)
                          )}
                          className="h-[8px] w-full overflow-hidden rounded-[6px] bg-elevated"
                        >
                          <div
                            className={`h-full rounded-[6px] transition-[width] duration-200 motion-reduce:transition-none ${reviewRiskTailwind?.barClass ?? ''}`}
                            style={{ width: `${reviewRiskDisplay.widthPct}%` }}
                          />
                        </div>
                      )}
                    </div>

                    {merchantProfileHref && (
                      <Button
                        variant="outline-primary"
                        size="default"
                        wrap
                        asChild
                        className="min-h-[44px] w-full motion-reduce:transition-none sm:min-h-10"
                      >
                        <a href={merchantProfileHref}>
                          <InspectIcon name="shieldCheck" aria-hidden="true" />
                          {t('viewMerchantProfileBtn')}
                        </a>
                      </Button>
                    )}
                  </Card>
                )}

                {reviewTaxonomyDisplay && (
                  <Card
                    data-testid="inspect-review-taxonomy-card"
                    className={`p-[20px] shadow-xs sm:p-[24px]${
                      merchant
                        ? ' [@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_320px]'
                        : ''
                    }`}
                  >
                    <div className="mb-[16px] flex items-center gap-[8px]">
                      <InspectIcon
                        name="shieldExclamation"
                        aria-hidden="true"
                        className="shrink-0 text-[20px] text-ink-primary"
                      />
                      <h3 className="m-[0px]! text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                        {t('reviewTaxonomySection')}
                      </h3>
                    </div>

                    {reviewTaxonomyDisplay.hasAnalyzedReviews ? (
                      <div className="flex flex-col gap-[12px] text-[13px]">
                        <div
                          role="img"
                          aria-label={t('reviewBarAria')}
                          className="flex h-[10px] w-full overflow-hidden rounded-[9999px] bg-elevated"
                        >
                          {reviewBarWidths.authenticPct > 0 && (
                            <div
                              className="h-full bg-ink-success"
                              style={{
                                width: `${reviewBarWidths.authenticPct}%`,
                              }}
                            />
                          )}
                          {reviewBarWidths.suspiciousPct > 0 && (
                            <div
                              className="h-full bg-ink-warning"
                              style={{
                                width: `${reviewBarWidths.suspiciousPct}%`,
                              }}
                            />
                          )}
                          {reviewBarWidths.fakePct > 0 && (
                            <div
                              className="h-full bg-ink-danger"
                              style={{ width: `${reviewBarWidths.fakePct}%` }}
                            />
                          )}
                        </div>

                        <div className="flex flex-col gap-[8px]">
                          <div className="flex items-center justify-between gap-[8px]">
                            <span className="flex items-center gap-[8px] text-fg-secondary">
                              <span
                                aria-hidden="true"
                                className="h-[8px] w-[8px] shrink-0 rounded-[9999px] bg-ink-success"
                              />
                              <span>{t('authenticLabel')}</span>
                            </span>
                            <strong className="rate-tabular text-fg-primary">
                              {reviewTaxonomyDisplay.authenticPctText}
                            </strong>
                          </div>
                          <div className="flex items-center justify-between gap-[8px]">
                            <span className="flex items-center gap-[8px] text-fg-secondary">
                              <span
                                aria-hidden="true"
                                className="h-[8px] w-[8px] shrink-0 rounded-[9999px] bg-ink-warning"
                              />
                              <span>{t('coinSpamLabel')}</span>
                            </span>
                            <strong className="rate-tabular text-fg-primary">
                              {reviewTaxonomyDisplay.suspiciousPctText}
                            </strong>
                          </div>
                          <div className="flex items-center justify-between gap-[8px]">
                            <span className="flex items-center gap-[8px] text-fg-secondary">
                              <span
                                aria-hidden="true"
                                className="h-[8px] w-[8px] shrink-0 rounded-[9999px] bg-ink-danger"
                              />
                              <span>{t('seedingFakeLabel')}</span>
                            </span>
                            <strong className="rate-tabular text-fg-primary">
                              {reviewTaxonomyDisplay.fakePctText}
                            </strong>
                          </div>
                        </div>

                        {reviewTaxonomyDisplay.aiSummary && (
                          <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[10px] text-fg-secondary">
                            <SsrAnalyzerText
                              text={reviewTaxonomyDisplay.aiSummary}
                              locale={locale}
                            />
                          </div>
                        )}

                        <div className="border-t-[1px] border-t-solid border-t-border-subtle pt-[10px] text-[12px] text-fg-secondary">
                          {t('reviewsCheckedFooter', {
                            count: reviewTaxonomyDisplay.totalAnalyzed,
                          })}
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-col gap-[10px] text-[13px]">
                        <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] text-fg-secondary">
                          {t('reviewRiskNoData')}
                        </div>
                        <div className="border-t-[1px] border-t-solid border-t-border-subtle pt-[10px] text-[12px] text-fg-secondary">
                          {t('reviewsCheckedFooter', { count: 0 })}
                        </div>
                      </div>
                    )}
                  </Card>
                )}
              </div>
            </div>
          ) : (
            <Card className="p-[32px] text-center shadow-xs sm:p-[48px]">
              <h2 className="mt-[0px]! mb-[8px]! text-[22px]! leading-[1.25]! font-bold! text-fg-primary!">
                {t('notFoundTitle')}
              </h2>
              <p className="mb-[24px]! text-[14px]! text-fg-secondary!">
                {t('notFoundDesc')}
              </p>
              {result?.suggestions && result.suggestions.length > 0 && (
                <div className="flex flex-wrap justify-center gap-[8px]">
                  {result.suggestions.map((item) => {
                    const itemHref = safeInternalHref(
                      result.canonicalHrefs?.[item.id] ??
                        getMasterProductHref(item),
                      '/smartphones'
                    );
                    return (
                      <Button
                        key={item.id}
                        variant="outline-primary"
                        size="sm"
                        wrap
                        className="min-h-[44px] motion-reduce:transition-none sm:min-h-9"
                        asChild
                      >
                        <a href={itemHref}>
                          {formatSuggestionLabel(
                            resolveProductDisplayName(item, locale, {
                              categorySlug: getMasterProductCategorySlug(item),
                            }),
                            item.min_price,
                            locale,
                            resolveListingPriceCurrency({
                              categorySlug: getMasterProductCategorySlug(item),
                              metadata: item.metadata,
                            })
                          )}
                        </a>
                      </Button>
                    );
                  })}
                </div>
              )}
            </Card>
          )}
        </div>
        <div
          id="inspect-panel-origin"
          role="tabpanel"
          aria-labelledby="inspect-tab-origin"
          hidden
        />
      </div>
    </div>
  );
}
