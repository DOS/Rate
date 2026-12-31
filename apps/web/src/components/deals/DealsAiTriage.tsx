'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  BuyOrWaitConfidenceBand,
  BuyOrWaitDataStatus,
  BuyOrWaitLocale,
  BuyOrWaitResult,
  BuyOrWaitReviewTrustStatus,
  BuyOrWaitSignals,
  BuyOrWaitVerdict,
} from '@/lib/buy-or-wait';
import {
  isNonRetailCategoryOrEntity,
  MAX_VALID_VND_PRICE,
} from '@/lib/category-entity-slugs';
import { getCategoryRouteHref } from '@/lib/category-route-href';
import {
  isPlainRecord,
  normalizeZero,
  sanitizeLoneSurrogates,
  sliceUtf16Safe,
} from '@/lib/client-guards';
import type { CrossPlatformDealRadarItem } from '@/lib/deal-radar-client';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import { resolveListingPriceCurrency } from '@/lib/listing-price-currency';
import {
  formatPlainPercent,
  formatPriceVnd,
  toFormatLocale,
} from '@/lib/locale-format';
import { formatExpertStarsText } from '@/lib/rating-display';
import { cn } from '@/lib/utils';
import {
  isRateAssistantEnabled,
  openAssistantWithPrompt,
} from '@/components/assistant/LazyAssistantHost';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import { IntentLink } from '@/components/elementary/IntentLink';
import StoreBadge from '@/components/elementary/StoreBadge';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  computeWatchlistTargetPrice,
  getWatchlist,
  MAX_WATCHLIST_ITEMS,
  MIN_WATCHLIST_TARGET_PRICE,
  sanitizeWatchlistTargetPrice,
  subscribeWatchlist,
  upsertWatchlistItem,
  type WatchlistItem,
} from '@/components/watchlist/watchlist-store';
import {
  localizedDealProductName,
  resolveRadarProductHref,
} from './deals-scoring';
import {
  DEALS_TRIAGE_MAX_ITEMS,
  resolveDealsAiTriageCopy,
  resolveDealsAiTriageLocale,
  type DealsAiTriageLocale,
} from './deals-ai-triage-copy';

export { DEALS_TRIAGE_MAX_ITEMS };
export const DEALS_TRIAGE_MAX_CONCURRENCY = 3;
export const DEALS_TRIAGE_MAX_RESPONSE_BYTES = 64 * 1024;
export const DEALS_TRIAGE_REQUEST_TIMEOUT_MS = 10_000;
export const DEALS_TRIAGE_CLAW_PROMPT_MAX_LEN = 1_800;
const MAX_TRIAGE_SCAN_ITEMS = 100;
const MAX_TRIAGE_CLAW_ITEMS = 12;
const MAX_TRIAGE_CLAW_NAME_LEN = 80;
const MAX_SLUG_LEN = 120;
const MAX_TRIAGE_REASONS = 5;
const MAX_TRIAGE_REASON_SCAN = 20;
const MAX_TRIAGE_REASON_LEN = 240;
const MAX_OBSERVED_AT_LEN = 64;
const MAX_CANONICAL_URL_LEN = 512;
const SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const UNICODE_DASH_RE = /[\u2013\u2014]/g;
const TEN_POINT_RATING_RE =
  /(?<![\w/.,-])\d+(?:[.,]\d+)?\s*\/\s*10(?:\.0)?(?![\w/])/g;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const TRIAGE_VERDICT_ORDER: readonly BuyOrWaitVerdict[] = [
  'buy_now',
  'good_price',
  'wait_for_drop',
  'avoid_inflated',
] as const;

const VALID_VERDICTS = new Set<string>(TRIAGE_VERDICT_ORDER);
const VALID_CONFIDENCE_BANDS = new Set<string>(['high', 'medium', 'low']);
const VALID_OMNIBUS_STATUSES = new Set<string>([
  'omnibus_30d_certified',
  'partial_window',
  'blackout_gap',
  'insufficient_history',
]);
const VALID_OMNIBUS_VERDICTS = new Set<string>([
  'fake_strikethrough_above_floor',
  'exaggerated_strikethrough',
  'verified_omnibus_reduction',
  'below_30d_floor',
  'at_or_above_30d_floor',
  'unverified_window',
]);
const VALID_CYCLE_SIGNALS = new Set<string>([
  'buy_now_floor',
  'fair_market',
  'above_recent_floor',
  'insufficient_data',
]);
const VALID_REVIEW_TRUST_STATUSES = new Set<string>([
  'verified',
  'caution',
  'unverified',
]);

const VERDICT_RANK: Readonly<Record<BuyOrWaitVerdict, number>> = {
  buy_now: 0,
  good_price: 1,
  wait_for_drop: 2,
  avoid_inflated: 3,
};

const VERDICT_BADGE_VARIANT: Readonly<Record<BuyOrWaitVerdict, BadgeVariant>> =
  {
    buy_now: 'success',
    good_price: 'info',
    wait_for_drop: 'warning',
    avoid_inflated: 'danger',
  };

const CONFIDENCE_BADGE_VARIANT: Readonly<
  Record<BuyOrWaitConfidenceBand, BadgeVariant>
> = {
  high: 'success',
  medium: 'warning',
  low: 'secondary',
};

export interface DealsAiTriageProps {
  readonly genuineDeals: readonly CrossPlatformDealRadarItem[];
  readonly locale?: string;
  readonly autoStart?: boolean;
  /** SSR or unit-test fixture overrides. */
  readonly initialResults?: Readonly<Record<string, BuyOrWaitResult>>;
  readonly initialErrors?: Readonly<Record<string, string>>;
  readonly initialWatchedSlugs?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly maxConcurrency?: number;
  readonly upsertWatchlistFn?: (item: WatchlistItem) => WatchlistItem[];
  readonly readWatchlistFn?: () => WatchlistItem[];
}

export interface PartitionedTriageDeals {
  readonly eligible: CrossPlatformDealRadarItem[];
  readonly totalEligible: number;
  readonly skippedNonRetail: number;
  readonly skippedPct: number;
}

export interface TriageVerdictSummary {
  readonly buy_now: number;
  readonly good_price: number;
  readonly wait_for_drop: number;
  readonly avoid_inflated: number;
  readonly insufficientData: number;
  readonly total: number;
}

export type ParsedTriagePayload =
  | { readonly kind: 'ok'; readonly data: BuyOrWaitResult }
  | { readonly kind: 'skip_pct' }
  | { readonly kind: 'invalid' };

type TriageFetchOutcome =
  | { readonly kind: 'ok'; readonly data: BuyOrWaitResult }
  | { readonly kind: 'skip_pct' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'aborted' };

export interface TriageInFlightEntry {
  readonly promise: Promise<TriageFetchOutcome>;
  readonly controller: AbortController;
}

export interface TriageBatchResult {
  readonly results: Record<string, BuyOrWaitResult>;
  readonly errors: Record<string, string>;
  readonly skippedPctSlugs: string[];
  readonly aborted: boolean;
}

export interface TriageWatchPersistResult {
  readonly confirmedSlugs: string[];
  readonly skippedExistingSlugs: string[];
  readonly capacitySkippedSlugs: string[];
  readonly failedSlugs: string[];
  readonly persistedItems: WatchlistItem[];
}

export function clampTriageConcurrency(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEALS_TRIAGE_MAX_CONCURRENCY;
  }
  return Math.max(1, Math.min(DEALS_TRIAGE_MAX_CONCURRENCY, Math.floor(raw)));
}

export function buildDealsTriageCacheKey(
  slug: string,
  locale: DealsAiTriageLocale
): string {
  return `${slug.trim().toLowerCase()}:${locale}`;
}

function sanitizeTriageSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SLUG_LEN ||
    trimmed.includes('..') ||
    UNSAFE_KEYS.has(trimmed.toLowerCase()) ||
    !SLUG_RE.test(trimmed)
  ) {
    return '';
  }
  return trimmed;
}

function readOptionalEntityType(item: unknown): unknown {
  if (!isPlainRecord(item)) return undefined;
  try {
    if (Object.hasOwn(item, 'entityType')) return item.entityType;
    if (Object.hasOwn(item, 'entity_type')) return item.entity_type;
  } catch {
    return undefined;
  }
  return undefined;
}

export function partitionTriageDeals(
  items: readonly CrossPlatformDealRadarItem[],
  maxItems: number = DEALS_TRIAGE_MAX_ITEMS
): PartitionedTriageDeals {
  const safeMax =
    typeof maxItems === 'number' && Number.isFinite(maxItems)
      ? Math.max(0, Math.min(DEALS_TRIAGE_MAX_ITEMS, Math.floor(maxItems)))
      : DEALS_TRIAGE_MAX_ITEMS;
  const allEligible: CrossPlatformDealRadarItem[] = [];
  const seen = new Set<string>();
  let skippedNonRetail = 0;
  let skippedPct = 0;

  if (!Array.isArray(items)) {
    return { eligible: [], totalEligible: 0, skippedNonRetail, skippedPct };
  }

  const scanLimit = Math.min(items.length, MAX_TRIAGE_SCAN_ITEMS);
  for (let i = 0; i < scanLimit; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const slug = sanitizeTriageSlug(item.productSlug);
    if (!slug) continue;

    if (
      isNonRetailCategoryOrEntity(
        item.categorySlug,
        readOptionalEntityType(item)
      )
    ) {
      skippedNonRetail += 1;
      continue;
    }

    const currency =
      item.currency === 'PCT' || item.currency === 'VND'
        ? item.currency
        : resolveListingPriceCurrency({ categorySlug: item.categorySlug });
    if (currency === 'PCT') {
      skippedPct += 1;
      continue;
    }

    const price = item.priceCurrent;
    if (
      typeof price !== 'number' ||
      !Number.isFinite(price) ||
      price <= 0 ||
      price > MAX_VALID_VND_PRICE
    ) {
      continue;
    }

    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    allEligible.push(item);
  }

  return {
    eligible: allEligible.slice(0, safeMax),
    totalEligible: allEligible.length,
    skippedNonRetail,
    skippedPct,
  };
}

