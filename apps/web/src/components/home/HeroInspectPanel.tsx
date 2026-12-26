'use client';

import React, { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
} from '@/lib/merchant-risk-tone';
import { discountVerdictCopy } from '@/lib/discount-verdict-copy';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  IMPLAUSIBLY_LOW_RATIO,
  MINIMUM_DEVICE_PRICE_FLOOR_VND,
  MINIMUM_EARBUDS_PRICE_FLOOR_VND,
  implausiblyLowOfferIds,
  isImplausiblyLowPrice,
  isOfferImplausiblyLowAgainstInStock,
  minimumListingPriceVnd,
  normalizeOfferId,
  plausibleMinPrice,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  isOfferCurrent,
  isOfferNonNew,
  isOfferUnavailable,
  type OfferAvailability,
} from '@/lib/product-market-stats';
import {
  firstImageUrl,
  getMasterProductCategorySlug,
  getMasterProductHref,
  resolveListingPriceCurrency,
  usableImageUrls,
} from '@/lib/rate-domain-shell';
import type {
  OfferDiscountAnalysis,
  UrlInspectionResult,
} from '@/lib/rate-domain';
import RadarBadge from '@/components/radar/RadarBadge';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import { getRadarSignal } from '@/lib/deal-radar-client';
import { HomeSpriteIcon } from './HomeIcon';
import ContentText from '@/components/elementary/ContentText';
import ProductImage from '@/components/elementary/ProductImage';
import {
  formatNumber,
  formatPlainPercent,
  toFormatLocale,
} from '@/lib/locale-format';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  MAX_HERO_INSPECT_INPUT_LENGTH,
  MAX_HERO_QUERY_LENGTH,
  formatHeroInspectorPriceVnd,
  readBoundedHeroJson,
  readSafeResponseHeader,
  resolveHeroItemEntityType,
  resolveHeroMerchantTrustBadge,
  resolveHeroProductDisplayName,
  sanitizeHeroId,
  sanitizeHeroInspectInput,
  sanitizeHeroInspectorCount,
  sanitizeHeroInspectorPriceVnd,
  sanitizeHeroPlainRecord,
  sanitizeHeroSearchInput,
  sanitizeHeroStringList,
} from './HeroSearchInspector';

export interface HeroInspectPendingRequest {
  readonly query: string;
  readonly seq: number;
}

export interface HeroInspectPanelProps {
  readonly initialInspectResult?: UrlInspectionResult | null;
  readonly initialQuery?: string;
  readonly pendingRequest?: HeroInspectPendingRequest | null;
  readonly onPendingRequestConsumed?: (seq: number) => void;
  readonly onInspectResultChange?: (result: UrlInspectionResult | null) => void;
  readonly onQueryChange?: (query: string) => void;
}

const SAMPLE_INSPECT_LINKS = [
  {
    label: 'iPhone 16 128GB (Shopee)',
    value:
      'https://shopee.vn/Điện-thoại-Apple-iPhone-16-128GB-i.88201679.27110898667',
  },
  {
    label: 'iPhone 16 Plus 256GB (Shopee)',
    value:
      'https://shopee.vn/Điện-thoại-Apple-iPhone-16-Plus-256GB-i.88201679.29410893286',
  },
  {
    label: 'iPhone 15 128GB (Shopee)',
    value:
      'https://shopee.vn/Điện-thoại-Apple-iPhone-15-128GB-i.88201679.18093055535',
  },
  {
    label: 'Shop: Apple Flagship Store',
    value: 'https://shopee.vn/shop/88201679',
  },
];

const MAX_HERO_OFFERS = 250;

type HeroInspectOfferShape = {
  id: string;
  price_current: number;
  currency?: string | null;
  availability?: OfferAvailability | null;
  implausiblyLow?: boolean | null;
  title?: string | null;
  url?: string | null;
};

function sanitizeHeroInspectOffer(raw: unknown): HeroInspectOfferShape | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = readSafeOwnProp(raw, 'id');
  const id =
    typeof rawId === 'string' ? sanitizeInlineText(rawId, 160, true) : '';
  const price = parseSafeDecimalNumber(readSafeOwnProp(raw, 'price_current'));
  const rawCurrency = readSafeOwnProp(raw, 'currency');
  const currency =
    typeof rawCurrency === 'string'
      ? sanitizeInlineText(rawCurrency, 16, true) || null
      : null;
  const rawAvailability = readSafeOwnProp(raw, 'availability');
  const availability =
    typeof rawAvailability === 'string'
      ? (sanitizeInlineText(rawAvailability, 40, true) as OfferAvailability)
      : null;
  const rawImplausiblyLow = readSafeOwnProp(raw, 'implausiblyLow');
  const rawTitle = readSafeOwnProp(raw, 'title');
  const rawUrl = readSafeOwnProp(raw, 'url');
  return {
    id,
    price_current: price !== null && price >= 0 ? price : 0,
    currency,
    availability,
    implausiblyLow:
      typeof rawImplausiblyLow === 'boolean' ? rawImplausiblyLow : null,
    title:
      typeof rawTitle === 'string'
        ? sanitizeInlineText(rawTitle, 240, true)
        : null,
    url:
      typeof rawUrl === 'string'
        ? sanitizeHeroInspectInput(rawUrl, MAX_HERO_INSPECT_INPUT_LENGTH) ||
          null
        : null,
  };
}

function collectSafeHeroOffers(raw: unknown): HeroInspectOfferShape[] {
  const out: HeroInspectOfferShape[] = [];
  forEachOwnArrayEntry(raw, MAX_HERO_OFFERS, (entry) => {
    const clean = sanitizeHeroInspectOffer(entry);
    if (clean) out.push(clean);
  });
  return out;
}

export function resolveHeroReviewAuthenticityDisplay(
  reviewSummary:
    | {
        authentic_pct?: number | string | null;
        total_analyzed?: number | string | null;
      }
    | null
    | undefined,
  locale: string,
  copy: {
    formatAuthentic: (values: { pct: string; total: number }) => string;
    emptyLabel: string;
  }
): {
  hasAnalyzedReviews: boolean;
  text: string;
  className: string;
} | null {
  if (!isPlainRecord(reviewSummary)) return null;
  const total = sanitizeHeroInspectorCount(
    readSafeOwnProp(reviewSummary, 'total_analyzed')
  );
  if (total <= 0) {
    return {
      hasAnalyzedReviews: false,
      text: copy.emptyLabel,
      className: 'text-fg-secondary',
    };
  }
  const rawPct = parseSafeDecimalNumber(
    readSafeOwnProp(reviewSummary, 'authentic_pct')
  );
  const safePct =
    rawPct !== null ? normalizeZero(Math.min(100, Math.max(0, rawPct))) : 0;
  const safeLocale =
    typeof locale === 'string'
      ? sanitizeInlineText(locale, 32, true) || 'vi'
      : 'vi';
  return {
    hasAnalyzedReviews: true,
    text: copy.formatAuthentic({
      pct: formatPlainPercent(safePct, safeLocale),
      total,
    }),
    className: 'font-bold text-ink-success',
  };
}

