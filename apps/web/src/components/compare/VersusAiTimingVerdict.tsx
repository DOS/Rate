'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  getWatchlist,
  subscribeWatchlist,
  upsertWatchlistItem,
  type WatchlistItem,
} from '@/components/watchlist/watchlist-store';
import { isNonRetailCategoryOrEntity } from '@/lib/category-entity-slugs';
import {
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeInlineText,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import {
  formatListingPrice,
  formatNumber,
  formatPercent,
  normalizePriceCurrency,
} from '@/lib/locale-format';
import {
  formatVersusAiTimingTemplate,
  getVersusAiTimingCopy,
  resolveVersusAiTimingLocale,
  type VersusAiTimingConfidenceBand,
  type VersusAiTimingLocale,
  type VersusAiTimingVerdictKey,
} from './versus-ai-timing-copy';

export const VERSUS_AI_TIMING_API_PATH = '/api/v1/rate/buy-or-wait';
export const VERSUS_AI_TIMING_TIMEOUT_MS = 10_000;
export const VERSUS_AI_TIMING_MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_SLUG_LEN = 200;
const MAX_REASONS = 3;
const MAX_REASON_LEN = 320;
const FULL_OMNIBUS_WINDOW_DAYS = 30;
const SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const CONFIDENCE_TIE_DELTA = 5;
const PERCENTILE_TIE_DELTA = 1;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const VALID_VERDICTS: ReadonlySet<string> = new Set<VersusAiTimingVerdictKey>([
  'buy_now',
  'good_price',
  'wait_for_drop',
  'avoid_inflated',
]);

const VALID_BANDS: ReadonlySet<string> = new Set<VersusAiTimingConfidenceBand>([
  'high',
  'medium',
  'low',
]);

export type VersusAiTimingOmnibusStatus =
  | 'omnibus_30d_certified'
  | 'partial_window'
  | 'blackout_gap'
  | 'insufficient_history';

const VALID_OMNIBUS_STATUSES: ReadonlySet<string> =
  new Set<VersusAiTimingOmnibusStatus>([
    'omnibus_30d_certified',
    'partial_window',
    'blackout_gap',
    'insufficient_history',
  ]);

const VERDICT_RANK: Readonly<Record<VersusAiTimingVerdictKey, number>> = {
  buy_now: 4,
  good_price: 3,
  wait_for_drop: 2,
  avoid_inflated: 1,
};

export interface VersusAiTimingSignals {
  readonly isOmnibusCertified: boolean;
  readonly observedSpanDays: number;
  readonly validObservationCount: number;
  readonly percentile90d: number | null;
  readonly lowestInStockPriceVnd: number | null;
  readonly inStockOfferCount: number;
  readonly trustedOfferCount: number;
  readonly omnibusStatus?: VersusAiTimingOmnibusStatus | null;
  readonly windowTruncated?: boolean;
}

export interface VersusAiTimingPayload {
  readonly slug: string;
  readonly locale: VersusAiTimingLocale;
  readonly currency: 'VND' | 'PCT';
  readonly verdict: VersusAiTimingVerdictKey;
  readonly insufficientData: boolean;
  readonly confidence: number;
  readonly confidenceBand: VersusAiTimingConfidenceBand;
  readonly suggestedTargetPriceVnd: number | null;
  readonly reasons: readonly string[];
  readonly signals: VersusAiTimingSignals;
}

export interface VersusAiTimingItemInput {
  readonly slug: string;
  readonly name: string;
  readonly brand: string;
  readonly categorySlug?: string | null;
  readonly categoryPath: string;
  readonly thumbnail: string | null;
  readonly minPrice: number;
  readonly entityType?: string | null;
  readonly currency?: 'VND' | 'PCT';
}

export type VersusAiTimingItemState =
  | { readonly status: 'loading' }
  | { readonly status: 'loaded'; readonly data: VersusAiTimingPayload }
  | { readonly status: 'skipped_pct' }
  | { readonly status: 'skipped_non_retail' }
  | { readonly status: 'not_found' }
  | { readonly status: 'error' };

export type VersusAiTimingEligibility =
  'eligible' | 'skipped_non_retail' | 'skipped_pct';

export type VersusAiTimingParsedEnvelope =
  | { readonly kind: 'ok'; readonly data: VersusAiTimingPayload }
  | { readonly kind: 'skip_pct' }
  | { readonly kind: 'invalid' };

export type VersusAiTimingComparisonReason =
  | 'buy_now'
  | 'better_timing'
  | 'same_verdict_percentile'
  | 'same_verdict_confidence'
  | 'tie'
  | 'both_wait'
  | 'both_avoid'
  | 'single_ready'
  | 'single_caution'
  | 'insufficient'
  | 'load_error'
  | 'partial_error';

export interface VersusAiTimingComparison {
  readonly winner: 'A' | 'B' | 'tie' | 'none';
  readonly reason: VersusAiTimingComparisonReason;
  readonly summary: string;
}

export interface VersusAiTimingVerdictProps {
  readonly itemA: VersusAiTimingItemInput;
  readonly itemB: VersusAiTimingItemInput;
  readonly locale?: string;
  /** Optional pre-resolved states for deterministic SSR rendering and unit tests. */
  readonly initialStates?: {
    readonly a: VersusAiTimingItemState;
    readonly b: VersusAiTimingItemState;
  };
  /** Optional fetch implementation override for unit tests. */
  readonly fetchImpl?: typeof fetch;
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function finiteNumberOrNull(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return normalizeZero(raw);
}

export function sanitizeVersusTimingSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeInlineText(raw, MAX_SLUG_LEN);
  if (!cleaned || cleaned.includes('..') || !SLUG_RE.test(cleaned)) {
    return '';
  }
  return cleaned;
}

export function buildVersusAiTimingApiUrl(
  slug: string,
  locale: string
): string {
  const safeSlug = sanitizeVersusTimingSlug(slug);
  const safeLocale = resolveVersusAiTimingLocale(locale);
  return `${VERSUS_AI_TIMING_API_PATH}?slug=${encodeURIComponent(safeSlug)}&locale=${safeLocale}`;
}

export function resolveVersusItemEligibility(
  item: Pick<
    VersusAiTimingItemInput,
    'categorySlug' | 'entityType' | 'currency'
  >
): VersusAiTimingEligibility {
  if (isNonRetailCategoryOrEntity(item.categorySlug, item.entityType)) {
    return 'skipped_non_retail';
  }
  if (item.currency === 'PCT') {
    return 'skipped_pct';
  }
  return 'eligible';
}

export function resolveVersusVerdictBadgeVariant(
  verdict: VersusAiTimingVerdictKey,
  insufficientData: boolean
): BadgeVariant {
  if (insufficientData) return 'secondary';
  if (verdict === 'buy_now') return 'success';
  if (verdict === 'good_price') return 'info';
  if (verdict === 'avoid_inflated') return 'danger';
  return 'warning';
}

function resolveConfidenceProgressFillClass(
  band: VersusAiTimingConfidenceBand,
  insufficientData: boolean
): string {
  if (insufficientData) {
    return '[&::-webkit-progress-value]:bg-fg-secondary [&::-moz-progress-bar]:bg-fg-secondary';
  }
  if (band === 'high') {
    return '[&::-webkit-progress-value]:bg-status-good-fg [&::-moz-progress-bar]:bg-status-good-fg';
  }
  if (band === 'medium') {
    return '[&::-webkit-progress-value]:bg-status-info-fg [&::-moz-progress-bar]:bg-status-info-fg';
  }
  return '[&::-webkit-progress-value]:bg-status-warn-fg [&::-moz-progress-bar]:bg-status-warn-fg';
}

export function parseVersusAiTimingResponse(
  payload: unknown,
  expectedSlug?: string
): VersusAiTimingParsedEnvelope {
  if (!isPlainRecord(payload)) return { kind: 'invalid' };
  if (ownProp(payload, 'ok') !== true) return { kind: 'invalid' };
  const data = ownProp(payload, 'data');
  if (!isPlainRecord(data)) return { kind: 'invalid' };

  const parsedSlug = sanitizeVersusTimingSlug(ownProp(data, 'slug'));
  if (expectedSlug !== undefined) {
    const cleanExpected = sanitizeVersusTimingSlug(expectedSlug);
    if (
      !cleanExpected ||
      !parsedSlug ||
      parsedSlug.toLowerCase() !== cleanExpected.toLowerCase()
    ) {
      return { kind: 'invalid' };
    }
  }

  const rawCurrency = ownProp(data, 'currency');
  if (typeof rawCurrency !== 'string') {
    return { kind: 'invalid' };
  }
  const normalizedCurrency = rawCurrency.trim().toUpperCase();
  if (normalizedCurrency === 'PCT') {
    return { kind: 'skip_pct' };
  }
  if (normalizedCurrency !== 'VND') {
    return { kind: 'invalid' };
  }
  const currency = 'VND' as const;

  const rawVerdict = ownProp(data, 'verdict');
  if (typeof rawVerdict !== 'string' || !VALID_VERDICTS.has(rawVerdict)) {
    return { kind: 'invalid' };
  }
  const verdict = rawVerdict as VersusAiTimingVerdictKey;

  const rawConfidence = finiteNumberOrNull(ownProp(data, 'confidence'));
  if (rawConfidence === null) return { kind: 'invalid' };
  const confidence = normalizeZero(
    Math.max(0, Math.min(100, Math.round(rawConfidence)))
  );

  const rawBand = ownProp(data, 'confidenceBand');
  const confidenceBand: VersusAiTimingConfidenceBand =
    typeof rawBand === 'string' && VALID_BANDS.has(rawBand)
      ? (rawBand as VersusAiTimingConfidenceBand)
      : confidence >= 75
        ? 'high'
        : confidence >= 45
          ? 'medium'
          : 'low';

  const rawTarget = finiteNumberOrNull(
    ownProp(data, 'suggestedTargetPriceVnd')
  );
  const suggestedTargetPriceVnd =
    rawTarget !== null && rawTarget > 0 ? normalizeZero(rawTarget) : null;

  const insufficientData =
    ownProp(data, 'insufficientData') === true ||
    ownProp(data, 'dataStatus') === 'insufficient_data';

  const rawReasons = ownProp(data, 'reasons');
  const reasons: string[] = [];
  if (safeIsArray(rawReasons)) {
    for (
      let i = 0;
      i < rawReasons.length && reasons.length < MAX_REASONS;
      i += 1
    ) {
      if (!Object.hasOwn(rawReasons, i)) continue;
      const cleaned = sanitizeInlineText(rawReasons[i], MAX_REASON_LEN);
      if (cleaned) {
        reasons.push(cleaned);
      }
    }
  }

  const rawSignals = ownProp(data, 'signals');
  const signalsRecord = isPlainRecord(rawSignals) ? rawSignals : null;
  const rawSpanDays = signalsRecord
    ? finiteNumberOrNull(ownProp(signalsRecord, 'observedSpanDays'))
    : null;
  const rawValidObs = signalsRecord
    ? finiteNumberOrNull(ownProp(signalsRecord, 'validObservationCount'))
    : null;
  const rawPercentile = signalsRecord
    ? finiteNumberOrNull(ownProp(signalsRecord, 'percentile90d'))
    : null;
  const rawLowestInStock = signalsRecord
    ? finiteNumberOrNull(ownProp(signalsRecord, 'lowestInStockPriceVnd'))
    : null;
  const rawInStockCount = signalsRecord
    ? finiteNumberOrNull(ownProp(signalsRecord, 'inStockOfferCount'))
    : null;
  const rawTrustedCount = signalsRecord
    ? finiteNumberOrNull(ownProp(signalsRecord, 'trustedOfferCount'))
    : null;
  const rawOmnibusStatus = signalsRecord
    ? ownProp(signalsRecord, 'omnibusStatus')
    : undefined;
  const omnibusStatus: VersusAiTimingOmnibusStatus | null =
    typeof rawOmnibusStatus === 'string' &&
    VALID_OMNIBUS_STATUSES.has(rawOmnibusStatus)
      ? (rawOmnibusStatus as VersusAiTimingOmnibusStatus)
      : null;
  const windowTruncated = signalsRecord
    ? ownProp(signalsRecord, 'windowTruncated') === true
    : false;

  return {
    kind: 'ok',
    data: {
      slug: parsedSlug,
      locale: resolveVersusAiTimingLocale(ownProp(data, 'locale')),
      currency,
      verdict,
      insufficientData,
      confidence,
      confidenceBand,
      suggestedTargetPriceVnd,
      reasons,
      signals: {
        isOmnibusCertified: signalsRecord
          ? ownProp(signalsRecord, 'isOmnibusCertified') === true
          : false,
        observedSpanDays:
          rawSpanDays !== null && rawSpanDays > 0 ? Math.floor(rawSpanDays) : 0,
        validObservationCount:
          rawValidObs !== null && rawValidObs > 0 ? Math.floor(rawValidObs) : 0,
        percentile90d:
          rawPercentile !== null && rawPercentile >= 0 && rawPercentile <= 100
            ? normalizeZero(Math.round(rawPercentile))
            : null,
        lowestInStockPriceVnd:
          rawLowestInStock !== null && rawLowestInStock > 0
            ? normalizeZero(rawLowestInStock)
            : null,
        inStockOfferCount:
          rawInStockCount !== null && rawInStockCount > 0
            ? Math.floor(rawInStockCount)
            : 0,
        trustedOfferCount:
          rawTrustedCount !== null && rawTrustedCount > 0
            ? Math.floor(rawTrustedCount)
            : 0,
        omnibusStatus,
        windowTruncated,
      },
    },
  };
}

export function resolveVersusInsufficientDataNote(
  data: Pick<VersusAiTimingPayload, 'reasons' | 'signals'>,
  locale: VersusAiTimingLocale
): string {
  const copy = getVersusAiTimingCopy(locale);
  const primaryReason =
    safeIsArray(data.reasons) && data.reasons.length > 0
      ? sanitizeInlineText(data.reasons[0], MAX_REASON_LEN)
      : '';
  if (primaryReason) {
    return primaryReason;
  }
  if (data.signals.windowTruncated === true) {
    return copy.insufficientDataWindowTruncated;
  }
  if (data.signals.omnibusStatus === 'blackout_gap') {
    return copy.insufficientDataBlackoutGap;
  }
  if (
    data.signals.omnibusStatus != null &&
    (data.signals.lowestInStockPriceVnd === null ||
      data.signals.inStockOfferCount <= 0)
  ) {
    return copy.insufficientDataNoInStock;
  }
  if (
    data.signals.observedSpanDays > 0 &&
    data.signals.observedSpanDays < FULL_OMNIBUS_WINDOW_DAYS
  ) {
    return formatVersusAiTimingTemplate(copy.insufficientDataObservedDays, {
      days: formatNumber(data.signals.observedSpanDays, locale),
    });
  }
  return copy.insufficientDataNote;
}

export function rankVersusTimingVerdict(
  verdict: VersusAiTimingVerdictKey
): number {
  return VERDICT_RANK[verdict];
}

export function compareVersusTimingPair(params: {
  readonly itemA: Pick<VersusAiTimingItemInput, 'name'>;
  readonly itemB: Pick<VersusAiTimingItemInput, 'name'>;
  readonly stateA: VersusAiTimingItemState;
  readonly stateB: VersusAiTimingItemState;
  readonly locale: VersusAiTimingLocale;
}): VersusAiTimingComparison {
  const copy = getVersusAiTimingCopy(params.locale);
  const failedA = params.stateA.status === 'error';
  const failedB = params.stateB.status === 'error';

  if (failedA && failedB) {
    return {
      winner: 'none',
      reason: 'load_error',
      summary: copy.winnerLoadError,
    };
  }

  if (failedA || failedB) {
    const failedName = failedA ? params.itemA.name : params.itemB.name;
    return {
      winner: 'none',
      reason: 'partial_error',
      summary: formatVersusAiTimingTemplate(copy.winnerPartialError, {
        failed: failedName,
      }),
    };
  }

  const readyA =
    params.stateA.status === 'loaded' && !params.stateA.data.insufficientData
      ? params.stateA.data
      : null;
  const readyB =
    params.stateB.status === 'loaded' && !params.stateB.data.insufficientData
      ? params.stateB.data
      : null;

  if (!readyA && !readyB) {
    return {
      winner: 'none',
      reason: 'insufficient',
      summary: copy.winnerInsufficient,
    };
  }

  if (readyA && !readyB) {
    const verdictLabel = copy.verdicts[readyA.verdict];
    const isPositive =
      readyA.verdict === 'buy_now' || readyA.verdict === 'good_price';
    if (isPositive) {
      return {
        winner: 'A',
        reason: 'single_ready',
        summary: formatVersusAiTimingTemplate(copy.winnerSingleReady, {
          winner: params.itemA.name,
          verdict: verdictLabel,
        }),
      };
    }
    return {
      winner: 'none',
      reason: 'single_caution',
      summary: formatVersusAiTimingTemplate(copy.winnerSingleCaution, {
        winner: params.itemA.name,
        verdict: verdictLabel,
      }),
    };
  }

  if (!readyA && readyB) {
    const verdictLabel = copy.verdicts[readyB.verdict];
    const isPositive =
      readyB.verdict === 'buy_now' || readyB.verdict === 'good_price';
    if (isPositive) {
      return {
        winner: 'B',
        reason: 'single_ready',
        summary: formatVersusAiTimingTemplate(copy.winnerSingleReady, {
          winner: params.itemB.name,
          verdict: verdictLabel,
        }),
      };
    }
    return {
      winner: 'none',
      reason: 'single_caution',
      summary: formatVersusAiTimingTemplate(copy.winnerSingleCaution, {
        winner: params.itemB.name,
        verdict: verdictLabel,
      }),
    };
  }

  const a = readyA!;
  const b = readyB!;
  const rankA = rankVersusTimingVerdict(a.verdict);
  const rankB = rankVersusTimingVerdict(b.verdict);

  if (rankA !== rankB) {
    const aWins = rankA > rankB;
    const winnerName = aWins ? params.itemA.name : params.itemB.name;
    const loserName = aWins ? params.itemB.name : params.itemA.name;
    const winnerData = aWins ? a : b;
    const loserData = aWins ? b : a;
    if (winnerData.verdict === 'buy_now') {
      return {
        winner: aWins ? 'A' : 'B',
        reason: 'buy_now',
        summary: formatVersusAiTimingTemplate(copy.winnerBuyNow, {
          winner: winnerName,
          loser: loserName,
          verdict: copy.verdicts[winnerData.verdict],
        }),
      };
    }
    return {
      winner: aWins ? 'A' : 'B',
      reason: 'better_timing',
      summary: formatVersusAiTimingTemplate(copy.winnerBetterTiming, {
        winner: winnerName,
        loser: loserName,
        winnerVerdict: copy.verdicts[winnerData.verdict],
        loserVerdict: copy.verdicts[loserData.verdict],
      }),
    };
  }

  if (a.verdict === 'wait_for_drop') {
    return {
      winner: 'tie',
      reason: 'both_wait',
      summary: copy.winnerBothWait,
    };
  }

  if (a.verdict === 'avoid_inflated') {
    return {
      winner: 'tie',
      reason: 'both_avoid',
      summary: copy.winnerBothAvoid,
    };
  }

  const pctA = a.signals.percentile90d;
  const pctB = b.signals.percentile90d;
  if (
    pctA !== null &&
    pctB !== null &&
    Math.abs(pctA - pctB) >= PERCENTILE_TIE_DELTA
  ) {
    const aWins = pctA < pctB;
    const winnerName = aWins ? params.itemA.name : params.itemB.name;
    const winnerPct = aWins ? pctA : pctB;
    const loserPct = aWins ? pctB : pctA;
    return {
      winner: aWins ? 'A' : 'B',
      reason: 'same_verdict_percentile',
      summary: formatVersusAiTimingTemplate(copy.winnerSameVerdictPercentile, {
        winner: winnerName,
        verdict: copy.verdicts[a.verdict],
        winnerPct: formatNumber(winnerPct, params.locale),
        loserPct: formatNumber(loserPct, params.locale),
      }),
    };
  }

  if (Math.abs(a.confidence - b.confidence) >= CONFIDENCE_TIE_DELTA) {
    const aWins = a.confidence > b.confidence;
    const winnerName = aWins ? params.itemA.name : params.itemB.name;
    const winnerConf = aWins ? a.confidence : b.confidence;
    const loserConf = aWins ? b.confidence : a.confidence;
    return {
      winner: aWins ? 'A' : 'B',
      reason: 'same_verdict_confidence',
      summary: formatVersusAiTimingTemplate(copy.winnerSameVerdictConfidence, {
        winner: winnerName,
        verdict: copy.verdicts[a.verdict],
        winnerConf: formatPercent(winnerConf, params.locale),
        loserConf: formatPercent(loserConf, params.locale),
      }),
    };
  }

  return {
    winner: 'tie',
    reason: 'tie',
    summary: formatVersusAiTimingTemplate(copy.winnerTie, {
      verdict: copy.verdicts[a.verdict],
    }),
  };
}

export function buildVersusTimingWatchlistItem(params: {
  readonly item: VersusAiTimingItemInput;
  readonly priceWhenAdded: number;
  readonly targetPrice: number;
  readonly addedAt?: string;
}): WatchlistItem {
  const safePriceWhenAdded =
    Number.isFinite(params.priceWhenAdded) && params.priceWhenAdded > 0
      ? normalizeZero(params.priceWhenAdded)
      : 0;
  const safeTargetPrice =
    Number.isFinite(params.targetPrice) && params.targetPrice > 0
      ? normalizeZero(params.targetPrice)
      : 0;

  return {
    slug: sanitizeVersusTimingSlug(params.item.slug),
    name: sanitizeInlineText(params.item.name, 300),
    brand: sanitizeInlineText(params.item.brand, 128),
    categoryPath:
      sanitizeInlineText(params.item.categoryPath, 256) || '/smartphones',
    thumbnail:
      typeof params.item.thumbnail === 'string'
        ? sanitizeInlineText(params.item.thumbnail, 2_048) || null
        : null,
    priceWhenAdded: safePriceWhenAdded,
    targetPrice: safeTargetPrice,
    currency: normalizePriceCurrency('VND'),
    addedAt: params.addedAt ?? new Date().toISOString(),
  };
}

export function persistVersusTimingWatchlistItem(
  item: WatchlistItem
):
  { readonly ok: true; readonly targetPrice: number } | { readonly ok: false } {
  if (!item.slug || item.targetPrice <= 0) {
    return { ok: false };
  }
  try {
    const existing = getWatchlist().find((entry) => entry.slug === item.slug);
    if (existing && existing.targetPrice === item.targetPrice) {
      return { ok: true, targetPrice: existing.targetPrice };
    }
    const nextItem: WatchlistItem = existing
      ? {
          ...existing,
          name: existing.name || item.name,
          brand: existing.brand || item.brand,
          categoryPath: existing.categoryPath || item.categoryPath,
          thumbnail: existing.thumbnail ?? item.thumbnail,
          priceWhenAdded:
            existing.priceWhenAdded > 0
              ? existing.priceWhenAdded
              : item.priceWhenAdded,
          targetPrice: item.targetPrice,
          currency: existing.currency ?? item.currency,
          addedAt: existing.addedAt || item.addedAt,
        }
      : item;
    upsertWatchlistItem(nextItem);
    const persisted = getWatchlist().find((entry) => entry.slug === item.slug);
    if (persisted && persisted.targetPrice === item.targetPrice) {
      return { ok: true, targetPrice: persisted.targetPrice };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

export async function fetchVersusAiTimingItem(
  slug: string,
  locale: VersusAiTimingLocale,
  options?: {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
  }
): Promise<VersusAiTimingItemState | null> {
  const safeSlug = sanitizeVersusTimingSlug(slug);
  if (!safeSlug) {
    return { status: 'not_found' };
  }
  const fetchFn = options?.fetchImpl ?? fetch;
  const timeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.min(30_000, Math.floor(options.timeoutMs))
      : VERSUS_AI_TIMING_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  const parentSignal = options?.signal;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      return null;
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const res = await fetchFn(buildVersusAiTimingApiUrl(safeSlug, locale), {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (controller.signal.aborted && !timedOut) {
      cancelUnreadResponseBody(res);
      return null;
    }
    if (res.status === 404) {
      cancelUnreadResponseBody(res);
      return { status: 'not_found' };
    }
    if (!res.ok) {
      cancelUnreadResponseBody(res);
      return { status: 'error' };
    }
    const jsonResult = await readBoundedJsonResponse(
      res,
      VERSUS_AI_TIMING_MAX_RESPONSE_BYTES,
      controller.signal
    );
    if (!jsonResult.ok) {
      if (jsonResult.aborted && !timedOut) {
        return null;
      }
      return { status: 'error' };
    }
    const parsed = parseVersusAiTimingResponse(jsonResult.value, safeSlug);
    if (parsed.kind === 'skip_pct') {
      return { status: 'skipped_pct' };
    }
    if (parsed.kind === 'invalid') {
      return { status: 'error' };
    }
    return { status: 'loaded', data: parsed.data };
  } catch {
    if (controller.signal.aborted && !timedOut) {
      return null;
    }
    return { status: 'error' };
  } finally {
    clearTimeout(timeoutId);
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

function initialStateForItem(
  item: VersusAiTimingItemInput
): VersusAiTimingItemState {
  const eligibility = resolveVersusItemEligibility(item);
  if (eligibility === 'skipped_non_retail') {
    return { status: 'skipped_non_retail' };
  }
  if (eligibility === 'skipped_pct') {
    return { status: 'skipped_pct' };
  }
  if (!sanitizeVersusTimingSlug(item.slug)) {
    return { status: 'not_found' };
  }
  return { status: 'loading' };
}

interface WatchUiFeedback {
  readonly savedTarget: number | null;
  readonly saveError: boolean;
}

const EMPTY_WATCH_FEEDBACK: WatchUiFeedback = {
  savedTarget: null,
  saveError: false,
};

function readWatchlistTargets(
  slugA: string,
  slugB: string
): { readonly a: number | null; readonly b: number | null } {
  try {
    const items = getWatchlist();
    const matchA = slugA ? items.find((entry) => entry.slug === slugA) : null;
    const matchB = slugB ? items.find((entry) => entry.slug === slugB) : null;
    return {
      a: matchA ? matchA.targetPrice : null,
      b: matchB ? matchB.targetPrice : null,
    };
  } catch {
    return { a: null, b: null };
  }
}

export function VersusAiTimingVerdict({
  itemA,
  itemB,
  locale,
  initialStates,
  fetchImpl,
}: VersusAiTimingVerdictProps) {
  const resolvedLocale = resolveVersusAiTimingLocale(locale);
  const copy = getVersusAiTimingCopy(resolvedLocale);
  const headingId = useId();
  const slugA = sanitizeVersusTimingSlug(itemA.slug);
  const slugB = sanitizeVersusTimingSlug(itemB.slug);

  const [retryCount, setRetryCount] = useState(0);
  const [stateA, setStateA] = useState<VersusAiTimingItemState>(
    () => initialStates?.a ?? initialStateForItem(itemA)
  );
  const [stateB, setStateB] = useState<VersusAiTimingItemState>(
    () => initialStates?.b ?? initialStateForItem(itemB)
  );
  const [existingTargets, setExistingTargets] = useState<{
    readonly a: number | null;
    readonly b: number | null;
  }>({ a: null, b: null });
  const [feedbackA, setFeedbackA] =
    useState<WatchUiFeedback>(EMPTY_WATCH_FEEDBACK);
  const [feedbackB, setFeedbackB] =
    useState<WatchUiFeedback>(EMPTY_WATCH_FEEDBACK);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const eligibilityA = resolveVersusItemEligibility(itemA);
  const eligibilityB = resolveVersusItemEligibility(itemB);

  useEffect(() => {
    if (initialStates) {
      return;
    }

    const baseA = initialStateForItem(itemA);
    const baseB = initialStateForItem(itemB);
    setStateA(baseA);
    setStateB(baseB);

    const needsA = baseA.status === 'loading';
    const needsB = baseB.status === 'loading';
    if (!needsA && !needsB) {
      return;
    }

    const controller = new AbortController();
    const sameSlug = needsA && needsB && slugA === slugB;

    const run = async () => {
      if (sameSlug) {
        const res = await fetchVersusAiTimingItem(slugA, resolvedLocale, {
          signal: controller.signal,
          fetchImpl,
        });
        if (!mountedRef.current || controller.signal.aborted || !res) return;
        setStateA(res);
        setStateB(res);
        return;
      }

      const [resA, resB] = await Promise.all([
        needsA
          ? fetchVersusAiTimingItem(slugA, resolvedLocale, {
              signal: controller.signal,
              fetchImpl,
            })
          : Promise.resolve(null),
        needsB
          ? fetchVersusAiTimingItem(slugB, resolvedLocale, {
              signal: controller.signal,
              fetchImpl,
            })
          : Promise.resolve(null),
      ]);

      if (!mountedRef.current || controller.signal.aborted) return;
      if (needsA && resA) setStateA(resA);
      if (needsB && resB) setStateB(resB);
    };

    void run();

    return () => {
      controller.abort();
    };
    // Depend on primitive fields so inline object props never refetch unnecessarily.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    initialStates,
    slugA,
    slugB,
    eligibilityA,
    eligibilityB,
    resolvedLocale,
    retryCount,
    fetchImpl,
  ]);

  useEffect(() => {
    const sync = () => {
      const next = readWatchlistTargets(slugA, slugB);
      setExistingTargets(next);
      setFeedbackA((prev) =>
        prev.savedTarget !== null && next.a !== prev.savedTarget
          ? EMPTY_WATCH_FEEDBACK
          : prev
      );
      setFeedbackB((prev) =>
        prev.savedTarget !== null && next.b !== prev.savedTarget
          ? EMPTY_WATCH_FEEDBACK
          : prev
      );
    };
    setFeedbackA(EMPTY_WATCH_FEEDBACK);
    setFeedbackB(EMPTY_WATCH_FEEDBACK);
    sync();
    return subscribeWatchlist(sync);
  }, [slugA, slugB]);

  const comparison = useMemo(
    () =>
      compareVersusTimingPair({
        itemA,
        itemB,
        stateA,
        stateB,
        locale: resolvedLocale,
      }),
    [itemA, itemB, stateA, stateB, resolvedLocale]
  );

  const handleAutoWatch = useCallback(
    (
      side: 'a' | 'b',
      item: VersusAiTimingItemInput,
      data: VersusAiTimingPayload
    ) => {
      if (data.insufficientData) {
        return;
      }
      const suggestedTarget = data.suggestedTargetPriceVnd;
      if (
        suggestedTarget === null ||
        !Number.isFinite(suggestedTarget) ||
        suggestedTarget <= 0
      ) {
        return;
      }
      const setFeedback = side === 'a' ? setFeedbackA : setFeedbackB;
      const basePrice =
        data.signals.lowestInStockPriceVnd !== null &&
        data.signals.lowestInStockPriceVnd > 0
          ? data.signals.lowestInStockPriceVnd
          : item.minPrice;
      const watchlistItem = buildVersusTimingWatchlistItem({
        item,
        priceWhenAdded: basePrice,
        targetPrice: suggestedTarget,
      });
      const result = persistVersusTimingWatchlistItem(watchlistItem);
      if (result.ok) {
        setFeedback({ savedTarget: result.targetPrice, saveError: false });
        setExistingTargets((prev) => ({
          ...prev,
          [side]: result.targetPrice,
        }));
      } else {
        setFeedback({ savedTarget: null, saveError: true });
      }
    },
    []
  );

  const bothSkipped =
    (stateA.status === 'skipped_non_retail' ||
      stateA.status === 'skipped_pct') &&
    (stateB.status === 'skipped_non_retail' || stateB.status === 'skipped_pct');

  const isLoading = stateA.status === 'loading' || stateB.status === 'loading';
  const hasError = stateA.status === 'error' || stateB.status === 'error';

  if (bothSkipped) {
    const skippedMessage =
      stateA.status === 'skipped_non_retail' &&
      stateB.status === 'skipped_non_retail'
        ? copy.bothSkippedNonRetail
        : stateA.status === 'skipped_pct' && stateB.status === 'skipped_pct'
          ? copy.bothSkippedPct
          : copy.bothSkippedMixed;
    return (
      <Card
        role="region"
        aria-labelledby={headingId}
        className="mt-[16px] min-w-0 overflow-hidden p-[16px] shadow-xs sm:p-[20px]"
        data-testid="versus-ai-timing-card"
        data-state="skipped"
      >
        <div className="flex flex-col gap-[6px]">
          <span className="text-[12px] font-semibold tracking-wide text-fg-secondary uppercase">
            {copy.eyebrow}
          </span>
          <h2
            id={headingId}
            className="m-[0px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary!"
          >
            {copy.heading}
          </h2>
          <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {skippedMessage}
          </p>
        </div>
      </Card>
    );
  }

  const renderItemPanel = (
    side: 'a' | 'b',
    item: VersusAiTimingItemInput,
    state: VersusAiTimingItemState,
    existingTarget: number | null,
    feedback: WatchUiFeedback
  ) => {
    const isWinner =
      (side === 'a' && comparison.winner === 'A') ||
      (side === 'b' && comparison.winner === 'B');
    const panelBorderClass = isWinner
      ? 'border-status-good-fg/40'
      : 'border-border-subtle';

    if (state.status === 'loading') {
      return (
        <div
          key={side}
          data-testid={`versus-ai-timing-item-${side}`}
          data-state="loading"
          aria-hidden="true"
          className="flex min-h-[152px] min-w-0 flex-col gap-[12px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-elevated/40 p-[14px] animate-pulse motion-reduce:animate-none"
        >
          <div className="flex items-center justify-between gap-[8px]">
            <div className="h-[18px] w-[55%] rounded-[6px] bg-elevated" />
            <div className="h-[24px] w-[88px] rounded-[6px] bg-elevated" />
          </div>
          <div className="h-[10px] w-full rounded-[999px] bg-elevated" />
          <div className="h-[14px] w-[70%] rounded-[6px] bg-elevated" />
          <div className="mt-auto h-[44px] w-full rounded-[var(--rate-radius-btn)] bg-elevated" />
        </div>
      );
    }

    if (state.status === 'skipped_non_retail') {
      return (
        <div
          key={side}
          data-testid={`versus-ai-timing-item-${side}`}
          data-state="skipped-non-retail"
          className="flex min-w-0 flex-col gap-[8px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]"
        >
          <div className="text-[15px] font-bold text-fg-primary break-words">
            {item.name}
          </div>
          <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {copy.itemSkippedNonRetail}
          </p>
        </div>
      );
    }

    if (state.status === 'skipped_pct') {
      return (
        <div
          key={side}
          data-testid={`versus-ai-timing-item-${side}`}
          data-state="skipped-pct"
          className="flex min-w-0 flex-col gap-[8px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]"
        >
          <div className="text-[15px] font-bold text-fg-primary break-words">
            {item.name}
          </div>
          <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {copy.itemSkippedPct}
          </p>
        </div>
      );
    }

    if (state.status === 'not_found') {
      return (
        <div
          key={side}
          data-testid={`versus-ai-timing-item-${side}`}
          data-state="not-found"
          className="flex min-w-0 flex-col gap-[8px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]"
        >
          <div className="text-[15px] font-bold text-fg-primary break-words">
            {item.name}
          </div>
          <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {copy.itemNotFound}
          </p>
        </div>
      );
    }

    if (state.status === 'error') {
      return (
        <div
          key={side}
          data-testid={`versus-ai-timing-item-${side}`}
          data-state="error"
          className="flex min-w-0 flex-col gap-[10px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[14px]"
        >
          <div className="text-[15px] font-bold text-fg-primary break-words">
            {item.name}
          </div>
          <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {copy.itemError}
          </p>
        </div>
      );
    }

    const data = state.data;
    const verdictLabel = copy.verdicts[data.verdict];
    const verdictVariant = resolveVersusVerdictBadgeVariant(
      data.verdict,
      data.insufficientData
    );
    const bandLabel = copy.confidenceBands[data.confidenceBand];
    const formattedConfidencePct = formatPercent(
      data.confidence,
      resolvedLocale
    );
    const confidenceAria = formatVersusAiTimingTemplate(copy.confidenceAria, {
      name: item.name,
      pct: formattedConfidencePct,
      band: bandLabel,
    });
    const fillClass = resolveConfidenceProgressFillClass(
      data.confidenceBand,
      data.insufficientData
    );
    const suggestedTarget = data.suggestedTargetPriceVnd;
    const hasSuggestedTarget =
      !data.insufficientData &&
      suggestedTarget !== null &&
      Number.isFinite(suggestedTarget) &&
      suggestedTarget > 0;
    const formattedTarget = hasSuggestedTarget
      ? formatListingPrice(suggestedTarget, 'VND', resolvedLocale, {
          categorySlug: item.categorySlug ?? undefined,
        })
      : null;

    const isSavedAtTarget =
      hasSuggestedTarget && existingTarget === suggestedTarget;
    const isUpdatingExisting =
      hasSuggestedTarget &&
      !isSavedAtTarget &&
      existingTarget !== null &&
      existingTarget > 0;

    const btnLabel =
      formattedTarget === null
        ? ''
        : isSavedAtTarget
          ? formatVersusAiTimingTemplate(copy.autoWatchSavedBtn, {
              price: formattedTarget,
            })
          : isUpdatingExisting
            ? formatVersusAiTimingTemplate(copy.autoWatchUpdateBtn, {
                price: formattedTarget,
              })
            : formatVersusAiTimingTemplate(copy.autoWatchBtn, {
                price: formattedTarget,
              });

    const confirmedPriceText =
      feedback.savedTarget !== null && existingTarget === feedback.savedTarget
        ? formatListingPrice(feedback.savedTarget, 'VND', resolvedLocale, {
            categorySlug: item.categorySlug ?? undefined,
          })
        : null;

    return (
      <div
        key={side}
        data-testid={`versus-ai-timing-item-${side}`}
        data-state={data.insufficientData ? 'insufficient-data' : 'ready'}
        data-verdict={data.verdict}
        className={`flex min-w-0 flex-col gap-[12px] rounded-[12px] border-[1px] border-solid ${panelBorderClass} bg-surface p-[14px]`}
      >
        <div className="flex flex-wrap items-start justify-between gap-[8px]">
          <div className="min-w-0 flex-1 text-[15px] leading-[1.35] font-bold text-fg-primary break-words">
            {item.name}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-[6px]">
            <Badge
              variant={verdictVariant}
              className="px-[9px] py-[3px] text-[12px] font-semibold"
              data-testid={`versus-ai-timing-verdict-${side}`}
            >
              {verdictLabel}
            </Badge>
            {data.insufficientData ? (
              <Badge
                variant="secondary"
                className="px-[8px] py-[3px] text-[11px] font-medium"
              >
                {copy.insufficientDataBadge}
              </Badge>
            ) : data.signals.isOmnibusCertified ? (
              <Badge
                variant="outline"
                className="px-[8px] py-[3px] text-[11px] font-medium"
              >
                {copy.omnibusCertifiedBadge}
              </Badge>
            ) : null}
          </div>
        </div>

        <div className="flex flex-col gap-[5px]">
          <div className="flex flex-wrap items-center justify-between gap-[6px] text-[12px]">
            <span className="font-medium text-fg-secondary">
              {copy.confidenceLabel}
            </span>
            <span className="rate-tabular font-semibold text-fg-primary">
              {bandLabel} ({formattedConfidencePct})
            </span>
          </div>
          <progress
            max={100}
            value={data.confidence}
            aria-label={confidenceAria}
            className={`h-[10px] w-full appearance-none overflow-clip rounded-[999px] border-[1px] border-solid border-border-subtle bg-elevated [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:rounded-[999px] [&::-webkit-progress-value]:transition-[inline-size] [&::-webkit-progress-value]:duration-200 [&::-moz-progress-bar]:rounded-[999px] [&::-moz-progress-bar]:transition-[inline-size] [&::-moz-progress-bar]:duration-200 motion-reduce:[&::-webkit-progress-value]:transition-none motion-reduce:[&::-moz-progress-bar]:transition-none ${fillClass}`}
          />
        </div>

        {data.insufficientData && (
          <p
            className="m-[0px]! rounded-[8px] border-[1px] border-solid border-border-strong bg-elevated px-[10px] py-[8px] text-[12px]! leading-[1.45]! text-fg-secondary!"
            data-testid={`versus-ai-timing-insufficient-note-${side}`}
          >
            {resolveVersusInsufficientDataNote(data, resolvedLocale)}
          </p>
        )}

        {(data.signals.observedSpanDays > 0 ||
          data.signals.percentile90d !== null) && (
          <div className="flex flex-wrap items-center gap-[6px] text-[11px] text-fg-secondary">
            {data.signals.observedSpanDays > 0 && (
              <span className="rate-tabular rounded-[6px] border-[1px] border-solid border-border-subtle bg-elevated px-[7px] py-[3px]">
                {formatVersusAiTimingTemplate(copy.observedDaysLabel, {
                  days: formatNumber(
                    data.signals.observedSpanDays,
                    resolvedLocale
                  ),
                })}
              </span>
            )}
            {data.signals.percentile90d !== null && (
              <span className="rate-tabular rounded-[6px] border-[1px] border-solid border-border-subtle bg-elevated px-[7px] py-[3px]">
                {formatVersusAiTimingTemplate(copy.percentile90dLabel, {
                  pct: formatNumber(data.signals.percentile90d, resolvedLocale),
                })}
              </span>
            )}
          </div>
        )}

        <div className="mt-auto flex flex-col gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[12px]">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-fg-secondary">
              {copy.targetPriceLabel}
            </div>
            {formattedTarget !== null ? (
              <div
                className="rate-tabular text-[17px] leading-tight font-bold text-fg-primary break-words"
                data-testid={`versus-ai-timing-target-${side}`}
              >
                {formattedTarget}
              </div>
            ) : (
              <p className="m-[0px]! text-[12px]! leading-[1.4]! text-fg-secondary!">
                {copy.targetPriceUnavailable}
              </p>
            )}
          </div>

          {hasSuggestedTarget && (
            <Button
              type="button"
              variant={isSavedAtTarget ? 'success' : 'primary'}
              wrap
              className="min-h-[44px] w-full"
              onClick={() => handleAutoWatch(side, item, data)}
              data-testid={`versus-ai-timing-autowatch-${side}`}
            >
              {btnLabel}
            </Button>
          )}

          {confirmedPriceText !== null && !feedback.saveError && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-[8px] border-[1px] border-solid border-status-good-fg/25 bg-status-good-bg px-[10px] py-[8px] text-[12px] text-status-good-fg"
              data-testid={`versus-ai-timing-confirm-${side}`}
            >
              {formatVersusAiTimingTemplate(copy.autoWatchConfirmed, {
                name: item.name,
                price: confirmedPriceText,
              })}
            </div>
          )}

          {feedback.saveError && (
            <div
              role="alert"
              className="rounded-[8px] border-[1px] border-solid border-status-bad-fg/25 bg-status-bad-bg px-[10px] py-[8px] text-[12px] text-status-bad-fg"
              data-testid={`versus-ai-timing-save-error-${side}`}
            >
              {copy.autoWatchSaveError}
            </div>
          )}
        </div>
      </div>
    );
  };

  const hasAnyWatchlistTarget =
    (stateA.status === 'loaded' &&
      !stateA.data.insufficientData &&
      stateA.data.suggestedTargetPriceVnd !== null &&
      stateA.data.suggestedTargetPriceVnd > 0) ||
    (stateB.status === 'loaded' &&
      !stateB.data.insufficientData &&
      stateB.data.suggestedTargetPriceVnd !== null &&
      stateB.data.suggestedTargetPriceVnd > 0);

  return (
    <Card
      role="region"
      aria-labelledby={headingId}
      className="mt-[16px] min-h-[168px] min-w-0 overflow-hidden p-[16px] shadow-xs sm:p-[20px]"
      data-testid="versus-ai-timing-card"
      data-state={isLoading ? 'loading' : hasError ? 'partial-error' : 'ready'}
    >
      {isLoading && (
        <p role="status" className="sr-only">
          {copy.loadingAria}
        </p>
      )}

      <div className="flex flex-col gap-[14px]">
        <div className="flex flex-col gap-[8px] sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <span className="inline-block text-[12px] font-semibold tracking-wide text-fg-secondary uppercase">
              {copy.eyebrow}
            </span>
            <h2
              id={headingId}
              className="mt-[2px]! mb-[4px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary! break-words"
            >
              {copy.heading}
            </h2>
            <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
              {copy.subtitle}
            </p>
          </div>

          {hasError && !isLoading && (
            <Button
              type="button"
              variant="outline"
              wrap
              className="min-h-[44px] w-full shrink-0 sm:w-auto"
              onClick={() => setRetryCount((c) => c + 1)}
              data-testid="versus-ai-timing-retry-btn"
            >
              {copy.retryBtn}
            </Button>
          )}
        </div>

        <div className="grid grid-cols-1 gap-[12px] md:grid-cols-2">
          {renderItemPanel('a', itemA, stateA, existingTargets.a, feedbackA)}
          {renderItemPanel('b', itemB, stateB, existingTargets.b, feedbackB)}
        </div>

        {!isLoading && (
          <div
            className="flex flex-col gap-[10px] rounded-[12px] border-[1px] border-solid border-border-strong bg-elevated/60 p-[12px] sm:flex-row sm:items-center sm:justify-between"
            data-testid="versus-ai-timing-recommendation"
            data-winner={comparison.winner}
            data-reason={comparison.reason}
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-[8px]">
                <span className="text-[12px] font-semibold tracking-wide text-fg-secondary uppercase">
                  {copy.winnerHeading}
                </span>
                {comparison.winner === 'tie' && (
                  <Badge variant="secondary" className="text-[11px]">
                    {copy.winnerTieBadge}
                  </Badge>
                )}
              </div>
              <p className="mt-[4px]! mb-[0px]! text-[13px]! leading-[1.5]! text-fg-primary! break-words">
                {comparison.summary}
              </p>
            </div>

            {hasAnyWatchlistTarget && (
              <IntentLink
                href="/watchlist"
                data-slot="link"
                className="inline-flex min-h-[44px] w-full shrink-0 items-center justify-center rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[14px] text-[13px] font-medium text-fg-primary no-underline hover:bg-elevated hover:underline sm:w-auto"
                data-testid="versus-ai-timing-watchlist-link"
              >
                {copy.watchlistLink}
              </IntentLink>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

export default VersusAiTimingVerdict;