function readOwnValue(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function readOptionalFiniteNumber(
  obj: Record<string, unknown>,
  key: string,
  min?: number,
  max?: number
): number | null {
  const val = readOwnValue(obj, key);
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  if (min !== undefined && val < min) return null;
  if (max !== undefined && val > max) return null;
  return normalizeZero(val);
}

function readOptionalPositivePrice(
  obj: Record<string, unknown>,
  key: string
): number | null {
  const val = readOwnValue(obj, key);
  if (
    typeof val !== 'number' ||
    !Number.isFinite(val) ||
    val <= 0 ||
    val > MAX_VALID_VND_PRICE
  ) {
    return null;
  }
  return val;
}

function readOptionalNonNegativeInt(
  obj: Record<string, unknown>,
  key: string
): number {
  const val = readOwnValue(obj, key);
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return 0;
  return Math.floor(val);
}

function sanitizeTriageText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(UNICODE_DASH_RE, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, maxLen);
}

function sanitizeTriageReasons(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const scanLimit = Math.min(raw.length, MAX_TRIAGE_REASON_SCAN);
  for (let i = 0; i < scanLimit && out.length < MAX_TRIAGE_REASONS; i += 1) {
    const cleaned = sanitizeTriageText(raw[i], MAX_TRIAGE_REASON_LEN);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function sanitizeCanonicalUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CANONICAL_URL_LEN) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

export function parseBuyOrWaitResponse(
  raw: unknown,
  expectedSlug: string
): ParsedTriagePayload {
  if (!isPlainRecord(raw) || raw.ok !== true || !isPlainRecord(raw.data)) {
    return { kind: 'invalid' };
  }
  const data = raw.data;
  const rawSlug = readOwnValue(data, 'slug');
  const slug = typeof rawSlug === 'string' ? rawSlug.trim() : '';
  if (!slug || slug.toLowerCase() !== expectedSlug.trim().toLowerCase()) {
    return { kind: 'invalid' };
  }
  const currency = readOwnValue(data, 'currency');
  if (currency === 'PCT') {
    return { kind: 'skip_pct' };
  }
  if (currency !== 'VND') {
    return { kind: 'invalid' };
  }
  const verdict = readOwnValue(data, 'verdict');
  if (typeof verdict !== 'string' || !VALID_VERDICTS.has(verdict)) {
    return { kind: 'invalid' };
  }
  const confidence = readOwnValue(data, 'confidence');
  if (
    typeof confidence !== 'number' ||
    !Number.isFinite(confidence) ||
    confidence < 0 ||
    confidence > 100
  ) {
    return { kind: 'invalid' };
  }
  const confidenceBand = readOwnValue(data, 'confidenceBand');
  if (
    typeof confidenceBand !== 'string' ||
    !VALID_CONFIDENCE_BANDS.has(confidenceBand)
  ) {
    return { kind: 'invalid' };
  }
  const rawSignals = readOwnValue(data, 'signals');
  if (!isPlainRecord(rawSignals)) {
    return { kind: 'invalid' };
  }
  const rawSuggested = readOwnValue(data, 'suggestedTargetPriceVnd');
  if (
    rawSuggested !== null &&
    rawSuggested !== undefined &&
    (typeof rawSuggested !== 'number' ||
      !Number.isFinite(rawSuggested) ||
      rawSuggested <= 0 ||
      rawSuggested > MAX_VALID_VND_PRICE)
  ) {
    return { kind: 'invalid' };
  }

  const rawDataStatus = readOwnValue(data, 'dataStatus');
  const insufficientData =
    readOwnValue(data, 'insufficientData') === true ||
    rawDataStatus === 'insufficient_data';
  const dataStatus: BuyOrWaitDataStatus = insufficientData
    ? 'insufficient_data'
    : 'ok';
  const rawLocale = readOwnValue(data, 'locale');
  const parsedLocale: BuyOrWaitLocale = rawLocale === 'en' ? 'en' : 'vi';

  const rawOmnibusStatus = readOwnValue(rawSignals, 'omnibusStatus');
  const omnibusStatus: BuyOrWaitSignals['omnibusStatus'] =
    typeof rawOmnibusStatus === 'string' &&
    VALID_OMNIBUS_STATUSES.has(rawOmnibusStatus)
      ? (rawOmnibusStatus as BuyOrWaitSignals['omnibusStatus'])
      : 'insufficient_history';

  const rawOmnibusVerdict = readOwnValue(rawSignals, 'omnibusVerdict');
  const omnibusVerdict: BuyOrWaitSignals['omnibusVerdict'] =
    typeof rawOmnibusVerdict === 'string' &&
    VALID_OMNIBUS_VERDICTS.has(rawOmnibusVerdict)
      ? (rawOmnibusVerdict as BuyOrWaitSignals['omnibusVerdict'])
      : 'unverified_window';

  const rawCycleSignal = readOwnValue(rawSignals, 'cycle90dSignal');
  const cycle90dSignal: BuyOrWaitSignals['cycle90dSignal'] =
    typeof rawCycleSignal === 'string' &&
    VALID_CYCLE_SIGNALS.has(rawCycleSignal)
      ? (rawCycleSignal as BuyOrWaitSignals['cycle90dSignal'])
      : 'insufficient_data';

  const rawReviewTrustStatus = readOwnValue(rawSignals, 'reviewTrustStatus');
  const reviewTrustStatus: BuyOrWaitReviewTrustStatus =
    typeof rawReviewTrustStatus === 'string' &&
    VALID_REVIEW_TRUST_STATUSES.has(rawReviewTrustStatus)
      ? (rawReviewTrustStatus as BuyOrWaitReviewTrustStatus)
      : 'unverified';

  const signals: BuyOrWaitSignals = {
    omnibusStatus,
    omnibusVerdict,
    isOmnibusCertified: readOwnValue(rawSignals, 'isOmnibusCertified') === true,
    observedSpanDays:
      readOptionalFiniteNumber(rawSignals, 'observedSpanDays', 0) ?? 0,
    validObservationCount: readOptionalNonNegativeInt(
      rawSignals,
      'validObservationCount'
    ),
    percentile90d: readOptionalFiniteNumber(
      rawSignals,
      'percentile90d',
      0,
      100
    ),
    cycle90dSignal,
    lowestInStockPriceVnd: readOptionalPositivePrice(
      rawSignals,
      'lowestInStockPriceVnd'
    ),
    claimedOriginalPriceVnd: readOptionalPositivePrice(
      rawSignals,
      'claimedOriginalPriceVnd'
    ),
    priorFloorPriceVnd: readOptionalPositivePrice(
      rawSignals,
      'priorFloorPriceVnd'
    ),
    low90dVnd: readOptionalPositivePrice(rawSignals, 'low90dVnd'),
    high90dVnd: readOptionalPositivePrice(rawSignals, 'high90dVnd'),
    median90dVnd: readOptionalPositivePrice(rawSignals, 'median90dVnd'),
    deltaVsPriorFloorPct: readOptionalFiniteNumber(
      rawSignals,
      'deltaVsPriorFloorPct'
    ),
    claimedVsPriorFloorMarkupPct: readOptionalFiniteNumber(
      rawSignals,
      'claimedVsPriorFloorMarkupPct'
    ),
    trustedOfferCount: readOptionalNonNegativeInt(
      rawSignals,
      'trustedOfferCount'
    ),
    inStockOfferCount: readOptionalNonNegativeInt(
      rawSignals,
      'inStockOfferCount'
    ),
    outOfStockOfferCount: readOptionalNonNegativeInt(
      rawSignals,
      'outOfStockOfferCount'
    ),
    reviewTrustStatus,
    reviewAuthenticPct: readOptionalFiniteNumber(
      rawSignals,
      'reviewAuthenticPct',
      0,
      100
    ),
    reviewTotalAnalyzed: readOptionalNonNegativeInt(
      rawSignals,
      'reviewTotalAnalyzed'
    ),
    stockCount: readOptionalNonNegativeInt(rawSignals, 'stockCount'),
    windowTruncated: readOwnValue(rawSignals, 'windowTruncated') === true,
  };

  const normalized: BuyOrWaitResult = {
    slug,
    locale: parsedLocale,
    currency: 'VND',
    verdict: verdict as BuyOrWaitVerdict,
    dataStatus,
    insufficientData,
    confidence: normalizeZero(confidence),
    confidenceBand: confidenceBand as BuyOrWaitConfidenceBand,
    suggestedTargetPriceVnd:
      !insufficientData && typeof rawSuggested === 'number'
        ? rawSuggested
        : null,
    reasons: sanitizeTriageReasons(readOwnValue(data, 'reasons')),
    signals,
    observedAt: sanitizeTriageText(
      readOwnValue(data, 'observedAt'),
      MAX_OBSERVED_AT_LEN
    ),
    canonicalUrl: sanitizeCanonicalUrl(readOwnValue(data, 'canonicalUrl')),
  };

  return {
    kind: 'ok',
    data: normalized,
  };
}

export function summarizeTriageVerdicts(
  results: readonly BuyOrWaitResult[]
): TriageVerdictSummary {
  let buyNow = 0;
  let goodPrice = 0;
  let waitForDrop = 0;
  let avoidInflated = 0;
  let insufficientData = 0;

  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (!r) continue;
    if (r.insufficientData) {
      insufficientData += 1;
      continue;
    }
    switch (r.verdict) {
      case 'buy_now':
        buyNow += 1;
        break;
      case 'good_price':
        goodPrice += 1;
        break;
      case 'wait_for_drop':
        waitForDrop += 1;
        break;
      case 'avoid_inflated':
        avoidInflated += 1;
        break;
    }
  }

  return {
    buy_now: buyNow,
    good_price: goodPrice,
    wait_for_drop: waitForDrop,
    avoid_inflated: avoidInflated,
    insufficientData,
    total: buyNow + goodPrice + waitForDrop + avoidInflated,
  };
}