export function sanitizeHeroInspectResult(
  raw: unknown
): UrlInspectionResult | null {
  if (!isPlainRecord(raw)) return null;
  const cleanRoot = sanitizeHeroPlainRecord(raw, 24);
  if (!cleanRoot) return null;

  const query = sanitizeHeroInspectInput(
    readSafeOwnProp(raw, 'query'),
    MAX_HERO_INSPECT_INPUT_LENGTH
  );

  const rawParsedUrl = readSafeOwnProp(raw, 'parsedUrl');
  const parsedUrlRecord = sanitizeHeroPlainRecord(rawParsedUrl, 16);
  const rawPlatform = readSafeOwnProp(parsedUrlRecord, 'platform');
  const parsedUrl = {
    ...(parsedUrlRecord ?? {}),
    platform:
      typeof rawPlatform === 'string'
        ? sanitizeInlineText(rawPlatform, 40, true) || null
        : null,
  };

  const rawMaster = readSafeOwnProp(raw, 'masterProduct');
  let masterProduct: UrlInspectionResult['masterProduct'] = null;
  if (isPlainRecord(rawMaster)) {
    const cleanMaster = sanitizeHeroPlainRecord(rawMaster, 48);
    if (cleanMaster) {
      const rawImages = readSafeOwnProp(rawMaster, 'images');
      const rawMetadata = readSafeOwnProp(rawMaster, 'metadata');
      const rawSpecs = readSafeOwnProp(rawMaster, 'specifications');
      const rawDisplayName = readSafeOwnProp(rawMaster, 'display_name');
      masterProduct = {
        ...cleanMaster,
        id: sanitizeInlineText(readSafeOwnProp(rawMaster, 'id'), 160, true),
        slug: sanitizeInlineText(readSafeOwnProp(rawMaster, 'slug'), 200, true),
        name: sanitizeInlineText(readSafeOwnProp(rawMaster, 'name'), 240, true),
        ...(typeof rawDisplayName === 'string'
          ? { display_name: sanitizeInlineText(rawDisplayName, 240, true) }
          : {}),
        brand: sanitizeInlineText(
          readSafeOwnProp(rawMaster, 'brand'),
          120,
          true
        ),
        images: safeIsArray(rawImages)
          ? sanitizeHeroStringList(rawImages, 16)
          : [],
        metadata: sanitizeHeroPlainRecord(rawMetadata, 32),
        specifications: sanitizeHeroPlainRecord(rawSpecs, 32),
      } as unknown as UrlInspectionResult['masterProduct'];
    }
  }

  const rawMerchant = readSafeOwnProp(raw, 'merchantProfile');
  let merchantProfile: UrlInspectionResult['merchantProfile'] = null;
  if (isPlainRecord(rawMerchant)) {
    const cleanMerchant = sanitizeHeroPlainRecord(rawMerchant, 32);
    const merchantId = sanitizeHeroId(readSafeOwnProp(rawMerchant, 'id'));
    if (cleanMerchant && merchantId) {
      const rawBreakdown = readSafeOwnProp(
        rawMerchant,
        'review_risk_breakdown'
      );
      const safeBreakdown = isPlainRecord(rawBreakdown)
        ? {
            total_reviews: sanitizeHeroInspectorCount(
              readSafeOwnProp(rawBreakdown, 'total_reviews')
            ),
            authentic_count: sanitizeHeroInspectorCount(
              readSafeOwnProp(rawBreakdown, 'authentic_count')
            ),
            coin_spam_count: sanitizeHeroInspectorCount(
              readSafeOwnProp(rawBreakdown, 'coin_spam_count')
            ),
            seeding_fake_count: sanitizeHeroInspectorCount(
              readSafeOwnProp(rawBreakdown, 'seeding_fake_count')
            ),
            sabotage_or_bombing_count: sanitizeHeroInspectorCount(
              readSafeOwnProp(rawBreakdown, 'sabotage_or_bombing_count')
            ),
            suspicious_ratio_pct: (() => {
              const v = parseSafeDecimalNumber(
                readSafeOwnProp(rawBreakdown, 'suspicious_ratio_pct')
              );
              return v !== null
                ? normalizeZero(Math.min(100, Math.max(0, v)))
                : 0;
            })(),
          }
        : undefined;
      const reviewRisk = parseSafeDecimalNumber(
        readSafeOwnProp(rawMerchant, 'review_risk_score')
      );
      merchantProfile = {
        ...cleanMerchant,
        id: merchantId,
        name: sanitizeInlineText(
          readSafeOwnProp(rawMerchant, 'name'),
          160,
          true
        ),
        platform: sanitizeInlineText(
          readSafeOwnProp(rawMerchant, 'platform'),
          32,
          true
        ),
        is_official: readSafeOwnProp(rawMerchant, 'is_official') === true,
        product_count: sanitizeHeroInspectorCount(
          readSafeOwnProp(rawMerchant, 'product_count')
        ),
        review_risk_score:
          reviewRisk !== null
            ? normalizeZero(Math.min(100, Math.max(0, reviewRisk)))
            : 0,
        ...(safeBreakdown ? { review_risk_breakdown: safeBreakdown } : {}),
      } as unknown as UrlInspectionResult['merchantProfile'];
    }
  }

  const matchedOffer = sanitizeHeroInspectOffer(
    readSafeOwnProp(raw, 'matchedOffer')
  ) as unknown as UrlInspectionResult['matchedOffer'];
  const allOffers = collectSafeHeroOffers(
    readSafeOwnProp(raw, 'allOffers')
  ) as unknown as UrlInspectionResult['allOffers'];

  const rawDiscount = readSafeOwnProp(raw, 'discountAnalysis');
  const discountAnalysis = sanitizeHeroPlainRecord(
    rawDiscount,
    24
  ) as unknown as UrlInspectionResult['discountAnalysis'];

  const rawPriceHistory = readSafeOwnProp(raw, 'priceHistory');
  const priceHistory = sanitizeHeroPlainRecord(
    rawPriceHistory,
    16
  ) as unknown as UrlInspectionResult['priceHistory'];

  const rawReviewSummary = readSafeOwnProp(raw, 'reviewSummary');
  const reviewSummary = sanitizeHeroPlainRecord(
    rawReviewSummary,
    16
  ) as unknown as UrlInspectionResult['reviewSummary'];

  const rawRadar = readSafeOwnProp(raw, 'radarSignal');
  const radarSignal = sanitizeHeroPlainRecord(
    rawRadar,
    16
  ) as unknown as UrlInspectionResult['radarSignal'];

  return {
    ...cleanRoot,
    query,
    parsedUrl: parsedUrl as UrlInspectionResult['parsedUrl'],
    masterProduct,
    merchantProfile,
    matchedOffer,
    allOffers,
    discountAnalysis,
    priceHistory,
    reviewSummary,
    radarSignal,
  } as UrlInspectionResult;
}