export function rankTriageDeals(
  entries: readonly CrossPlatformDealRadarItem[],
  resultsBySlug: Readonly<Record<string, BuyOrWaitResult>>,
  errorsBySlug: Readonly<Record<string, string>>
): CrossPlatformDealRadarItem[] {
  return entries
    .map((entry, originalIndex) => {
      const slug = entry.productSlug;
      const advice = Object.hasOwn(resultsBySlug, slug)
        ? resultsBySlug[slug]
        : undefined;
      const hasError = Object.hasOwn(errorsBySlug, slug);
      return { entry, advice, hasError, originalIndex };
    })
    .sort((a, b) => {
      const aTier = a.advice
        ? a.advice.insufficientData
          ? 1
          : 0
        : a.hasError
          ? 3
          : 2;
      const bTier = b.advice
        ? b.advice.insufficientData
          ? 1
          : 0
        : b.hasError
          ? 3
          : 2;
      if (aTier !== bTier) return aTier - bTier;

      if (a.advice && b.advice) {
        if (!a.advice.insufficientData && !b.advice.insufficientData) {
          const verdictDiff =
            VERDICT_RANK[a.advice.verdict] - VERDICT_RANK[b.advice.verdict];
          if (verdictDiff !== 0) return verdictDiff;
        }

        const confDiff = b.advice.confidence - a.advice.confidence;
        if (confDiff !== 0) return confDiff;

        const aSavings = Number.isFinite(a.entry.savingsVsMedianPct)
          ? a.entry.savingsVsMedianPct
          : 0;
        const bSavings = Number.isFinite(b.entry.savingsVsMedianPct)
          ? b.entry.savingsVsMedianPct
          : 0;
        if (bSavings !== aSavings) return bSavings - aSavings;
      }

      return a.originalIndex - b.originalIndex;
    })
    .map((row) => row.entry);
}

export function selectFailedTriageEntries(
  entries: readonly CrossPlatformDealRadarItem[],
  errorsBySlug: Readonly<Record<string, string>>
): CrossPlatformDealRadarItem[] {
  const failed: CrossPlatformDealRadarItem[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    if (Object.hasOwn(errorsBySlug, entry.productSlug)) {
      failed.push(entry);
    }
  }
  return failed;
}

export interface BuildDealsTriageClawPromptParams {
  readonly entries: readonly CrossPlatformDealRadarItem[];
  readonly resultsBySlug: Readonly<Record<string, BuyOrWaitResult>>;
  readonly errorsBySlug?: Readonly<Record<string, string>>;
  readonly locale: DealsAiTriageLocale;
  readonly maxItems?: number;
  readonly maxLength?: number;
}

function sanitizeTriageClawName(raw: unknown, maxLen: number): string {
  const cleaned = sanitizeTriageText(raw, maxLen);
  if (!cleaned) return '';
  return cleaned.replace(TEN_POINT_RATING_RE, '').replace(/\s+/g, ' ').trim();
}

export function buildDealsTriageClawPrompt(
  params: BuildDealsTriageClawPromptParams
): string | null {
  if (!Array.isArray(params.entries) || params.entries.length === 0) {
    return null;
  }
  const copy = resolveDealsAiTriageCopy(params.locale);
  const formatLocale = toFormatLocale(params.locale);
  const maxItems =
    typeof params.maxItems === 'number' && Number.isFinite(params.maxItems)
      ? Math.max(
          1,
          Math.min(MAX_TRIAGE_CLAW_ITEMS, Math.floor(params.maxItems))
        )
      : DEALS_TRIAGE_MAX_ITEMS;
  const maxLen =
    typeof params.maxLength === 'number' && Number.isFinite(params.maxLength)
      ? Math.max(
          120,
          Math.min(
            DEALS_TRIAGE_CLAW_PROMPT_MAX_LEN,
            Math.floor(params.maxLength)
          )
        )
      : DEALS_TRIAGE_CLAW_PROMPT_MAX_LEN;
  const errorsBySlug = params.errorsBySlug;

  const eligibleEntries: Array<{
    readonly entry: CrossPlatformDealRadarItem;
    readonly slug: string;
    readonly advice: BuyOrWaitResult | undefined;
    readonly priceVnd: number;
  }> = [];
  const seen = new Set<string>();
  const scanLimit = Math.min(params.entries.length, MAX_TRIAGE_SCAN_ITEMS);

  for (let i = 0; i < scanLimit; i += 1) {
    const entry = params.entries[i];
    if (!entry || typeof entry !== 'object') continue;
    const slug = sanitizeTriageSlug(entry.productSlug);
    if (!slug) continue;
    if (
      isNonRetailCategoryOrEntity(
        entry.categorySlug,
        readOptionalEntityType(entry)
      )
    ) {
      continue;
    }
    const currency =
      entry.currency === 'PCT' || entry.currency === 'VND'
        ? entry.currency
        : resolveListingPriceCurrency({ categorySlug: entry.categorySlug });
    if (currency === 'PCT') continue;

    const advice = Object.hasOwn(params.resultsBySlug, entry.productSlug)
      ? params.resultsBySlug[entry.productSlug]
      : undefined;
    if (advice && advice.currency === 'PCT') continue;

    const { priceVnd } = resolveEvaluatedPriceVnd(entry, advice);
    if (
      typeof priceVnd !== 'number' ||
      !Number.isFinite(priceVnd) ||
      priceVnd <= 0 ||
      priceVnd > MAX_VALID_VND_PRICE
    ) {
      continue;
    }

    const key = slug.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    eligibleEntries.push({ entry, slug, advice, priceVnd });
  }

  if (eligibleEntries.length === 0) return null;

  const analyzed: BuyOrWaitResult[] = [];
  for (let i = 0; i < eligibleEntries.length; i += 1) {
    const advice = eligibleEntries[i]!.advice;
    if (advice) analyzed.push(advice);
  }
  const summary = summarizeTriageVerdicts(analyzed);

  const header = copy.askClawIntro;
  const footer = copy.askClawQuestion;
  const fixedParts: string[] = [header];
  if (summary.total > 0 || summary.insufficientData > 0) {
    fixedParts.push(
      copy.askClawSummary({
        buyNow: summary.buy_now,
        goodPrice: summary.good_price,
        waitForDrop: summary.wait_for_drop,
        avoidInflated: summary.avoid_inflated,
        insufficientData: summary.insufficientData,
      })
    );
  }

  const lines: string[] = [];
  let usedLen = fixedParts.join('\n').length + 1 + footer.length;
  let included = 0;

  for (let i = 0; i < eligibleEntries.length && included < maxItems; i += 1) {
    const row = eligibleEntries[i]!;
    const rawName = localizedDealProductName(row.entry, params.locale);
    const displayName =
      sanitizeTriageClawName(rawName, MAX_TRIAGE_CLAW_NAME_LEN) || row.slug;
    const label =
      displayName.toLowerCase() === row.slug.toLowerCase()
        ? row.slug
        : `${displayName} (${row.slug})`;
    const priceText = formatPriceVnd(row.priceVnd, formatLocale);
    const starText = formatExpertStarsText(
      row.entry.jreviewsScore10,
      params.locale
    );
    const hasError = Boolean(
      errorsBySlug && Object.hasOwn(errorsBySlug, row.entry.productSlug)
    );
    const statusLabel = !row.advice
      ? hasError
        ? copy.askClawError
        : copy.askClawPending
      : row.advice.insufficientData
        ? copy.askClawInsufficient
        : copy.verdictLabels[row.advice.verdict];

    const segments = [priceText];
    if (starText) segments.push(starText);
    segments.push(statusLabel);

    const line = `- ${label}: ${segments.join(', ')}`;
    const remainingAfter = eligibleEntries.length - (included + 1);
    const reserveForMore =
      remainingAfter > 0 ? copy.askClawMore(remainingAfter).length + 1 : 0;
    if (usedLen + line.length + 1 + reserveForMore > maxLen && included > 0) {
      break;
    }
    lines.push(line);
    usedLen += line.length + 1;
    included += 1;
  }

  if (lines.length === 0) return null;
  const remaining = eligibleEntries.length - included;
  const parts = [...fixedParts, ...lines];
  if (remaining > 0) {
    parts.push(copy.askClawMore(remaining));
  }
  parts.push(footer);

  const joined = sanitizeLoneSurrogates(parts.join('\n'))
    .replace(UNICODE_DASH_RE, '-')
    .trim();
  if (!joined) return null;
  const bounded = sliceUtf16Safe(joined, maxLen).trim();
  return bounded.length > 0 ? bounded : null;
}