function resolveHeroListingPriceFloorVnd(params: {
  masterProduct?: {
    name?: string | null;
    slug?: string | null;
    category_id?: string | null;
    entity_type?: string | null;
    metadata?: Record<string, unknown> | null;
    specifications?: Record<string, unknown> | null;
  } | null;
  offerTitle?: string | null;
  offerUrl?: string | null;
  currency?: string | null;
}): number {
  const { masterProduct, offerTitle, offerUrl, currency } = params;
  if (!isPlainRecord(masterProduct)) {
    return MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  }
  const categorySlug = getMasterProductCategorySlug(
    masterProduct as Parameters<typeof getMasterProductCategorySlug>[0]
  );
  if (categorySlug === 'earbuds') {
    return MINIMUM_EARBUDS_PRICE_FLOOR_VND;
  }
  const rawName = readSafeOwnProp(masterProduct, 'name');
  const rawSlug = readSafeOwnProp(masterProduct, 'slug');
  const rawMetadata = readSafeOwnProp(masterProduct, 'metadata');
  const texts = [
    typeof rawName === 'string' ? rawName : '',
    typeof rawSlug === 'string' ? rawSlug : '',
    typeof offerTitle === 'string' ? offerTitle : '',
    typeof offerUrl === 'string' ? offerUrl : '',
  ].filter(Boolean);
  return texts.length > 0
    ? minimumListingPriceVnd(texts, {
        categorySlug,
        entityType: resolveHeroItemEntityType(
          masterProduct as Parameters<typeof resolveHeroItemEntityType>[0]
        ),
        currency: resolveListingPriceCurrency({
          currency,
          categorySlug,
          metadata: isPlainRecord(rawMetadata) ? rawMetadata : null,
          master: masterProduct,
        }),
      })
    : MINIMUM_DEVICE_PRICE_FLOOR_VND;
}

export function resolveHeroInspectBestPriceVnd(
  inspectResult:
    | {
        masterProduct?: {
          min_price?: unknown;
          name?: string | null;
          slug?: string | null;
          category_id?: string | null;
          entity_type?: string | null;
          metadata?: Record<string, unknown> | null;
          specifications?: Record<string, unknown> | null;
        } | null;
        allOffers?:
          | readonly {
              id: string;
              price_current: number;
              currency?: string | null;
              availability?: OfferAvailability | null;
              implausiblyLow?: boolean | null;
              title?: string | null;
              url?: string | null;
            }[]
          | null;
      }
    | null
    | undefined
): number {
  if (!isPlainRecord(inspectResult)) return 0;
  const safeOffers = collectSafeHeroOffers(
    readSafeOwnProp(inspectResult, 'allOffers')
  );
  const rawMaster = readSafeOwnProp(inspectResult, 'masterProduct');
  const master = isPlainRecord(rawMaster) ? rawMaster : null;
  const categorySlug = master
    ? getMasterProductCategorySlug(
        master as Parameters<typeof getMasterProductCategorySlug>[0]
      )
    : null;
  const rawMetadata = readSafeOwnProp(master, 'metadata');
  const currency = resolveListingPriceCurrency({
    categorySlug,
    offers: safeOffers,
    metadata: isPlainRecord(rawMetadata) ? rawMetadata : null,
    master: master as Parameters<
      typeof resolveListingPriceCurrency
    >[0]['master'],
  });
  const minFloor = resolveHeroListingPriceFloorVnd({
    masterProduct: master as Parameters<
      typeof resolveHeroListingPriceFloorVnd
    >[0]['masterProduct'],
    currency,
  });
  const rawMasterMin = sanitizeHeroInspectorPriceVnd(
    readSafeOwnProp(master, 'min_price'),
    currency
  );
  if (safeOffers.length === 0) {
    return rawMasterMin >= minFloor ? rawMasterMin : 0;
  }
  const pricedInStockOffers = safeOffers.filter((o) => {
    if (!isOfferCurrent(o) || isOfferNonNew(o) || o.implausiblyLow === true) {
      return false;
    }
    const price = sanitizeHeroInspectorPriceVnd(o.price_current, currency);
    return price >= minFloor;
  });
  if (pricedInStockOffers.length === 0) {
    return 0;
  }
  const best = plausibleMinPrice(0, pricedInStockOffers);
  return Number.isFinite(best) && best > 0 ? normalizeZero(best) : 0;
}