export function formatTriageDeltaVsPriorFloor(
  deltaPct: number | null | undefined,
  locale: DealsAiTriageLocale
): string | null {
  if (typeof deltaPct !== 'number' || !Number.isFinite(deltaPct)) {
    return null;
  }
  const normalized = normalizeZero(deltaPct);
  const absText = formatPlainPercent(Math.abs(normalized), locale);
  if (normalized > 0) return `+${absText}%`;
  if (normalized < 0) return `-${absText}%`;
  return `${absText}%`;
}

export function resolveEvaluatedPriceVnd(
  entry: CrossPlatformDealRadarItem,
  advice: BuyOrWaitResult | null | undefined
): { readonly priceVnd: number; readonly isMarketLow: boolean } {
  const evaluated = advice?.signals?.lowestInStockPriceVnd;
  if (
    typeof evaluated === 'number' &&
    Number.isFinite(evaluated) &&
    evaluated > 0 &&
    evaluated <= MAX_VALID_VND_PRICE
  ) {
    return { priceVnd: evaluated, isMarketLow: true };
  }
  return { priceVnd: entry.priceCurrent, isMarketLow: false };
}

export function resolveTriageWatchTargetPrice(
  entry: CrossPlatformDealRadarItem,
  advice: BuyOrWaitResult | null | undefined
): number {
  const { priceVnd } = resolveEvaluatedPriceVnd(entry, advice);
  const suggested = advice?.suggestedTargetPriceVnd;
  if (
    advice &&
    !advice.insufficientData &&
    typeof suggested === 'number' &&
    Number.isFinite(suggested) &&
    suggested >= MIN_WATCHLIST_TARGET_PRICE &&
    suggested <= MAX_VALID_VND_PRICE
  ) {
    return sanitizeWatchlistTargetPrice(suggested, priceVnd, 'VND');
  }
  return computeWatchlistTargetPrice(priceVnd, 5, 'VND');
}

export function buildTriageWatchlistItem(
  entry: CrossPlatformDealRadarItem,
  advice: BuyOrWaitResult | null | undefined,
  locale: DealsAiTriageLocale
): WatchlistItem {
  const cleanSlug = sanitizeTriageSlug(entry.productSlug);
  const displayName = localizedDealProductName(entry, locale) || cleanSlug;
  const { priceVnd } = resolveEvaluatedPriceVnd(entry, advice);

  // Do not persist `jreviewsScore10` as an expert rating: radar scores may fall
  // back to buyer/marketplace ratings without verified expert provenance.
  return {
    slug: cleanSlug,
    name: displayName,
    brand: typeof entry.brand === 'string' ? entry.brand.trim() : '',
    categoryPath: getCategoryRouteHref(entry.categorySlug),
    thumbnail: entry.imageUrl ?? null,
    priceWhenAdded: priceVnd,
    targetPrice: resolveTriageWatchTargetPrice(entry, advice),
    currency: 'VND',
    addedAt: new Date().toISOString(),
  };
}

export function isBulkAutoWatchCandidate(
  entry: CrossPlatformDealRadarItem,
  advice: BuyOrWaitResult | null | undefined,
  watchedSlugsLower: ReadonlySet<string>
): boolean {
  if (!advice || advice.currency !== 'VND' || advice.insufficientData) {
    return false;
  }
  if (advice.verdict !== 'buy_now') return false;
  const key = entry.productSlug.trim().toLowerCase();
  if (!key || watchedSlugsLower.has(key)) return false;
  return true;
}

/**
 * Persists one or more triaged deals into the browser watchlist and re-reads
 * `getWatchlist()` to confirm actual persistence before returning success badges.
 */
export function persistTriageWatchItems(
  entries: readonly CrossPlatformDealRadarItem[],
  resultsBySlug: Readonly<Record<string, BuyOrWaitResult>>,
  locale: DealsAiTriageLocale,
  deps?: {
    readonly upsertFn?: (item: WatchlistItem) => WatchlistItem[];
    readonly readWatchlistFn?: () => WatchlistItem[];
    readonly maxItems?: number;
  }
): TriageWatchPersistResult {
  const upsertFn = deps?.upsertFn ?? upsertWatchlistItem;
  const readWatchlistFn = deps?.readWatchlistFn ?? getWatchlist;
  const maxItems =
    typeof deps?.maxItems === 'number' && Number.isFinite(deps.maxItems)
      ? Math.max(0, Math.min(MAX_WATCHLIST_ITEMS, Math.floor(deps.maxItems)))
      : MAX_WATCHLIST_ITEMS;

  const existingKeys = new Set<string>();
  let initialReadFailed = false;
  try {
    const current = readWatchlistFn();
    for (let i = 0; i < current.length; i += 1) {
      const slug = current[i]?.slug;
      if (typeof slug === 'string' && slug.trim()) {
        existingKeys.add(slug.trim().toLowerCase());
      }
    }
  } catch {
    initialReadFailed = true;
  }

  const attemptedSlugs: string[] = [];
  const skippedExistingSlugs: string[] = [];
  const capacitySkippedSlugs: string[] = [];
  const failedSlugs: string[] = [];
  const seenBatchKeys = new Set<string>();
  let remainingCapacity = Math.max(0, maxItems - existingKeys.size);

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    const slug = sanitizeTriageSlug(entry.productSlug);
    if (!slug) continue;
    const key = slug.toLowerCase();
    if (seenBatchKeys.has(key)) continue;
    seenBatchKeys.add(key);

    if (initialReadFailed) {
      failedSlugs.push(slug);
      continue;
    }
    if (existingKeys.has(key)) {
      skippedExistingSlugs.push(slug);
      continue;
    }
    // Check remaining watchlist capacity before inserting so existing alerts
    // and custom target prices are never silently evicted by slice(0, 50).
    if (remainingCapacity <= 0) {
      capacitySkippedSlugs.push(slug);
      continue;
    }
    const advice = Object.hasOwn(resultsBySlug, entry.productSlug)
      ? resultsBySlug[entry.productSlug]
      : undefined;
    try {
      upsertFn(buildTriageWatchlistItem(entry, advice, locale));
    } catch {
      // Fall through to persistence re-read check.
    }
    existingKeys.add(key);
    remainingCapacity -= 1;
    attemptedSlugs.push(slug);
  }

  let persistedItems: WatchlistItem[] = [];
  try {
    persistedItems = readWatchlistFn();
  } catch {
    persistedItems = [];
  }

  const persistedKeys = new Set<string>();
  for (let i = 0; i < persistedItems.length; i += 1) {
    const row = persistedItems[i];
    if (!row || typeof row.slug !== 'string') continue;
    persistedKeys.add(row.slug.trim().toLowerCase());
  }

  const confirmedSlugs: string[] = [];
  for (let i = 0; i < attemptedSlugs.length; i += 1) {
    const slug = attemptedSlugs[i]!;
    if (persistedKeys.has(slug.toLowerCase())) {
      confirmedSlugs.push(slug);
    } else {
      failedSlugs.push(slug);
    }
  }

  return {
    confirmedSlugs,
    skippedExistingSlugs,
    capacitySkippedSlugs,
    failedSlugs,
    persistedItems,
  };
}