export function resolveHeroInspectDiscountAnalysis(
  inspectResult:
    | {
        masterProduct?: {
          min_price?: unknown;
          name?: string | null;
          slug?: string | null;
          category_id?: string | null;
          entity_type?: string | null;
          metadata?: Record<string, unknown> | null;
          specifications?: Record<string, unknown> | null;
        } | null;
        matchedOffer?: {
          id?: string | null;
          price_current?: unknown;
          currency?: string | null;
          availability?: OfferAvailability | null;
          implausiblyLow?: boolean | null;
          title?: string | null;
          url?: string | null;
        } | null;
        allOffers?:
          | readonly {
              id: string;
              price_current: number;
              currency?: string | null;
              availability?: OfferAvailability | null;
              implausiblyLow?: boolean | null;
              title?: string | null;
              url?: string | null;
            }[]
          | null;
        discountAnalysis?: OfferDiscountAnalysis | null;
      }
    | null
    | undefined
): OfferDiscountAnalysis | null {
  if (!isPlainRecord(inspectResult)) return null;
  const rawAnalysis = readSafeOwnProp(inspectResult, 'discountAnalysis');
  if (!isPlainRecord(rawAnalysis)) return null;
  const analysis = rawAnalysis as unknown as OfferDiscountAnalysis;

  const rawMatchedOffer = readSafeOwnProp(inspectResult, 'matchedOffer');
  const matchedOffer = sanitizeHeroInspectOffer(rawMatchedOffer);
  const safeOffers = collectSafeHeroOffers(
    readSafeOwnProp(inspectResult, 'allOffers')
  );
  const rawMaster = readSafeOwnProp(inspectResult, 'masterProduct');
  const master = isPlainRecord(rawMaster) ? rawMaster : null;
  const categorySlug = master
    ? getMasterProductCategorySlug(
        master as Parameters<typeof getMasterProductCategorySlug>[0]
      )
    : null;
  const rawMetadata = readSafeOwnProp(master, 'metadata');
  const currency = resolveListingPriceCurrency({
    categorySlug,
    currency: matchedOffer?.currency,
    offers: safeOffers,
    metadata: isPlainRecord(rawMetadata) ? rawMetadata : null,
    master: master as Parameters<
      typeof resolveListingPriceCurrency
    >[0]['master'],
  });
  const minFloor = resolveHeroListingPriceFloorVnd({
    masterProduct: master as Parameters<
      typeof resolveHeroListingPriceFloorVnd
    >[0]['masterProduct'],
    offerTitle: matchedOffer?.title,
    offerUrl: matchedOffer?.url,
    currency,
  });
  const safeAnalysisPrice = sanitizeHeroInspectorPriceVnd(
    readSafeOwnProp(rawAnalysis, 'price_current'),
    currency
  );
  if (safeAnalysisPrice < minFloor) {
    return null;
  }

  const inStockOffers = safeOffers.filter((o) => isOfferCurrent(o));
  const plausibilityOffers =
    inStockOffers.length > 0 ? inStockOffers : safeOffers;
  const implausibleOfferIds = implausiblyLowOfferIds(plausibilityOffers);

  const safeBestPrice = resolveHeroInspectBestPriceVnd(inspectResult);
  if (
    safeBestPrice >= MINIMUM_EARBUDS_PRICE_FLOOR_VND &&
    safeAnalysisPrice < safeBestPrice * IMPLAUSIBLY_LOW_RATIO
  ) {
    return null;
  }
  const rawAnalysisProductId = readSafeOwnProp(rawAnalysis, 'product_id');
  const analysisProductId =
    typeof rawAnalysisProductId === 'string' ? rawAnalysisProductId : '';
  if (
    isOfferImplausiblyLowAgainstInStock(
      {
        id: analysisProductId,
        price_current: safeAnalysisPrice,
      },
      plausibilityOffers,
      implausibleOfferIds
    )
  ) {
    return null;
  }

  if (!matchedOffer) {
    const pricedPlausibleInStock = plausibleOffers(inStockOffers).filter(
      (o) =>
        o.implausiblyLow !== true &&
        sanitizeHeroInspectorPriceVnd(o.price_current, currency) >= minFloor
    );
    if (safeOffers.length > 0 && pricedPlausibleInStock.length === 0) {
      return null;
    }
    const analysisCanonicalId = normalizeOfferId(analysisProductId);
    const linkedOffer = safeOffers.find(
      (o) =>
        o.id === analysisProductId ||
        (analysisCanonicalId !== '' &&
          normalizeOfferId(o.id) === analysisCanonicalId)
    );
    if (
      linkedOffer &&
      (isOfferUnavailable(linkedOffer) ||
        linkedOffer.implausiblyLow === true ||
        sanitizeHeroInspectorPriceVnd(linkedOffer.price_current, currency) <
          minFloor ||
        isOfferImplausiblyLowAgainstInStock(
          linkedOffer,
          plausibilityOffers,
          implausibleOfferIds
        ))
    ) {
      return null;
    }
    return analysis;
  }

  if (isOfferUnavailable(matchedOffer)) {
    return null;
  }
  const safeOfferPrice = sanitizeHeroInspectorPriceVnd(
    matchedOffer.price_current,
    currency
  );
  if (safeOfferPrice < minFloor) {
    return null;
  }
  if (matchedOffer.implausiblyLow === true) {
    return null;
  }
  if (
    safeBestPrice >= MINIMUM_EARBUDS_PRICE_FLOOR_VND &&
    safeOfferPrice < safeBestPrice * IMPLAUSIBLY_LOW_RATIO
  ) {
    return null;
  }

  const candidate = {
    id: matchedOffer.id,
    price_current: safeOfferPrice,
    availability: matchedOffer.availability ?? null,
  };
  if (
    isOfferImplausiblyLowAgainstInStock(
      candidate,
      plausibilityOffers,
      implausibleOfferIds
    )
  ) {
    return null;
  }

  const matchedCanonicalId = normalizeOfferId(matchedOffer.id);
  const peerReferenceOffers = plausibleOffers(
    plausibilityOffers.filter((o) => {
      if (
        (o.id === matchedOffer.id ||
          (matchedCanonicalId !== '' &&
            normalizeOfferId(o.id) === matchedCanonicalId)) &&
        sanitizeHeroInspectorPriceVnd(o.price_current, currency) ===
          safeOfferPrice
      ) {
        return false;
      }
      return true;
    })
  );
  if (isImplausiblyLowPrice(safeOfferPrice, peerReferenceOffers)) {
    return null;
  }

  return analysis;
}

export const HERO_URL_LOOKUP_TIMEOUT_MS = 15_000;
const MAX_HERO_URL_LOOKUP_TIMEOUT_MS = 60_000;
const MAX_HERO_LOOKUP_CONTENT_TYPE_LEN = 512;
const STRICT_HERO_LOOKUP_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const ABORTED_HERO_LOOKUP_FETCH = Symbol('aborted_hero_lookup_fetch');

function noopHeroLookup(): void {}

class HeroLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HeroLookupError';
  }
}

function resolveHeroLookupTimeoutMs(timeoutMs: unknown): number {
  if (
    typeof timeoutMs === 'number' &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
  ) {
    return Math.max(
      1,
      Math.min(Math.floor(timeoutMs), MAX_HERO_URL_LOOKUP_TIMEOUT_MS)
    );
  }
  return HERO_URL_LOOKUP_TIMEOUT_MS;
}