function createLinkedAbortController(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number
): {
  readonly controller: AbortController;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const onParentAbort = () => {
    try {
      controller.abort();
    } catch {
      // Ignore already-aborted errors.
    }
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timerId =
    timeoutMs > 0
      ? setTimeout(() => {
          try {
            controller.abort();
          } catch {
            // Ignore timeout abort failures.
          }
        }, timeoutMs)
      : null;

  return {
    controller,
    cleanup: () => {
      if (timerId !== null) clearTimeout(timerId);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

export interface RunBoundedDealsTriageBatchParams {
  readonly items: readonly CrossPlatformDealRadarItem[];
  readonly locale: DealsAiTriageLocale;
  readonly cache: Map<string, BuyOrWaitResult>;
  readonly inFlight?: Map<string, TriageInFlightEntry>;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly maxConcurrency?: number;
  readonly timeoutMs?: number;
  readonly onItemResult?: (
    slug: string,
    outcome: TriageFetchOutcome,
    fromCache: boolean
  ) => void;
  readonly onProgress?: (done: number, total: number) => void;
}

export async function runBoundedDealsTriageBatch(
  params: RunBoundedDealsTriageBatchParams
): Promise<TriageBatchResult> {
  const {
    items,
    locale,
    cache,
    inFlight = new Map<string, TriageInFlightEntry>(),
    signal,
    fetchImpl = fetch,
    maxConcurrency,
    timeoutMs = DEALS_TRIAGE_REQUEST_TIMEOUT_MS,
    onItemResult,
    onProgress,
  } = params;
  const copy = resolveDealsAiTriageCopy(locale);
  const limit = clampTriageConcurrency(maxConcurrency);
  const results: Record<string, BuyOrWaitResult> = Object.create(null);
  const errors: Record<string, string> = Object.create(null);
  const skippedPctSlugs: string[] = [];

  const total = items.length;
  if (total === 0 || signal?.aborted) {
    return {
      results,
      errors,
      skippedPctSlugs,
      aborted: Boolean(signal?.aborted),
    };
  }

  let nextIndex = 0;
  let doneCount = 0;

  const fetchOne = async (slug: string): Promise<TriageFetchOutcome> => {
    const cacheKey = buildDealsTriageCacheKey(slug, locale);
    const existing = inFlight.get(cacheKey);
    if (existing && !existing.controller.signal.aborted) {
      return existing.promise;
    }

    const { controller, cleanup } = createLinkedAbortController(
      signal,
      timeoutMs
    );
    let inFlightEntry: TriageInFlightEntry | undefined;
    let settled = false;

    const work = (async (): Promise<TriageFetchOutcome> => {
      try {
        const url = `/api/v1/rate/buy-or-wait?slug=${encodeURIComponent(slug)}&locale=${locale}`;
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        });
        if (signal?.aborted) {
          cancelUnreadResponseBody(response);
          return { kind: 'aborted' };
        }
        if (controller.signal.aborted) {
          cancelUnreadResponseBody(response);
          return { kind: 'error', message: copy.errorNetwork };
        }
        if (!response.ok) {
          cancelUnreadResponseBody(response);
          if (response.status === 429) {
            return { kind: 'error', message: copy.errorRateLimited };
          }
          if (response.status === 404) {
            return { kind: 'error', message: copy.errorNotFound };
          }
          if (response.status === 503) {
            return { kind: 'error', message: copy.errorUnavailable };
          }
          return { kind: 'error', message: copy.errorInvalidResponse };
        }
        const bounded = await readBoundedJsonResponse(
          response,
          DEALS_TRIAGE_MAX_RESPONSE_BYTES,
          controller.signal
        );
        if (signal?.aborted) {
          return { kind: 'aborted' };
        }
        if (!bounded.ok && bounded.aborted) {
          return { kind: 'error', message: copy.errorNetwork };
        }
        if (!bounded.ok) {
          return { kind: 'error', message: copy.errorInvalidResponse };
        }
        const parsed = parseBuyOrWaitResponse(bounded.value, slug);
        if (parsed.kind === 'skip_pct') {
          return { kind: 'skip_pct' };
        }
        if (parsed.kind !== 'ok') {
          return { kind: 'error', message: copy.errorInvalidResponse };
        }
        if (signal?.aborted) {
          return { kind: 'aborted' };
        }
        if (controller.signal.aborted) {
          return { kind: 'error', message: copy.errorNetwork };
        }
        cache.set(cacheKey, parsed.data);
        return { kind: 'ok', data: parsed.data };
      } catch {
        if (signal?.aborted) {
          return { kind: 'aborted' };
        }
        return { kind: 'error', message: copy.errorNetwork };
      } finally {
        settled = true;
        cleanup();
        if (inFlightEntry && inFlight.get(cacheKey) === inFlightEntry) {
          inFlight.delete(cacheKey);
        }
      }
    })();

    if (!settled) {
      inFlightEntry = { promise: work, controller };
      inFlight.set(cacheKey, inFlightEntry);
    }
    return work;
  };

  const worker = async (): Promise<void> => {
    while (nextIndex < total) {
      if (signal?.aborted) return;
      const currentIdx = nextIndex;
      nextIndex += 1;
      const entry = items[currentIdx];
      if (!entry) continue;
      const slug = sanitizeTriageSlug(entry.productSlug);
      if (!slug) continue;
      const cacheKey = buildDealsTriageCacheKey(slug, locale);

      const cached = cache.get(cacheKey);
      let outcome: TriageFetchOutcome;
      let fromCache = false;

      if (cached) {
        outcome = { kind: 'ok', data: cached };
        fromCache = true;
      } else {
        outcome = await fetchOne(slug);
      }

      if (signal?.aborted || outcome.kind === 'aborted') {
        return;
      }

      if (outcome.kind === 'ok') {
        results[slug] = outcome.data;
      } else if (outcome.kind === 'skip_pct') {
        skippedPctSlugs.push(slug);
      } else if (outcome.kind === 'error') {
        errors[slug] = outcome.message;
      }

      doneCount += 1;
      onItemResult?.(slug, outcome, fromCache);
      onProgress?.(doneCount, total);
    }
  };

  const workerCount = Math.min(limit, total);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  return {
    results,
    errors,
    skippedPctSlugs,
    aborted: Boolean(signal?.aborted),
  };
}

function copyRecordWithoutProto<T>(
  input?: Readonly<Record<string, T>>
): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  if (!input) return out;
  const keys = Object.keys(input);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    out[key] = input[key]!;
  }
  return out;
}

export default function DealsAiTriage({
  genuineDeals,
  locale,
  autoStart = false,
  initialResults,
  initialErrors,
  initialWatchedSlugs,
  fetchImpl,
  maxConcurrency = DEALS_TRIAGE_MAX_CONCURRENCY,
  upsertWatchlistFn = upsertWatchlistItem,
  readWatchlistFn = getWatchlist,
}: DealsAiTriageProps) {
  const triageLocale = resolveDealsAiTriageLocale(locale);
  const formatLocale = toFormatLocale(triageLocale);
  const copy = resolveDealsAiTriageCopy(triageLocale);
  const headingId = useId();

  const { eligible, totalEligible, skippedNonRetail, skippedPct } = useMemo(
    () => partitionTriageDeals(genuineDeals, DEALS_TRIAGE_MAX_ITEMS),
    [genuineDeals]
  );

  const [results, setResults] = useState<Record<string, BuyOrWaitResult>>(() =>
    copyRecordWithoutProto(initialResults)
  );
  const [errors, setErrors] = useState<Record<string, string>>(() =>
    copyRecordWithoutProto(initialErrors)
  );
  const [cachedSlugs, setCachedSlugs] = useState<Record<string, boolean>>(() =>
    Object.create(null)
  );
  const [runtimeSkippedPctSlugs, setRuntimeSkippedPctSlugs] = useState<
    Record<string, boolean>
  >(() => Object.create(null));
  const [status, setStatus] = useState<'idle' | 'running' | 'done'>(() =>
    Object.keys(initialResults ?? {}).length > 0 ||
    Object.keys(initialErrors ?? {}).length > 0
      ? 'done'
      : 'idle'
  );
  const [progress, setProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });
  const [activeVerdict, setActiveVerdict] = useState<
    'all' | BuyOrWaitVerdict | 'insufficient_data'
  >('all');
  const [watchedSlugs, setWatchedSlugs] = useState<Set<string>>(() => {
    const initial = new Set<string>();
    if (initialWatchedSlugs) {
      for (const slug of initialWatchedSlugs) {
        if (typeof slug === 'string' && slug.trim()) {
          initial.add(slug.trim().toLowerCase());
        }
      }
    }
    return initial;
  });
  const [watchNotice, setWatchNotice] = useState<{
    readonly tone: 'good' | 'warn';
    readonly text: string;
  } | null>(null);

  const eligibleSlugKey = useMemo(
    () =>
      eligible
        .map((d) => d.productSlug.trim().toLowerCase())
        .sort()
        .join('|'),
    [eligible]
  );
  const scanIdentityKey = `${triageLocale}:${eligibleSlugKey}`;

  const cacheRef = useRef<Map<string, BuyOrWaitResult>>(new Map());
  const inFlightRef = useRef<Map<string, TriageInFlightEntry>>(new Map());
  const abortControllerRef = useRef<AbortController | null>(null);
  const autoStartedKeyRef = useRef<string | null>(null);
  const prevEligibleSlugKeyRef = useRef<string>(eligibleSlugKey);
  const eligibleRef = useRef<readonly CrossPlatformDealRadarItem[]>(eligible);

  useEffect(() => {
    eligibleRef.current = eligible;
  }, [eligible]);

  const syncWatchedFromStorage = useCallback(() => {
    if (typeof window === 'undefined') return;
    try {
      const persisted = readWatchlistFn();
      const next = new Set<string>();
      for (let i = 0; i < persisted.length; i += 1) {
        const slug = persisted[i]?.slug;
        if (typeof slug === 'string' && slug.trim()) {
          next.add(slug.trim().toLowerCase());
        }
      }
      setWatchedSlugs(next);
    } catch {
      // Ignore storage read failures in restricted environments.
    }
  }, [readWatchlistFn]);

  useEffect(() => {
    syncWatchedFromStorage();
    return subscribeWatchlist(syncWatchedFromStorage);
  }, [syncWatchedFromStorage]);

  const stopActiveScan = useCallback(() => {
    const active = abortControllerRef.current;
    if (active) {
      active.abort();
      abortControllerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      stopActiveScan();
    };
  }, [stopActiveScan]);

  const runAnalysis = useCallback(
    async (
      targetItems: readonly CrossPlatformDealRadarItem[],
      options?: { readonly forceRefresh?: boolean; readonly append?: boolean }
    ) => {
      stopActiveScan();
      if (targetItems.length === 0) {
        setStatus('done');
        setProgress({ done: 0, total: 0 });
        return;
      }

      if (options?.forceRefresh) {
        for (let i = 0; i < targetItems.length; i += 1) {
          const entry = targetItems[i];
          if (!entry) continue;
          cacheRef.current.delete(
            buildDealsTriageCacheKey(entry.productSlug, triageLocale)
          );
        }
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;

      setStatus('running');
      setProgress({ done: 0, total: targetItems.length });
      setWatchNotice(null);

      if (!options?.append) {
        setActiveVerdict('all');
        setResults(Object.create(null));
        setErrors(Object.create(null));
        setCachedSlugs(Object.create(null));
        setRuntimeSkippedPctSlugs(Object.create(null));
      }

      const batch = await runBoundedDealsTriageBatch({
        items: targetItems,
        locale: triageLocale,
        cache: cacheRef.current,
        inFlight: inFlightRef.current,
        signal: controller.signal,
        fetchImpl,
        maxConcurrency,
        onItemResult: (slug, outcome, fromCache) => {
          if (
            controller.signal.aborted ||
            abortControllerRef.current !== controller
          ) {
            return;
          }
          if (outcome.kind === 'ok') {
            setResults((prev) => {
              const next = copyRecordWithoutProto(prev);
              next[slug] = outcome.data;
              return next;
            });
            setCachedSlugs((prev) => {
              const next = copyRecordWithoutProto(prev);
              next[slug] = fromCache;
              return next;
            });
            setErrors((prev) => {
              if (!Object.hasOwn(prev, slug)) return prev;
              const next = copyRecordWithoutProto(prev);
              delete next[slug];
              return next;
            });
          } else if (outcome.kind === 'skip_pct') {
            const normalizedSlug = slug.trim().toLowerCase();
            setRuntimeSkippedPctSlugs((prev) => {
              if (Object.hasOwn(prev, normalizedSlug)) return prev;
              const next = copyRecordWithoutProto(prev);
              next[normalizedSlug] = true;
              return next;
            });
            setErrors((prev) => {
              if (!Object.hasOwn(prev, slug)) return prev;
              const next = copyRecordWithoutProto(prev);
              delete next[slug];
              return next;
            });
          } else if (outcome.kind === 'error') {
            setErrors((prev) => {
              const next = copyRecordWithoutProto(prev);
              next[slug] = outcome.message;
              return next;
            });
          }
        },
        onProgress: (done, total) => {
          if (
            controller.signal.aborted ||
            abortControllerRef.current !== controller
          ) {
            return;
          }
          setProgress({ done, total });
        },
      });

      const isCurrent = abortControllerRef.current === controller;
      if (isCurrent) {
        abortControllerRef.current = null;
      }
      if (isCurrent && !batch.aborted) {
        setStatus('done');
      }
    },
    [fetchImpl, maxConcurrency, stopActiveScan, triageLocale]
  );

  // Cancel and reset stale scan state whenever the eligible slug set changes.
  useEffect(() => {
    if (prevEligibleSlugKeyRef.current === eligibleSlugKey) {
      return;
    }
    prevEligibleSlugKeyRef.current = eligibleSlugKey;
    stopActiveScan();
    autoStartedKeyRef.current = null;
    setStatus('idle');
    setProgress({ done: 0, total: 0 });
    setActiveVerdict('all');
    setResults(Object.create(null));
    setErrors(Object.create(null));
    setCachedSlugs(Object.create(null));
    setRuntimeSkippedPctSlugs(Object.create(null));
    setWatchNotice(null);
  }, [eligibleSlugKey, stopActiveScan]);

  // Reset the auto-start key on cleanup so React StrictMode double-mount
  // cleanly restarts the initial scan instead of stalling in running state.
  useEffect(() => {
    if (!autoStart) return;
    if (autoStartedKeyRef.current === scanIdentityKey) return;
    autoStartedKeyRef.current = scanIdentityKey;
    void runAnalysis(eligibleRef.current);
    return () => {
      if (autoStartedKeyRef.current === scanIdentityKey) {
        autoStartedKeyRef.current = null;
      }
      stopActiveScan();
    };
  }, [autoStart, runAnalysis, scanIdentityKey, stopActiveScan]);

  const rankedEntries = useMemo(
    () => rankTriageDeals(eligible, results, errors),
    [eligible, errors, results]
  );

  const analyzedResults = useMemo(() => {
    const list: BuyOrWaitResult[] = [];
    for (let i = 0; i < eligible.length; i += 1) {
      const slug = eligible[i]!.productSlug;
      if (Object.hasOwn(results, slug)) {
        list.push(results[slug]!);
      }
    }
    return list;
  }, [eligible, results]);

  const summary = useMemo(
    () => summarizeTriageVerdicts(analyzedResults),
    [analyzedResults]
  );

  const bulkWatchCandidates = useMemo(
    () =>
      rankedEntries.filter((entry) => {
        const advice = Object.hasOwn(results, entry.productSlug)
          ? results[entry.productSlug]
          : undefined;
        return isBulkAutoWatchCandidate(entry, advice, watchedSlugs);
      }),
    [rankedEntries, results, watchedSlugs]
  );

  const failedEntries = useMemo(
    () => selectFailedTriageEntries(eligible, errors),
    [eligible, errors]
  );
  const errorCount = failedEntries.length;

  const runtimeSkippedPct = useMemo(
    () => Object.keys(runtimeSkippedPctSlugs).length,
    [runtimeSkippedPctSlugs]
  );
  const totalSkippedPct = skippedPct + runtimeSkippedPct;
  const assistantEnabled = isRateAssistantEnabled();
  const clawPrompt = useMemo(
    () =>
      assistantEnabled
        ? buildDealsTriageClawPrompt({
            entries: rankedEntries.filter(
              (entry) =>
                !Object.hasOwn(
                  runtimeSkippedPctSlugs,
                  entry.productSlug.trim().toLowerCase()
                )
            ),
            resultsBySlug: results,
            errorsBySlug: errors,
            locale: triageLocale,
          })
        : null,
    [
      assistantEnabled,
      errors,
      rankedEntries,
      results,
      runtimeSkippedPctSlugs,
      triageLocale,
    ]
  );

  const handleAskClaw = useCallback(() => {
    if (!assistantEnabled || !clawPrompt) return;
    openAssistantWithPrompt(clawPrompt);
  }, [assistantEnabled, clawPrompt]);

  const handleRetryFailed = useCallback(() => {
    if (status === 'running' || failedEntries.length === 0) return;
    void runAnalysis(failedEntries, {
      forceRefresh: true,
      append: true,
    });
  }, [failedEntries, runAnalysis, status]);

  const visibleEntries = useMemo(() => {
    return rankedEntries.filter((entry) => {
      const slug = entry.productSlug;
      const advice = Object.hasOwn(results, slug) ? results[slug] : undefined;
      const hasError = Object.hasOwn(errors, slug);
      if (activeVerdict === 'all') {
        return Boolean(advice) || hasError || status === 'running';
      }
      if (activeVerdict === 'insufficient_data') {
        return Boolean(advice?.insufficientData);
      }
      return Boolean(
        advice && !advice.insufficientData && advice.verdict === activeVerdict
      );
    });
  }, [activeVerdict, errors, rankedEntries, results, status]);

  const replaceWatchedSlugsFromPersisted = useCallback(
    (persistedItems: readonly WatchlistItem[]) => {
      const next = new Set<string>();
      for (let i = 0; i < persistedItems.length; i += 1) {
        const slug = persistedItems[i]?.slug;
        if (typeof slug === 'string' && slug.trim()) {
          next.add(slug.trim().toLowerCase());
        }
      }
      setWatchedSlugs(next);
    },
    []
  );

  const handleWatchSingle = useCallback(
    (entry: CrossPlatformDealRadarItem) => {
      const outcome = persistTriageWatchItems([entry], results, triageLocale, {
        upsertFn: upsertWatchlistFn,
        readWatchlistFn,
      });
      replaceWatchedSlugsFromPersisted(outcome.persistedItems);
      if (
        outcome.confirmedSlugs.length > 0 ||
        outcome.skippedExistingSlugs.length > 0
      ) {
        const displayName =
          localizedDealProductName(entry, locale) ||
          outcome.confirmedSlugs[0] ||
          outcome.skippedExistingSlugs[0]!;
        setWatchNotice({
          tone: 'good',
          text: copy.singleWatchDone(displayName),
        });
      } else if (outcome.capacitySkippedSlugs.length > 0) {
        setWatchNotice({
          tone: 'warn',
          text: copy.watchCapacityFullNotice(MAX_WATCHLIST_ITEMS),
        });
      } else {
        setWatchNotice({
          tone: 'warn',
          text: copy.watchFailedNotice,
        });
      }
    },
    [
      copy,
      locale,
      readWatchlistFn,
      replaceWatchedSlugsFromPersisted,
      results,
      triageLocale,
      upsertWatchlistFn,
    ]
  );

  const handleBulkAutoWatch = useCallback(() => {
    if (bulkWatchCandidates.length === 0) return;
    const outcome = persistTriageWatchItems(
      bulkWatchCandidates,
      results,
      triageLocale,
      {
        upsertFn: upsertWatchlistFn,
        readWatchlistFn,
      }
    );
    replaceWatchedSlugsFromPersisted(outcome.persistedItems);
    const savedCount = outcome.confirmedSlugs.length;
    const failedCount = outcome.failedSlugs.length;
    const capacitySkippedCount = outcome.capacitySkippedSlugs.length;
    if (capacitySkippedCount > 0 && failedCount > 0) {
      setWatchNotice({
        tone: 'warn',
        text: copy.bulkWatchPartialMixed(
          savedCount,
          failedCount,
          capacitySkippedCount,
          MAX_WATCHLIST_ITEMS
        ),
      });
    } else if (capacitySkippedCount > 0 && savedCount > 0) {
      setWatchNotice({
        tone: 'warn',
        text: copy.bulkWatchCapacityPartial(
          savedCount,
          capacitySkippedCount,
          MAX_WATCHLIST_ITEMS
        ),
      });
    } else if (capacitySkippedCount > 0) {
      setWatchNotice({
        tone: 'warn',
        text: copy.watchCapacityFullNotice(MAX_WATCHLIST_ITEMS),
      });
    } else if (failedCount > 0 && savedCount > 0) {
      setWatchNotice({
        tone: 'warn',
        text: copy.bulkWatchPartialFailure(savedCount, failedCount),
      });
    } else if (savedCount > 0) {
      setWatchNotice({
        tone: 'good',
        text: copy.bulkWatchDone(savedCount),
      });
    } else if (outcome.skippedExistingSlugs.length > 0) {
      setWatchNotice({
        tone: 'good',
        text: copy.bulkWatchDone(outcome.skippedExistingSlugs.length),
      });
    } else {
      setWatchNotice({
        tone: 'warn',
        text: copy.watchFailedNotice,
      });
    }
  }, [
    bulkWatchCandidates,
    copy,
    readWatchlistFn,
    replaceWatchedSlugsFromPersisted,
    results,
    triageLocale,
    upsertWatchlistFn,
  ]);

  const handleCancelScan = useCallback(() => {
    stopActiveScan();
    setStatus('done');
  }, [stopActiveScan]);

  const progressPct =
    progress.total > 0
      ? Math.min(100, Math.round((progress.done / progress.total) * 100))
      : 0;

  return (
    <section
      aria-labelledby={headingId}
      data-testid="deals-ai-triage"
      className="mb-[20px] w-full max-w-full min-w-0 rounded-[12px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px] sm:p-[18px]"
    >
      {/* Header & primary action bar */}
      <div className="grid grid-cols-1 gap-[12px] lg:grid-cols-[minmax(0,1fr)_auto] lg:items-start lg:gap-[16px]">
        <div className="min-w-0 flex-1">
          <span className="rate-eyebrow mb-[6px]">{copy.eyebrow}</span>
          <h3
            id={headingId}
            className="mt-[0px]! mb-[4px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary! sm:text-[18px]!"
          >
            {copy.title}
          </h3>
          <p className="mb-[0px]! max-w-[720px] text-[13px]! leading-[1.5]! text-fg-secondary!">
            {copy.subtitle}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-[8px] lg:shrink-0 lg:justify-end">
          {status === 'running' ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              onClick={handleCancelScan}
              data-testid="deals-ai-triage-cancel-btn"
              className="min-h-[44px] motion-reduce:transition-none"
            >
              {copy.cancelBtn}
            </Button>
          ) : (
            <Button
              type="button"
              variant="primary"
              size="sm"
              wrap
              disabled={eligible.length === 0}
              onClick={() =>
                void runAnalysis(eligible, {
                  forceRefresh: status === 'done',
                })
              }
              data-testid="deals-ai-triage-analyze-btn"
              className="min-h-[44px] motion-reduce:transition-none"
            >
              {status === 'done' ? copy.reanalyzeBtn : copy.analyzeBtn}
            </Button>
          )}

          {summary.total > 0 && (
            <Button
              type="button"
              variant="outline-primary"
              size="sm"
              wrap
              disabled={bulkWatchCandidates.length === 0}
              onClick={handleBulkAutoWatch}
              data-testid="deals-ai-triage-bulk-watch-btn"
              className="min-h-[44px] motion-reduce:transition-none"
            >
              {bulkWatchCandidates.length > 0
                ? copy.bulkWatchBtn(bulkWatchCandidates.length)
                : copy.bulkWatchDisabledBtn}
            </Button>
          )}

          {assistantEnabled && clawPrompt !== null && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              onClick={handleAskClaw}
              data-testid="deals-ai-triage-ask-claw-btn"
              className="min-h-[44px] motion-reduce:transition-none"
            >
              {copy.askClawBtn}
            </Button>
          )}
        </div>
      </div>

      {/* Cap / skipped notices */}
      {(totalEligible > eligible.length ||
        skippedNonRetail > 0 ||
        totalSkippedPct > 0) && (
        <div
          className="mt-[10px] flex flex-wrap gap-x-[12px] gap-y-[4px] text-[12px] text-fg-secondary"
          data-testid="deals-ai-triage-notices"
        >
          {totalEligible > eligible.length && (
            <span data-testid="deals-ai-triage-capped-notice">
              {copy.cappedNotice(eligible.length, totalEligible)}
            </span>
          )}
          {(skippedNonRetail > 0 || totalSkippedPct > 0) && (
            <span data-testid="deals-ai-triage-skipped-notice">
              {copy.skippedNotice(skippedNonRetail, totalSkippedPct)}
            </span>
          )}
        </div>
      )}

      {/* Progress bar */}
      {status === 'running' && (
        <div className="mt-[12px]" data-testid="deals-ai-triage-progress">
          <div className="mb-[6px] flex items-center justify-between gap-[8px] text-[13px] font-medium text-fg-primary">
            <span>{copy.analyzingProgress(progress.done, progress.total)}</span>
            <span className="tabular-nums text-fg-secondary">
              {progressPct}%
            </span>
          </div>
          <div
            role="progressbar"
            aria-label={copy.progressAriaLabel}
            aria-valuemin={0}
            aria-valuemax={progress.total}
            aria-valuenow={progress.done}
            className="h-[8px] w-full overflow-hidden rounded-[999px] bg-surface"
          >
            <div
              className="h-full rounded-[999px] bg-brand transition-all duration-200 motion-reduce:transition-none"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Watchlist status message */}
      {watchNotice && (
        <div
          role="status"
          data-testid="deals-ai-triage-watch-status"
          className={cn(
            'mt-[12px] flex items-center gap-[8px] rounded-[10px] border-[1px] border-solid px-[12px] py-[10px] text-[13px] font-medium',
            watchNotice.tone === 'good'
              ? 'border-status-good-fg/25 bg-status-good-bg text-status-good-fg'
              : 'border-status-warn-fg/25 bg-status-warn-bg text-status-warn-fg'
          )}
        >
          <CatalogUiIcon
            name={
              watchNotice.tone === 'good'
                ? 'checkCircle'
                : 'exclamationTriangle'
            }
            aria-hidden="true"
            className="shrink-0"
          />
          <span>{watchNotice.text}</span>
        </div>
      )}

      {/* Partial error notice */}
      {errorCount > 0 && (
        <div
          role="status"
          data-testid="deals-ai-triage-error-summary"
          className="mt-[12px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/25 bg-status-warn-bg px-[12px] py-[10px] text-[13px] font-medium text-status-warn-fg"
        >
          <div className="flex min-w-0 flex-1 items-center gap-[8px]">
            <CatalogUiIcon
              name="exclamationTriangle"
              aria-hidden="true"
              className="shrink-0"
            />
            <span>{copy.partialErrorNotice(errorCount)}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            aria-disabled={status === 'running'}
            onClick={handleRetryFailed}
            data-testid="deals-ai-triage-retry-failed-btn"
            className="min-h-11 shrink-0 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 motion-reduce:transition-none sm:min-h-9"
          >
            {copy.retryFailedBtn(errorCount)}
          </Button>
        </div>
      )}

      {/* Empty eligible state */}
      {eligible.length === 0 && (
        <div
          className="mt-[12px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]"
          data-testid="deals-ai-triage-no-eligible"
        >
          <div className="text-[14px] font-semibold text-fg-primary">
            {copy.noEligibleTitle}
          </div>
          <p className="mt-[4px]! mb-[0px]! text-[13px]! text-fg-secondary!">
            {copy.noEligibleBody}
          </p>
        </div>
      )}

      {/* Verdict filter chips */}
      {(summary.total > 0 ||
        summary.insufficientData > 0 ||
        errorCount > 0) && (
        <div
          role="group"
          aria-label={copy.filterGroupLabel}
          data-testid="deals-ai-triage-filters"
          className="mt-[14px] flex flex-wrap items-center gap-[8px]"
        >
          <Button
            type="button"
            variant={activeVerdict === 'all' ? 'primary' : 'outline'}
            size="sm"
            aria-pressed={activeVerdict === 'all'}
            onClick={() => setActiveVerdict('all')}
            data-testid="deals-ai-triage-filter-all"
            className="min-h-[44px] motion-reduce:transition-none"
          >
            {copy.filterAllLabel(
              summary.total + summary.insufficientData + errorCount
            )}
          </Button>
          {TRIAGE_VERDICT_ORDER.map((verdict) => (
            <Button
              key={verdict}
              type="button"
              variant={activeVerdict === verdict ? 'primary' : 'outline'}
              size="sm"
              aria-pressed={activeVerdict === verdict}
              onClick={() => setActiveVerdict(verdict)}
              data-testid={`deals-ai-triage-filter-${verdict}`}
              className="min-h-[44px] tabular-nums motion-reduce:transition-none"
            >
              {copy.verdictLabels[verdict]} ({summary[verdict]})
            </Button>
          ))}
          {summary.insufficientData > 0 && (
            <Button
              type="button"
              variant={
                activeVerdict === 'insufficient_data' ? 'secondary' : 'outline'
              }
              size="sm"
              aria-pressed={activeVerdict === 'insufficient_data'}
              onClick={() => setActiveVerdict('insufficient_data')}
              data-testid="deals-ai-triage-filter-insufficient_data"
              className="min-h-[44px] tabular-nums motion-reduce:transition-none"
            >
              {copy.insufficientDataBadge} ({summary.insufficientData})
            </Button>
          )}
        </div>
      )}

      {/* Ranked results grid */}
      {(summary.total > 0 ||
        summary.insufficientData > 0 ||
        errorCount > 0 ||
        status === 'running') && (
        <div className="mt-[14px]" data-testid="deals-ai-triage-results">
          {visibleEntries.length === 0 ? (
            <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[16px] text-center text-[13px] text-fg-secondary">
              {copy.emptyFilterText}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-[12px] lg:grid-cols-2">
              {visibleEntries.map((entry) => {
                const slug = entry.productSlug;
                const displayName = localizedDealProductName(entry, locale);
                const detailHref = resolveRadarProductHref(entry);
                const advice = Object.hasOwn(results, slug)
                  ? results[slug]
                  : undefined;
                const errorMsg = Object.hasOwn(errors, slug)
                  ? errors[slug]
                  : undefined;
                const fromCache = Boolean(
                  Object.hasOwn(cachedSlugs, slug) && cachedSlugs[slug]
                );
                const isWatched = watchedSlugs.has(slug.trim().toLowerCase());

                if (errorMsg) {
                  return (
                    <Card
                      key={slug}
                      className="flex min-w-0 flex-col gap-[10px] border-status-warn-fg/25 bg-surface p-[14px]"
                      data-testid={`deals-ai-triage-item-${slug}`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-[8px]">
                        <div className="min-w-0 flex-1">
                          <Badge variant="warning" className="mb-[6px]">
                            {copy.errorItemBadge}
                          </Badge>
                          <div className="break-words text-[14px] leading-[1.35] font-bold text-fg-primary">
                            {displayName}
                          </div>
                        </div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={status === 'running'}
                          onClick={() =>
                            void runAnalysis([entry], {
                              forceRefresh: true,
                              append: true,
                            })
                          }
                          data-testid={`deals-ai-triage-retry-${slug}`}
                          className="min-h-[44px] shrink-0 motion-reduce:transition-none"
                        >
                          {copy.retryBtn}
                        </Button>
                      </div>
                      <div className="text-[13px] text-fg-secondary">
                        {errorMsg}
                      </div>
                    </Card>
                  );
                }

                if (!advice) {
                  return (
                    <Card
                      key={slug}
                      className="flex min-w-0 flex-col gap-[6px] bg-surface p-[14px]"
                      data-testid={`deals-ai-triage-item-${slug}`}
                    >
                      <div className="break-words text-[14px] font-semibold text-fg-primary">
                        {displayName}
                      </div>
                      <div className="text-[13px] text-fg-secondary">
                        {copy.pendingLabel}
                      </div>
                    </Card>
                  );
                }

                const { priceVnd: evaluatedPriceVnd, isMarketLow } =
                  resolveEvaluatedPriceVnd(entry, advice);
                const hasRadarPriceMismatch =
                  isMarketLow &&
                  Math.round(entry.priceCurrent) !==
                    Math.round(evaluatedPriceVnd);
                const deltaText = formatTriageDeltaVsPriorFloor(
                  advice.signals.deltaVsPriorFloorPct,
                  triageLocale
                );
                const priorFloor = advice.signals.priorFloorPriceVnd;
                const confidenceText = copy.confidenceChipLabel(
                  Math.round(advice.confidence),
                  copy.confidenceBandLabels[advice.confidenceBand]
                );

                return (
                  <Card
                    key={slug}
                    className="flex min-w-0 flex-col gap-[10px] bg-surface p-[14px]"
                    data-testid={`deals-ai-triage-item-${slug}`}
                  >
                    <div className="min-w-0">
                      <div className="mb-[6px] flex flex-wrap items-center gap-[6px]">
                        {advice.insufficientData ? (
                          <Badge
                            variant="secondary"
                            data-testid={`deals-ai-triage-insufficient-${slug}`}
                            className="whitespace-normal text-left"
                          >
                            {copy.insufficientDataBadge}
                          </Badge>
                        ) : (
                          <Badge
                            variant={VERDICT_BADGE_VARIANT[advice.verdict]}
                            className="whitespace-normal text-left"
                          >
                            {copy.verdictLabels[advice.verdict]}
                          </Badge>
                        )}
                        <Badge
                          variant={
                            advice.insufficientData
                              ? 'secondary'
                              : CONFIDENCE_BADGE_VARIANT[advice.confidenceBand]
                          }
                          data-testid={`deals-ai-triage-confidence-${slug}`}
                          className="whitespace-normal text-left tabular-nums"
                        >
                          {confidenceText}
                        </Badge>
                        {fromCache && (
                          <Badge variant="outline">{copy.cachedBadge}</Badge>
                        )}
                        {isWatched && (
                          <Badge
                            variant="success"
                            data-testid={`deals-ai-triage-watched-${slug}`}
                          >
                            {copy.watchingBadge}
                          </Badge>
                        )}
                      </div>

                      <IntentLink
                        href={detailHref}
                        data-slot="link"
                        className="inline-block max-w-full break-words text-[14px] leading-[1.35] font-bold text-fg-primary no-underline transition-colors hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
                      >
                        {displayName}
                      </IntentLink>

                      <div className="mt-[4px] flex flex-wrap items-center gap-[8px]">
                        <StoreBadge
                          platform={entry.platform}
                          merchantName={entry.merchantName}
                          locale={locale}
                          size="xs"
                        />
                        {hasRadarPriceMismatch && (
                          <span
                            data-testid={`deals-ai-triage-radar-note-${slug}`}
                            className="text-[12px] text-fg-secondary tabular-nums"
                          >
                            {copy.radarOfferNote(
                              formatPriceVnd(entry.priceCurrent, formatLocale)
                            )}
                          </span>
                        )}
                        <span className="text-[12px] text-fg-secondary">
                          {advice.insufficientData
                            ? copy.insufficientDataHint
                            : copy.verdictHints[advice.verdict]}
                        </span>
                      </div>
                    </div>

                    {/* Price & target */}
                    <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-2">
                      <div className="rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated p-[8px]">
                        <div className="text-[12px] text-fg-secondary">
                          {isMarketLow
                            ? copy.marketLowPriceLabel
                            : copy.currentPriceLabel}
                        </div>
                        <div
                          data-testid={`deals-ai-triage-price-${slug}`}
                          className="text-[14px] font-bold text-fg-primary tabular-nums"
                        >
                          {formatPriceVnd(evaluatedPriceVnd, formatLocale)}
                        </div>
                      </div>
                      <div className="rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated p-[8px]">
                        <div className="text-[12px] text-fg-secondary">
                          {copy.suggestedTargetLabel}
                        </div>
                        <div
                          data-testid={`deals-ai-triage-target-${slug}`}
                          className="text-[14px] font-bold text-ink-primary tabular-nums"
                        >
                          {!advice.insufficientData &&
                          advice.suggestedTargetPriceVnd
                            ? formatPriceVnd(
                                advice.suggestedTargetPriceVnd,
                                formatLocale
                              )
                            : '-'}
                        </div>
                      </div>
                    </div>

                    {/* Delta vs prior 30d floor */}
                    <div className="text-[12px] text-fg-secondary">
                      {!advice.insufficientData &&
                      deltaText &&
                      priorFloor !== null &&
                      priorFloor > 0 ? (
                        <span>
                          <strong
                            className={cn(
                              'tabular-nums',
                              (advice.signals.deltaVsPriorFloorPct ?? 0) <= 0
                                ? 'text-ink-success'
                                : 'text-ink-danger'
                            )}
                          >
                            {deltaText}
                          </strong>{' '}
                          {copy.vsPriorFloorLabel} (
                          <span className="tabular-nums">
                            {formatPriceVnd(priorFloor, formatLocale)}
                          </span>
                          )
                        </span>
                      ) : (
                        <span>{copy.deltaNoFloorLabel}</span>
                      )}
                    </div>

                    {/* Top reason */}
                    {advice.reasons.length > 0 && (
                      <div className="text-[12px] leading-[1.45] text-fg-secondary">
                        {advice.reasons[0]}
                      </div>
                    )}

                    {/* Per-item actions */}
                    <div className="mt-auto flex flex-wrap items-center justify-end gap-[8px] pt-[2px]">
                      <Button
                        type="button"
                        variant={isWatched ? 'outline' : 'outline-primary'}
                        size="sm"
                        disabled={isWatched}
                        onClick={() => handleWatchSingle(entry)}
                        data-testid={`deals-ai-triage-watch-${slug}`}
                        className="min-h-[44px] motion-reduce:transition-none"
                      >
                        <CatalogUiIcon
                          name={isWatched ? 'checkCircle' : 'bell'}
                          aria-hidden="true"
                          className="shrink-0"
                        />
                        <span>
                          {isWatched ? copy.watchingBadge : copy.watchBtn}
                        </span>
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        asChild
                        className="min-h-[44px] motion-reduce:transition-none"
                      >
                        <IntentLink href={detailHref}>
                          {copy.viewItemLink}
                        </IntentLink>
                      </Button>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