function isStrictHeroLookupJsonContentType(resp: Response): boolean {
  const raw = readSafeResponseHeader(resp, 'content-type');
  if (raw === null) return false;
  if (
    raw.length === 0 ||
    raw.length > MAX_HERO_LOOKUP_CONTENT_TYPE_LEN ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.trim().split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return STRICT_HERO_LOOKUP_JSON_MEDIA_TYPE_RE.test(mediaType);
}

function hasUnsafeHeroLookupOwnKey(record: Record<string, unknown>): boolean {
  try {
    if (
      Object.hasOwn(record, '__proto__') ||
      Object.hasOwn(record, 'constructor') ||
      Object.hasOwn(record, 'prototype')
    ) {
      return true;
    }
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (
        typeof key === 'string' &&
        UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

async function raceHeroLookupFetchWithSignal(
  fetchPromise: Promise<Response>,
  signal: AbortSignal
): Promise<
  | { readonly aborted: true }
  | { readonly aborted: false; readonly response: Response }
> {
  let settledAsAborted = false;
  let resolvedResp: Response | undefined;
  let hasResolvedResp = false;
  let cancelledResp = false;
  const cancelOnce = (resp: Response | undefined): void => {
    if (cancelledResp || resp === undefined) return;
    cancelledResp = true;
    cancelUnreadResponseBody(resp);
  };

  fetchPromise.then((lateResp) => {
    resolvedResp = lateResp;
    hasResolvedResp = true;
    if (settledAsAborted || signal.aborted) {
      cancelOnce(lateResp);
    }
  }, noopHeroLookup);

  if (signal.aborted) {
    settledAsAborted = true;
    if (hasResolvedResp) cancelOnce(resolvedResp);
    return { aborted: true };
  }

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof ABORTED_HERO_LOOKUP_FETCH>(
    (resolve) => {
      if (signal.aborted) {
        resolve(ABORTED_HERO_LOOKUP_FETCH);
        return;
      }
      onAbort = () => {
        settledAsAborted = true;
        if (hasResolvedResp) cancelOnce(resolvedResp);
        resolve(ABORTED_HERO_LOOKUP_FETCH);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  );

  try {
    const raced = await Promise.race([fetchPromise, abortPromise]);
    if (raced === ABORTED_HERO_LOOKUP_FETCH || signal.aborted) {
      settledAsAborted = true;
      if (raced !== ABORTED_HERO_LOOKUP_FETCH) {
        cancelOnce(raced);
      } else if (hasResolvedResp) {
        cancelOnce(resolvedResp);
      }
      return { aborted: true };
    }
    return { aborted: false, response: raced };
  } finally {
    if (onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore abort listener cleanup failures.
      }
    }
  }
}

export interface HeroUrlLookupCallbacks {
  readonly isMounted?: () => boolean;
  readonly timeoutMs?: number;
  readonly onStart: () => void;
  readonly onSuccess: (data: UrlInspectionResult) => void;
  readonly onError: (message: string) => void;
  readonly onClearLoading: () => void;
  readonly fallbackLookupFailedMessage: string;
  readonly fallbackConnectionMessage: string;
}

export interface HeroUrlClearCallbacks {
  readonly onClearQuery: () => void;
  readonly onClearResult: () => void;
  readonly onClearError: () => void;
  readonly onClearLoading: () => void;
}

/**
 * Aborts any in-flight URL lookup, clears the abort ref, and resets inspect
 * panel UI state so a settling response cannot repopulate cleared UI.
 */
export function clearHeroUrlInspectionState(
  lookupAbortRef: { current: AbortController | null },
  callbacks: HeroUrlClearCallbacks
): void {
  const active = lookupAbortRef.current;
  lookupAbortRef.current = null;
  if (active) {
    try {
      active.abort();
    } catch {
      // Ignore abort failures on already-settled controllers.
    }
  }
  callbacks.onClearQuery();
  callbacks.onClearResult();
  callbacks.onClearError();
  callbacks.onClearLoading();
}

/**
 * Fetches URL lookup results for the hero inspector with no-store cache,
 * same-origin credentials, redirect error mode, bounded timeout and abort
 * tracking, strict status and JSON Content-Type validation, signal-aware
 * bounded JSON reading, unread body cancellation, and stale-request guards.
 */
export async function startHeroUrlLookupFetch(
  rawInput: string,
  locale: string,
  lookupAbortRef: { current: AbortController | null },
  callbacks: HeroUrlLookupCallbacks
): Promise<void> {
  const cleaned = sanitizeHeroInspectInput(
    rawInput,
    MAX_HERO_INSPECT_INPUT_LENGTH
  );
  if (!cleaned) return;

  const controller = new AbortController();
  const prevController = lookupAbortRef.current;
  lookupAbortRef.current = controller;
  if (prevController) {
    try {
      prevController.abort();
    } catch {
      // Ignore abort failures on already-settled controllers.
    }
  }

  const isStillOwner = (): boolean =>
    (callbacks.isMounted ? callbacks.isMounted() : true) &&
    lookupAbortRef.current === controller;

  const isCurrent = (): boolean => isStillOwner() && !controller.signal.aborted;

  callbacks.onStart();

  if (!isCurrent()) {
    if (lookupAbortRef.current === controller) {
      lookupAbortRef.current = null;
      if (!callbacks.isMounted || callbacks.isMounted()) {
        callbacks.onClearLoading();
      }
    }
    return;
  }

  let timedOut = false;
  const timeoutMs = resolveHeroLookupTimeoutMs(callbacks.timeoutMs);
  const timeoutId = setTimeout(() => {
    timedOut = true;
    try {
      controller.abort();
    } catch {
      // Ignore abort failures on already-settled controllers.
    }
  }, timeoutMs);

  try {
    const fetchResult = await raceHeroLookupFetchWithSignal(
      Promise.resolve(
        fetch(
          `/api/v1/rate/lookup?q=${encodeURIComponent(cleaned)}&locale=${encodeURIComponent(toFormatLocale(locale))}`,
          {
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
            redirect: 'error',
            signal: controller.signal,
          }
        )
      ),
      controller.signal
    );
    if (fetchResult.aborted) {
      if (!isStillOwner()) {
        return;
      }
      if (timedOut) {
        throw new Error('Hero URL lookup timed out');
      }
      return;
    }

    const resp = fetchResult.response;
    if (!isCurrent()) {
      cancelUnreadResponseBody(resp);
      if (isStillOwner() && timedOut) {
        throw new Error('Hero URL lookup timed out');
      }
      return;
    }

    if (resp === null || typeof resp !== 'object') {
      throw new HeroLookupError(callbacks.fallbackLookupFailedMessage);
    }

    let isOk: unknown;
    let status: unknown;
    let respType: unknown;
    let respRedirected: unknown;
    try {
      isOk = resp.ok;
      status = resp.status;
      respType = resp.type;
      respRedirected = resp.redirected;
    } catch {
      cancelUnreadResponseBody(resp);
      throw new HeroLookupError(callbacks.fallbackLookupFailedMessage);
    }

    if (
      typeof isOk !== 'boolean' ||
      respRedirected === true ||
      respType === 'opaque' ||
      respType === 'opaqueredirect' ||
      typeof status !== 'number' ||
      !Number.isInteger(status) ||
      status < 200 ||
      status > 599 ||
      status === 204 ||
      status === 205 ||
      (status >= 300 && status < 400)
    ) {
      cancelUnreadResponseBody(resp);
      throw new HeroLookupError(callbacks.fallbackLookupFailedMessage);
    }

    if (!isOk) {
      if (
        status >= 400 &&
        status <= 599 &&
        isStrictHeroLookupJsonContentType(resp)
      ) {
        const errPayload = await readBoundedHeroJson(
          resp,
          undefined,
          controller.signal
        );
        if (!isStillOwner()) {
          return;
        }
        if (timedOut) {
          throw new Error('Hero URL lookup timed out');
        }
        if (controller.signal.aborted) {
          return;
        }
        const errText =
          isPlainRecord(errPayload) && !hasUnsafeHeroLookupOwnKey(errPayload)
            ? sanitizeInlineText(
                readSafeOwnProp(errPayload, 'error'),
                300,
                true
              )
            : '';
        throw new HeroLookupError(
          errText || callbacks.fallbackLookupFailedMessage
        );
      }
      cancelUnreadResponseBody(resp);
      throw new HeroLookupError(callbacks.fallbackLookupFailedMessage);
    }

    if (status < 200 || status >= 300) {
      cancelUnreadResponseBody(resp);
      throw new HeroLookupError(callbacks.fallbackLookupFailedMessage);
    }

    if (!isStrictHeroLookupJsonContentType(resp)) {
      cancelUnreadResponseBody(resp);
      throw new HeroLookupError(callbacks.fallbackLookupFailedMessage);
    }

    const json = await readBoundedHeroJson(resp, undefined, controller.signal);
    if (!isStillOwner()) {
      return;
    }
    if (timedOut) {
      throw new Error('Hero URL lookup timed out');
    }
    if (controller.signal.aborted) {
      return;
    }
    if (
      !isPlainRecord(json) ||
      hasUnsafeHeroLookupOwnKey(json) ||
      readSafeOwnProp(json, 'ok') !== true
    ) {
      const errText =
        isPlainRecord(json) && !hasUnsafeHeroLookupOwnKey(json)
          ? sanitizeInlineText(readSafeOwnProp(json, 'error'), 300, true)
          : '';
      throw new HeroLookupError(
        errText || callbacks.fallbackLookupFailedMessage
      );
    }
    const sanitizedData = sanitizeHeroInspectResult(
      readSafeOwnProp(json, 'data')
    );
    if (!sanitizedData) {
      throw new HeroLookupError(callbacks.fallbackLookupFailedMessage);
    }
    callbacks.onSuccess(sanitizedData);
  } catch (err) {
    if (!isStillOwner()) {
      return;
    }
    if (controller.signal.aborted && !timedOut) {
      return;
    }
    if (timedOut) {
      callbacks.onError(callbacks.fallbackConnectionMessage);
      return;
    }
    if (err instanceof HeroLookupError) {
      callbacks.onError(err.message);
      return;
    }
    callbacks.onError(callbacks.fallbackConnectionMessage);
  } finally {
    clearTimeout(timeoutId);
    if (lookupAbortRef.current === controller) {
      lookupAbortRef.current = null;
      if (!callbacks.isMounted || callbacks.isMounted()) {
        callbacks.onClearLoading();
      }
    }
  }
}

/**
 * Cleanup-aware effect runner for parent-to-panel URL lookup handoffs.
 * Under React StrictMode (`mount -> cleanup -> remount` with preserved refs),
 * if cleanup aborts an in-flight lookup before it settles, this rewinds
 * `lastHandledSeqRef`, clears loading state, and defers `onConsumed` so the
 * remount cleanly re-runs the request instead of skipping it and sticking
 * `isInspecting` at `true`.
 */
export function startHeroPendingRequestEffect(
  pendingRequest: HeroInspectPendingRequest | null | undefined,
  lastHandledSeqRef: { current: number },
  callbacks: {
    readonly isMounted: () => boolean;
    readonly runLookup: (query: string) => Promise<void>;
    readonly onConsumed?: (seq: number) => void;
    readonly onAbortedCleanup: () => void;
  }
): () => void {
  if (
    !pendingRequest ||
    !pendingRequest.query ||
    pendingRequest.seq <= lastHandledSeqRef.current
  ) {
    return () => {};
  }
  const { query, seq } = pendingRequest;
  const prevHandledSeq = lastHandledSeqRef.current;
  let cancelled = false;
  let settled = false;
  lastHandledSeqRef.current = seq;

  void callbacks
    .runLookup(query)
    .catch(() => {
      // Errors are handled inside startHeroUrlLookupFetch; swallow here so
      // unhandled rejections never escape the effect runner.
    })
    .finally(() => {
      settled = true;
      if (!cancelled && callbacks.isMounted()) {
        callbacks.onConsumed?.(seq);
      }
    });

  return () => {
    cancelled = true;
    if (!settled && lastHandledSeqRef.current === seq) {
      lastHandledSeqRef.current = prevHandledSeq;
      callbacks.onAbortedCleanup();
    }
  };
}

export default function HeroInspectPanel({
  initialInspectResult = null,
  initialQuery = '',
  pendingRequest = null,
  onPendingRequestConsumed,
  onInspectResultChange,
  onQueryChange,
}: HeroInspectPanelProps) {
  const t = useTranslations('heroSearch');
  const tVerdict = useTranslations('priceVerdict');
  const tStarRating = useTranslations('starRating');
  const locale = useLocale();
  const radarIndex = useDealRadarIndex();

  const [inspectQuery, setInspectQuery] = useState(() =>
    sanitizeHeroSearchInput(initialQuery, MAX_HERO_INSPECT_INPUT_LENGTH)
  );
  const [isInspecting, setIsInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspectResult, setInspectResult] =
    useState<UrlInspectionResult | null>(() =>
      sanitizeHeroInspectResult(initialInspectResult)
    );
  const heroDiscountAnalysis =
    resolveHeroInspectDiscountAnalysis(inspectResult);

  const mountedRef = useRef(true);
  const lookupAbortRef = useRef<AbortController | null>(null);
  const lastHandledSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      try {
        lookupAbortRef.current?.abort();
      } catch {
        // Ignore lookup abort failures on unmount.
      } finally {
        lookupAbortRef.current = null;
      }
    };
  }, []);

  const updateInspectQuery = (next: string) => {
    setInspectQuery(next);
    onQueryChange?.(next);
  };

  const updateInspectResult = (next: UrlInspectionResult | null) => {
    setInspectResult(next);
    onInspectResultChange?.(next);
  };

  const runUrlInspection = async (targetInput: string) => {
    const cleaned = sanitizeHeroInspectInput(
      targetInput,
      MAX_HERO_INSPECT_INPUT_LENGTH
    );
    if (!cleaned) return;
    await startHeroUrlLookupFetch(cleaned, locale, lookupAbortRef, {
      isMounted: () => mountedRef.current,
      onStart: () => {
        updateInspectQuery(cleaned);
        setIsInspecting(true);
        setInspectError(null);
      },
      onSuccess: (data) => {
        updateInspectResult(data);
      },
      onError: (message) => {
        setInspectError(message);
      },
      onClearLoading: () => {
        setIsInspecting(false);
      },
      fallbackLookupFailedMessage: t('errLookupFailed'),
      fallbackConnectionMessage: t('errServerConnection'),
    });
  };

  useEffect(() => {
    return startHeroPendingRequestEffect(pendingRequest, lastHandledSeqRef, {
      isMounted: () => mountedRef.current,
      runLookup: runUrlInspection,
      onConsumed: onPendingRequestConsumed,
      onAbortedCleanup: () => {
        setIsInspecting(false);
      },
    });
    // Trigger lookup whenever the parent submits a new pending URL request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingRequest]);

  const handleInspectSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void runUrlInspection(inspectQuery);
  };

  return (
    <div>
      <form
        onSubmit={handleInspectSubmit}
        className="search-wrap rounded-[12px] border-[1px] border-solid border-ink-danger bg-surface p-[8px] shadow-md"
      >
        <div className="flex items-center gap-[8px]">
          <div className="hidden shrink-0 items-center pl-[8px] sm:flex">
            <HomeSpriteIcon
              name="link45Deg"
              aria-hidden="true"
              className="text-[24px] text-ink-danger"
            />
          </div>
          <div className="min-w-0 flex-1">
            <Input
              type="text"
              value={inspectQuery}
              onChange={(e) =>
                updateInspectQuery(
                  sanitizeHeroSearchInput(
                    e.target.value,
                    MAX_HERO_INSPECT_INPUT_LENGTH
                  )
                )
              }
              className="font-medium placeholder:text-fg-muted!"
              placeholder={t('inspectPlaceholder')}
              aria-label={t('inspectAriaLabel')}
            />
          </div>
          {inspectQuery && (
            <div className="shrink-0">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-[44px] w-[44px] sm:h-9 sm:w-9"
                onClick={() => {
                  clearHeroUrlInspectionState(lookupAbortRef, {
                    onClearQuery: () => updateInspectQuery(''),
                    onClearResult: () => updateInspectResult(null),
                    onClearError: () => setInspectError(null),
                    onClearLoading: () => setIsInspecting(false),
                  });
                }}
                aria-label={t('clearUrlAria')}
              >
                <HomeSpriteIcon name="xLg" aria-hidden="true" />
              </Button>
            </div>
          )}
          <div className="shrink-0">
            <Button
              type="submit"
              variant="primary"
              size="default"
              className="min-h-[44px] sm:min-h-10"
              disabled={isInspecting}
            >
              {isInspecting ? t('inspectingBtn') : t('inspectNowBtn')}
            </Button>
          </div>
        </div>
      </form>

      {/* Sample One-Click Inspection Chips */}
      <div className="mt-[8px] flex flex-wrap items-center justify-center gap-[8px]">
        <span className="text-[13px] text-fg-secondary">
          {t('sampleLinksLabel')}
        </span>
        {SAMPLE_INSPECT_LINKS.map((sample) => (
          <Button
            key={sample.label}
            type="button"
            variant="outline"
            size="sm"
            wrap
            className="min-h-[44px] sm:min-h-9"
            onClick={() => void runUrlInspection(sample.value)}
          >
            <HomeSpriteIcon
              name="lightningChargeFill"
              aria-hidden="true"
              className="text-ink-warning"
            />
            {sample.label}
          </Button>
        ))}
      </div>

      {inspectError && (
        <div
          role="alert"
          className="mt-[16px] mb-[0px] rounded-[14px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[16px] py-[12px] text-[14px] font-medium text-status-bad-fg"
        >
          {inspectError}
        </div>
      )}

      {/* Instant URL Inspection Result Card */}
      {inspectResult && (
        <Card className="mt-[16px] overflow-hidden shadow-xl">
          <div className="flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle bg-elevated px-[24px] py-[16px]">
            <div className="flex items-center gap-[8px]">
              <HomeSpriteIcon
                name="shieldCheck"
                aria-hidden="true"
                className="text-[20px] text-ink-success"
              />
              <span className="font-bold text-fg-primary">
                {t('resultCardHeader')}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              onClick={() => updateInspectResult(null)}
            >
              {t('closeBtn')}
            </Button>
          </div>

          <div className="p-[24px]">
            {inspectResult.masterProduct ? (
              <div className="grid grid-cols-1 items-center gap-[24px] lg:grid-cols-12">
                <div className="min-w-0 lg:col-span-7">
                  <div className="flex items-start gap-[16px]">
                    {firstImageUrl(inspectResult.masterProduct.images) && (
                      <ProductImage
                        src={
                          firstImageUrl(inspectResult.masterProduct.images) ??
                          undefined
                        }
                        fallbackSrcs={usableImageUrls(
                          inspectResult.masterProduct.images
                        )}
                        fallback={null}
                        alt={resolveHeroProductDisplayName(
                          inspectResult.masterProduct,
                          locale,
                          {
                            categorySlug: getMasterProductCategorySlug(
                              inspectResult.masterProduct
                            ),
                          }
                        )}
                        className="h-[84px] w-[84px] shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-elevated object-contain p-[8px]"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                        <Badge variant="brand">
                          {inspectResult.masterProduct.brand}
                        </Badge>
                        {inspectResult.parsedUrl?.platform && (
                          <Badge variant="danger" className="uppercase">
                            {inspectResult.parsedUrl.platform}
                          </Badge>
                        )}
                        {heroDiscountAnalysis && (
                          <Badge
                            variant={
                              heroDiscountAnalysis.verdict === 'fake_discount'
                                ? 'danger'
                                : heroDiscountAnalysis.verdict ===
                                    'suspicious_discount'
                                  ? 'warning'
                                  : heroDiscountAnalysis.verdict ===
                                      'genuine_deal'
                                    ? 'success'
                                    : 'secondary'
                            }
                          >
                            {
                              discountVerdictCopy(
                                tVerdict,
                                heroDiscountAnalysis,
                                locale
                              ).label
                            }
                          </Badge>
                        )}
                        <RadarBadge
                          signal={
                            inspectResult.radarSignal ??
                            getRadarSignal(
                              radarIndex,
                              inspectResult.masterProduct.slug
                            )
                          }
                        />
                      </div>

                      <h2 className="mt-[0px]! mb-[4px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                        <IntentLink
                          href={getMasterProductHref(
                            inspectResult.masterProduct
                          )}
                          data-slot="link"
                          className="inline-flex min-h-[24px] items-center text-fg-primary no-underline hover:text-ink-primary"
                        >
                          {resolveHeroProductDisplayName(
                            inspectResult.masterProduct,
                            locale,
                            {
                              categorySlug: getMasterProductCategorySlug(
                                inspectResult.masterProduct
                              ),
                            }
                          )}
                        </IntentLink>
                      </h2>

                      {(() => {
                        const inspectMaster = inspectResult.masterProduct;
                        const inspectCategorySlug =
                          getMasterProductCategorySlug(inspectMaster);
                        const inspectEntityType =
                          resolveHeroItemEntityType(inspectMaster);
                        if (inspectEntityType === 'organization') {
                          return null;
                        }
                        const inspectCurrency = resolveListingPriceCurrency({
                          categorySlug: inspectCategorySlug,
                          currency:
                            inspectResult.matchedOffer?.currency ??
                            inspectResult.allOffers?.find((o) => o?.currency)
                              ?.currency,
                          metadata: inspectMaster.metadata,
                          master: inspectMaster,
                        });
                        const safeBestPrice =
                          resolveHeroInspectBestPriceVnd(inspectResult);
                        const safeLowestEver =
                          inspectCurrency === 'VND'
                            ? sanitizeHeroInspectorPriceVnd(
                                inspectResult.priceHistory?.lowestEverPrice,
                                inspectCurrency
                              )
                            : 0;
                        return (
                          <div
                            className={`rate-tabular mb-[4px] text-[20px] font-bold ${
                              safeBestPrice > 0
                                ? 'text-ink-danger'
                                : 'text-fg-secondary'
                            }`}
                          >
                            {t('bestPriceLabel')}{' '}
                            {formatHeroInspectorPriceVnd(
                              safeBestPrice,
                              locale,
                              {
                                currency: inspectCurrency,
                                categorySlug: inspectCategorySlug,
                                priceUnit:
                                  (
                                    inspectMaster as {
                                      price_unit?: string | null;
                                    }
                                  ).price_unit ?? undefined,
                              }
                            )}
                            {safeLowestEver > 0 && (
                              <span className="ml-[8px] text-[13px] font-semibold text-ink-success">
                                {t('lowestEverPriceLabel', {
                                  price: formatNumber(safeLowestEver, locale),
                                })}
                              </span>
                            )}
                          </div>
                        );
                      })()}

                      {heroDiscountAnalysis && (
                        <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                          {
                            discountVerdictCopy(
                              tVerdict,
                              heroDiscountAnalysis,
                              locale
                            ).explanation
                          }
                        </p>
                      )}
                    </div>
                  </div>
                </div>

                <div className="min-w-0 lg:col-span-5">
                  <Card tone="elevated" className="p-[16px]">
                    {inspectResult.merchantProfile &&
                      (() => {
                        const trustBadge = resolveHeroMerchantTrustBadge(
                          inspectResult.merchantProfile
                        );
                        return (
                          <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[8px]">
                            <div className="text-[13px]">
                              <span className="text-fg-secondary">
                                {t('merchantLabel')}{' '}
                              </span>
                              <IntentLink
                                href={`/merchants/${inspectResult.merchantProfile.id}`}
                                data-slot="link"
                                className="inline-flex min-h-[24px] items-center font-bold text-fg-primary no-underline hover:text-ink-primary"
                              >
                                <ContentText
                                  text={inspectResult.merchantProfile.name}
                                  locale={locale}
                                />
                              </IntentLink>
                              {inspectResult.merchantProfile.is_official && (
                                <HomeSpriteIcon
                                  name="checkCircleFill"
                                  role="img"
                                  aria-label={t('officialMallBadge')}
                                  className="ml-[4px] inline text-ink-success"
                                />
                              )}
                            </div>
                            {trustBadge == null ? (
                              <Badge variant="secondary">
                                {t('trustBadgeNoData')}
                              </Badge>
                            ) : (
                              <Badge variant={trustBadge.variant}>
                                {t('trustBadge', {
                                  score: trustBadge.score,
                                })}
                              </Badge>
                            )}
                          </div>
                        );
                      })()}

                    {inspectResult.reviewSummary &&
                      (() => {
                        const reviewAuth = resolveHeroReviewAuthenticityDisplay(
                          inspectResult.reviewSummary,
                          locale,
                          {
                            formatAuthentic: (values) =>
                              t('aiReviewAuthValue', values),
                            emptyLabel: tStarRating('empty'),
                          }
                        );
                        if (!reviewAuth) return null;
                        return (
                          <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] text-[13px]">
                            <span className="text-fg-secondary">
                              {t('aiReviewAuthLabel')}
                            </span>
                            <span className={reviewAuth.className}>
                              {reviewAuth.text}
                            </span>
                          </div>
                        );
                      })()}

                    <div className="flex flex-wrap gap-[8px]">
                      <Button
                        variant="primary"
                        size="sm"
                        wrap
                        asChild
                        className="flex-1"
                      >
                        <IntentLink
                          href={getMasterProductHref(
                            inspectResult.masterProduct
                          )}
                        >
                          {t('viewSpecsAndHistoryBtn')}
                          <HomeSpriteIcon
                            name="arrowRight"
                            aria-hidden="true"
                          />
                        </IntentLink>
                      </Button>
                      <Button variant="outline-primary" size="sm" wrap asChild>
                        <IntentLink
                          href={`/inspect?q=${encodeURIComponent(inspectQuery)}`}
                        >
                          {t('auditReportBtn')}
                        </IntentLink>
                      </Button>
                      {inspectResult.merchantProfile && (
                        <Button variant="outline" size="sm" wrap asChild>
                          <IntentLink
                            href={`/merchants/${inspectResult.merchantProfile.id}`}
                          >
                            {t('shopProfileBtn')}
                          </IntentLink>
                        </Button>
                      )}
                    </div>
                  </Card>
                </div>
              </div>
            ) : inspectResult.merchantProfile ? (
              <div className="flex flex-col items-start justify-between gap-[16px] md:flex-row md:items-center">
                <div>
                  <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                    <Badge variant="brand" className="uppercase">
                      {inspectResult.merchantProfile.platform}
                    </Badge>
                    {inspectResult.merchantProfile.is_official && (
                      <Badge variant="success">{t('officialMallBadge')}</Badge>
                    )}
                    {(() => {
                      const trustBadge = resolveHeroMerchantTrustBadge(
                        inspectResult.merchantProfile
                      );
                      return trustBadge == null ? (
                        <Badge variant="secondary">
                          {t('trustBadgeNoData')}
                        </Badge>
                      ) : (
                        <Badge variant={trustBadge.variant}>
                          {t('trustBadge', { score: trustBadge.score })}
                        </Badge>
                      );
                    })()}
                  </div>
                  <h2 className="mt-[0px]! mb-[4px]! flex items-center gap-[8px] text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
                    <HomeSpriteIcon
                      name="shop"
                      aria-hidden="true"
                      className="shrink-0 text-ink-primary"
                    />
                    <ContentText
                      text={inspectResult.merchantProfile.name}
                      locale={locale}
                    />
                  </h2>
                  <div className="text-[13px] text-fg-secondary">
                    {/* No analysed reviews: no review risk number
                        (DOS/Rate#1258). */}
                    {/* No DOSafe score: no number either (DOS/Rate#1465). */}
                    {(() => {
                      const profile = inspectResult.merchantProfile;
                      const scam = knownDosafeRiskScore(profile);
                      const b = (chunks: React.ReactNode) => (
                        <strong>{chunks}</strong>
                      );
                      if (
                        hasReviewRiskEvidence(profile.review_risk_breakdown)
                      ) {
                        return scam == null
                          ? t.rich('merchantRiskLineNoScam', {
                              review: profile.review_risk_score,
                              b,
                            })
                          : t.rich('merchantRiskLine', {
                              scam,
                              review: profile.review_risk_score,
                              b,
                            });
                      }
                      return scam == null
                        ? t.rich('merchantRiskLineNoData', { b })
                        : t.rich('merchantRiskLineNoReviews', { scam, b });
                    })()}{' '}
                    •{' '}
                    <strong>
                      {t('trackingProductsCount', {
                        count: sanitizeHeroInspectorCount(
                          inspectResult.merchantProfile.product_count
                        ),
                      })}
                    </strong>
                  </div>
                </div>
                <Button variant="primary" size="default" wrap asChild>
                  <IntentLink
                    href={`/merchants/${inspectResult.merchantProfile.id}`}
                  >
                    {t('openMerchantProfileBtn')}
                  </IntentLink>
                </Button>
              </div>
            ) : (
              <div className="flex flex-col items-start justify-between gap-[16px] md:flex-row md:items-center">
                <div>
                  <h2 className="mt-[0px]! mb-[4px]! flex items-center gap-[8px] text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
                    <HomeSpriteIcon
                      name="exclamationTriangleFill"
                      aria-hidden="true"
                      className="shrink-0 text-ink-warning"
                    />
                    {t('unmatchedHeading')}
                  </h2>
                  <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                    {t('unmatchedDesc')}
                  </p>
                </div>
                <Button variant="outline-primary" size="default" wrap asChild>
                  <IntentLink
                    href={`/smartphones?q=${encodeURIComponent(sanitizeHeroInspectInput(inspectResult.query, MAX_HERO_QUERY_LENGTH))}`}
                  >
                    {t('searchInSmartphonesBtn')}
                  </IntentLink>
                </Button>
              </div>
            )}
          </div>
        </Card>
      )}
    </div>
  );
}
