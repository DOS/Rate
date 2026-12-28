'use client';

import { useEffect, useId, useState } from 'react';
import {
  isRateAssistantEnabled,
  openAssistantWithPrompt,
} from '@/components/assistant/LazyAssistantHost';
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
import {
  extractVariantItemKeys,
  resolveActiveVariantItem,
  useSelectedVariant,
} from '@/components/product/item/selected-variant';
import {
  isPlainRecord,
  normalizeZero,
  safeIsArray,
  sanitizeInlineText,
} from '@/lib/client-guards';
import {
  formatListingPrice,
  formatNumber,
  formatPercent,
  normalizePriceCurrency,
} from '@/lib/locale-format';
import {
  formatBuyOrWaitTemplate,
  getBuyOrWaitCopy,
  resolveBuyOrWaitLocale,
  type BuyOrWaitCopyLocale,
} from './buy-or-wait-copy';

const BUY_OR_WAIT_API_PATH = '/api/v1/rate/buy-or-wait';
const FETCH_TIMEOUT_MS = 10_000;
const MAX_SLUG_LEN = 120;
const MAX_REASONS = 4;
const MAX_REASON_LEN = 320;
const SLUG_RE = /^[a-zA-Z0-9._-]+$/;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export type BuyOrWaitVerdict =
  'buy_now' | 'good_price' | 'wait_for_drop' | 'avoid_inflated';

export type BuyOrWaitConfidenceBand = 'high' | 'medium' | 'low';

export type BuyOrWaitOmnibusStatus =
  | 'omnibus_30d_certified'
  | 'partial_window'
  | 'blackout_gap'
  | 'insufficient_history';

export interface BuyOrWaitCardSignals {
  readonly isOmnibusCertified: boolean;
  readonly observedSpanDays: number;
  readonly validObservationCount: number;
  readonly percentile90d: number | null;
  readonly lowestInStockPriceVnd: number | null;
  readonly inStockOfferCount: number;
  readonly trustedOfferCount: number;
  readonly windowTruncated?: boolean;
  readonly omnibusStatus?: BuyOrWaitOmnibusStatus;
}

export interface BuyOrWaitPayload {
  readonly slug: string;
  readonly locale: BuyOrWaitCopyLocale;
  readonly currency: 'VND' | 'PCT';
  readonly verdict: BuyOrWaitVerdict;
  readonly insufficientData: boolean;
  readonly confidence: number;
  readonly confidenceBand: BuyOrWaitConfidenceBand;
  readonly suggestedTargetPriceVnd: number | null;
  readonly reasons: readonly string[];
  readonly signals: BuyOrWaitCardSignals;
}

export interface BuyOrWaitVariantItem {
  readonly slug: string;
  readonly name: string;
  readonly brand: string;
  readonly categoryPath: string;
  readonly thumbnail: string | null;
  readonly min_price: number;
  readonly currency?: 'VND' | 'PCT';
}

export interface BuyOrWaitCardProps {
  readonly slug: string;
  readonly name: string;
  readonly brand: string;
  readonly categoryPath: string;
  readonly categorySlug?: string;
  readonly thumbnail: string | null;
  readonly currentMinPrice: number;
  readonly currency?: 'VND' | 'PCT';
  readonly priceUnit?: string | null;
  readonly locale: string;
  /** Optional multi-size variant map from PDV so ?v= changes update advice & auto-watch. */
  readonly variantItems?: Readonly<Record<string, BuyOrWaitVariantItem>>;
  readonly defaultVariantKey?: string;
  /** Optional pre-parsed payload for deterministic SSR tests and previews. */
  readonly initialData?: BuyOrWaitPayload | null;
}

const VALID_VERDICTS: ReadonlySet<string> = new Set<BuyOrWaitVerdict>([
  'buy_now',
  'good_price',
  'wait_for_drop',
  'avoid_inflated',
]);

const VALID_BANDS: ReadonlySet<string> = new Set<BuyOrWaitConfidenceBand>([
  'high',
  'medium',
  'low',
]);

const VALID_OMNIBUS_STATUSES: ReadonlySet<string> =
  new Set<BuyOrWaitOmnibusStatus>([
    'omnibus_30d_certified',
    'partial_window',
    'blackout_gap',
    'insufficient_history',
  ]);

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

function sanitizeCardSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeInlineText(raw, MAX_SLUG_LEN + 1);
  if (
    !cleaned ||
    cleaned.length > MAX_SLUG_LEN ||
    cleaned.includes('..') ||
    !SLUG_RE.test(cleaned)
  ) {
    return '';
  }
  return cleaned;
}

export function buildBuyOrWaitApiUrl(slug: string, locale: string): string {
  const safeSlug = sanitizeCardSlug(slug);
  const safeLocale = resolveBuyOrWaitLocale(locale);
  return `${BUY_OR_WAIT_API_PATH}?slug=${encodeURIComponent(safeSlug)}&locale=${safeLocale}`;
}

export function resolveVerdictBadgeVariant(
  verdict: BuyOrWaitVerdict,
  insufficientData: boolean
): BadgeVariant {
  if (insufficientData) return 'secondary';
  if (verdict === 'buy_now') return 'success';
  if (verdict === 'good_price') return 'info';
  if (verdict === 'avoid_inflated') return 'danger';
  return 'warning';
}

function resolveConfidenceBarClass(
  band: BuyOrWaitConfidenceBand,
  insufficientData: boolean
): string {
  if (insufficientData) return 'bg-fg-secondary';
  if (band === 'high') return 'bg-status-good-fg';
  if (band === 'medium') return 'bg-status-info-fg';
  return 'bg-status-warn-fg';
}

export function parseBuyOrWaitResponse(
  payload: unknown
): BuyOrWaitPayload | null {
  if (!isPlainRecord(payload)) return null;
  if (ownProp(payload, 'ok') !== true) return null;
  const data = ownProp(payload, 'data');
  if (!isPlainRecord(data)) return null;

  const rawVerdict = ownProp(data, 'verdict');
  if (typeof rawVerdict !== 'string' || !VALID_VERDICTS.has(rawVerdict)) {
    return null;
  }
  const verdict = rawVerdict as BuyOrWaitVerdict;

  const rawConfidence = finiteNumberOrNull(ownProp(data, 'confidence'));
  if (rawConfidence === null) return null;
  const confidence = normalizeZero(
    Math.max(0, Math.min(100, Math.round(rawConfidence)))
  );

  const rawBand = ownProp(data, 'confidenceBand');
  const confidenceBand: BuyOrWaitConfidenceBand =
    typeof rawBand === 'string' && VALID_BANDS.has(rawBand)
      ? (rawBand as BuyOrWaitConfidenceBand)
      : confidence >= 75
        ? 'high'
        : confidence >= 45
          ? 'medium'
          : 'low';

  const rawCurrency = ownProp(data, 'currency');
  const currency: 'VND' | 'PCT' =
    typeof rawCurrency === 'string' &&
    rawCurrency.trim().toUpperCase() === 'PCT'
      ? 'PCT'
      : 'VND';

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
  const omnibusStatus: BuyOrWaitOmnibusStatus | undefined =
    typeof rawOmnibusStatus === 'string' &&
    VALID_OMNIBUS_STATUSES.has(rawOmnibusStatus)
      ? (rawOmnibusStatus as BuyOrWaitOmnibusStatus)
      : undefined;
  const windowTruncated = signalsRecord
    ? ownProp(signalsRecord, 'windowTruncated') === true
    : false;

  return {
    slug: sanitizeCardSlug(ownProp(data, 'slug')),
    locale: resolveBuyOrWaitLocale(ownProp(data, 'locale')),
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
      windowTruncated,
      ...(omnibusStatus !== undefined ? { omnibusStatus } : {}),
    },
  };
}

export function buildBuyOrWaitAssistantPrompt(params: {
  readonly slug: string;
  readonly name: string;
  readonly locale: BuyOrWaitCopyLocale;
  readonly currency: 'VND' | 'PCT';
  readonly verdict: BuyOrWaitVerdict;
  readonly insufficientData: boolean;
  readonly confidence: number;
  readonly statusLabel?: string;
}): string | null {
  if (params.currency === 'PCT') return null;
  const copy = getBuyOrWaitCopy(params.locale);
  const safeSlug = sanitizeCardSlug(params.slug);
  const cleanedName = sanitizeInlineText(params.name, 160).replace(
    /[\u2013\u2014]/g,
    '-'
  );
  const safeName =
    cleanedName ||
    safeSlug ||
    (params.locale === 'en' ? 'this product' : 'sản phẩm này');
  const safeSlugLabel = safeSlug || 'n/a';
  const safeConfidence = Number.isFinite(params.confidence)
    ? Math.max(0, Math.min(100, Math.round(params.confidence)))
    : 0;
  const safeStatus =
    sanitizeInlineText(params.statusLabel, 80).replace(
      /[\u2013\u2014]/g,
      '-'
    ) || copy.insufficientDataBadge;
  const prompt = params.insufficientData
    ? formatBuyOrWaitTemplate(copy.askClawPromptEarly, {
        name: safeName,
        slug: safeSlugLabel,
        status: safeStatus,
      })
    : formatBuyOrWaitTemplate(copy.askClawPromptReady, {
        name: safeName,
        slug: safeSlugLabel,
        verdict: copy.verdicts[params.verdict],
        confidence: safeConfidence,
      });
  const bounded = prompt
    .replace(/[\u2013\u2014]/g, '-')
    .slice(0, 1_800)
    .trim();
  return bounded || null;
}

export function formatBuyOrWaitTargetPrice(
  amount: number,
  currency: 'VND' | 'PCT',
  locale: BuyOrWaitCopyLocale,
  categorySlug?: string | null,
  priceUnit?: string | null
): string {
  const safeCurrency = normalizePriceCurrency(currency);
  const safeAmount = Number.isFinite(amount) && amount > 0 ? amount : 0;
  return formatListingPrice(safeAmount, safeCurrency, locale, {
    categorySlug: categorySlug ?? undefined,
    priceUnit: priceUnit ?? undefined,
  });
}

export function buildBuyOrWaitWatchlistItem(params: {
  readonly slug: string;
  readonly name: string;
  readonly brand: string;
  readonly categoryPath: string;
  readonly thumbnail: string | null;
  readonly priceWhenAdded: number;
  readonly targetPrice: number;
  readonly currency: 'VND' | 'PCT';
  readonly addedAt?: string;
}): WatchlistItem {
  const safeCurrency = normalizePriceCurrency(params.currency);
  const safePriceWhenAdded =
    Number.isFinite(params.priceWhenAdded) && params.priceWhenAdded > 0
      ? normalizeZero(params.priceWhenAdded)
      : 0;
  const safeTargetPrice =
    Number.isFinite(params.targetPrice) && params.targetPrice > 0
      ? normalizeZero(params.targetPrice)
      : 0;

  return {
    slug: sanitizeCardSlug(params.slug),
    name: sanitizeInlineText(params.name, 300),
    brand: sanitizeInlineText(params.brand, 128),
    categoryPath:
      sanitizeInlineText(params.categoryPath, 256) || '/smartphones',
    thumbnail:
      typeof params.thumbnail === 'string'
        ? sanitizeInlineText(params.thumbnail, 2_048) || null
        : null,
    priceWhenAdded: safePriceWhenAdded,
    targetPrice: safeTargetPrice,
    currency: safeCurrency,
    addedAt: params.addedAt ?? new Date().toISOString(),
  };
}

export function mergeBuyOrWaitWatchlistItem(
  existing: WatchlistItem,
  targetPrice: number
): WatchlistItem {
  const safeTargetPrice =
    Number.isFinite(targetPrice) && targetPrice > 0
      ? normalizeZero(targetPrice)
      : existing.targetPrice;
  return {
    ...existing,
    targetPrice: safeTargetPrice,
  };
}

export function persistBuyOrWaitWatchlistItem(
  item: WatchlistItem
):
  { readonly ok: true; readonly targetPrice: number } | { readonly ok: false } {
  try {
    const existing = getWatchlist().find((entry) => entry.slug === item.slug);
    if (existing) {
      if (existing.targetPrice === item.targetPrice) {
        return { ok: true, targetPrice: existing.targetPrice };
      }
      const merged = mergeBuyOrWaitWatchlistItem(existing, item.targetPrice);
      upsertWatchlistItem(merged);
      const persisted = getWatchlist().find(
        (entry) => entry.slug === item.slug
      );
      if (persisted && persisted.targetPrice === merged.targetPrice) {
        return { ok: true, targetPrice: persisted.targetPrice };
      }
      return { ok: false };
    }
    upsertWatchlistItem(item);
    const persisted = getWatchlist().find((entry) => entry.slug === item.slug);
    if (persisted && persisted.targetPrice === item.targetPrice) {
      return { ok: true, targetPrice: persisted.targetPrice };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

type FetchState =
  | { readonly status: 'loading' }
  | { readonly status: 'loaded'; readonly data: BuyOrWaitPayload }
  | { readonly status: 'not_found' }
  | { readonly status: 'error' };

export function BuyOrWaitCard({
  slug,
  name,
  brand,
  categoryPath,
  categorySlug,
  thumbnail,
  currentMinPrice,
  currency,
  priceUnit,
  locale,
  variantItems,
  defaultVariantKey,
  initialData,
}: BuyOrWaitCardProps) {
  const resolvedLocale = resolveBuyOrWaitLocale(locale);
  const copy = getBuyOrWaitCopy(resolvedLocale);
  const headingId = useId();
  const variantKeys = extractVariantItemKeys(variantItems);
  const selectedVariantKey = useSelectedVariant(
    variantKeys,
    defaultVariantKey ?? ''
  );
  const activeItem = resolveActiveVariantItem(
    {
      slug,
      name,
      brand,
      categoryPath,
      thumbnail,
      min_price: currentMinPrice,
      currency: currency ?? 'VND',
    },
    variantItems,
    selectedVariantKey
  );
  const activeSlug = sanitizeCardSlug(activeItem.slug);
  const activeCategoryPath = activeItem.categoryPath || categoryPath;
  const activeCategorySlug =
    categorySlug ?? activeCategoryPath.replace(/^\/+/, '');
  const [retryCount, setRetryCount] = useState(0);
  const [fetchState, setFetchState] = useState<FetchState>(() =>
    initialData
      ? { status: 'loaded', data: initialData }
      : { status: 'loading' }
  );
  const [existingTarget, setExistingTarget] = useState<number | null>(null);
  const [savedTarget, setSavedTarget] = useState<number | null>(null);
  const [saveError, setSaveError] = useState(false);

  useEffect(() => {
    if (initialData) {
      return;
    }
    if (!activeSlug) {
      setFetchState({ status: 'not_found' });
      return;
    }

    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, FETCH_TIMEOUT_MS);

    setFetchState({ status: 'loading' });

    const run = async () => {
      try {
        const res = await fetch(
          buildBuyOrWaitApiUrl(activeSlug, resolvedLocale),
          {
            method: 'GET',
            redirect: 'error',
            signal: controller.signal,
            headers: { Accept: 'application/json' },
          }
        );
        if (controller.signal.aborted) return;
        if (res.status === 404) {
          setFetchState({ status: 'not_found' });
          return;
        }
        if (!res.ok) {
          setFetchState({ status: 'error' });
          return;
        }
        const json: unknown = await res.json();
        if (controller.signal.aborted) return;
        const parsed = parseBuyOrWaitResponse(json);
        if (!parsed) {
          setFetchState({ status: 'error' });
          return;
        }
        setFetchState({ status: 'loaded', data: parsed });
      } catch {
        if (controller.signal.aborted && !timedOut) {
          return;
        }
        setFetchState({ status: 'error' });
      } finally {
        clearTimeout(timeoutId);
      }
    };

    void run();

    return () => {
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [initialData, activeSlug, resolvedLocale, retryCount]);

  useEffect(() => {
    const sync = () => {
      if (!activeSlug) {
        setExistingTarget(null);
        setSavedTarget(null);
        return;
      }
      try {
        const items = getWatchlist();
        const match = items.find((item) => item.slug === activeSlug);
        const currentTarget = match ? match.targetPrice : null;
        setExistingTarget(currentTarget);
        setSavedTarget((prev) =>
          prev !== null && currentTarget === prev ? prev : null
        );
      } catch {
        setExistingTarget(null);
        setSavedTarget(null);
      }
    };
    setSavedTarget(null);
    setSaveError(false);
    sync();
    return subscribeWatchlist(sync);
  }, [activeSlug]);

  if (fetchState.status === 'loading') {
    return (
      <Card
        role="region"
        aria-labelledby={headingId}
        className="mb-[32px] min-h-[220px] min-w-0 overflow-hidden p-[20px] shadow-xs sm:p-[24px]"
        data-testid="buy-or-wait-card"
        data-state="loading"
      >
        <p role="status" className="sr-only">
          {copy.loadingAria}
        </p>
        <div
          aria-hidden="true"
          className="flex flex-col gap-[16px] animate-pulse motion-reduce:animate-none"
        >
          <div className="flex flex-col gap-[10px] sm:flex-row sm:items-start sm:justify-between">
            <div className="flex flex-col gap-[8px]">
              <span id={headingId} className="sr-only">
                {copy.heading}
              </span>
              <div className="h-[14px] w-[96px] rounded-[6px] bg-elevated" />
              <div className="h-[24px] w-[220px] max-w-full rounded-[6px] bg-elevated" />
            </div>
            <div className="h-[28px] w-[112px] rounded-[6px] bg-elevated" />
          </div>
          <div className="h-[10px] w-full rounded-[999px] bg-elevated" />
          <div className="flex flex-col gap-[8px]">
            <div className="h-[14px] w-full rounded-[6px] bg-elevated" />
            <div className="h-[14px] w-[86%] rounded-[6px] bg-elevated" />
          </div>
          <div className="flex flex-col gap-[10px] sm:flex-row sm:items-center sm:justify-between">
            <div className="h-[28px] w-[160px] rounded-[6px] bg-elevated" />
            <div className="h-[44px] w-full rounded-[var(--rate-radius-btn)] bg-elevated sm:w-[200px]" />
          </div>
        </div>
      </Card>
    );
  }

  if (fetchState.status === 'not_found') {
    return (
      <Card
        role="region"
        aria-labelledby={headingId}
        className="mb-[32px] min-w-0 overflow-hidden p-[20px] shadow-xs sm:p-[24px]"
        data-testid="buy-or-wait-card"
        data-state="not-found"
      >
        <div className="flex flex-col gap-[8px]">
          <span className="text-[12px] font-semibold tracking-wide text-fg-secondary uppercase">
            {copy.eyebrow}
          </span>
          <h2
            id={headingId}
            className="m-[0px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!"
          >
            {copy.heading}
          </h2>
          <p className="m-[0px]! text-[14px]! leading-[1.5]! text-fg-secondary!">
            {copy.notFoundMessage}
          </p>
        </div>
      </Card>
    );
  }

  if (fetchState.status === 'error') {
    return (
      <Card
        role="region"
        aria-labelledby={headingId}
        className="mb-[32px] min-w-0 overflow-hidden p-[20px] shadow-xs sm:p-[24px]"
        data-testid="buy-or-wait-card"
        data-state="error"
      >
        <div className="flex flex-col gap-[12px] sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-[6px]">
            <span className="text-[12px] font-semibold tracking-wide text-fg-secondary uppercase">
              {copy.eyebrow}
            </span>
            <h2
              id={headingId}
              className="m-[0px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!"
            >
              {copy.heading}
            </h2>
            <p className="m-[0px]! text-[14px]! leading-[1.5]! text-fg-secondary!">
              {copy.errorMessage}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            wrap
            className="min-h-[44px] w-full shrink-0 sm:w-auto"
            onClick={() => setRetryCount((c) => c + 1)}
            data-testid="buy-or-wait-retry-btn"
          >
            {copy.retryBtn}
          </Button>
        </div>
      </Card>
    );
  }

  const data = fetchState.data;
  const activeCurrency: 'VND' | 'PCT' = data.currency;
  const isPct = activeCurrency === 'PCT';
  const isWindowTruncated = data.signals.windowTruncated === true;
  const isOutOfStock =
    data.signals.inStockOfferCount === 0 &&
    data.signals.lowestInStockPriceVnd === null;
  const isBlackoutGap = data.signals.omnibusStatus === 'blackout_gap';
  const showNotice = isPct || data.insufficientData;
  const noticeText = isPct
    ? copy.pctUnsupportedNotice
    : isWindowTruncated
      ? copy.windowTruncatedNotice
      : isOutOfStock
        ? copy.noInStockNotice
        : isBlackoutGap
          ? copy.blackoutGapNotice
          : copy.insufficientDataNotice;
  const statusBadgeText = isWindowTruncated
    ? copy.windowTruncatedBadge
    : isOutOfStock
      ? copy.noInStockBadge
      : copy.insufficientDataBadge;
  const verdictLabel = isPct
    ? copy.pctUnsupportedBadge
    : copy.verdicts[data.verdict];
  const verdictVariant = resolveVerdictBadgeVariant(
    data.verdict,
    isPct || data.insufficientData
  );
  const bandLabel = copy.confidenceBands[data.confidenceBand];
  const formattedConfidencePct = formatPercent(data.confidence, resolvedLocale);
  const confidenceAria = formatBuyOrWaitTemplate(copy.confidenceAria, {
    pct: formattedConfidencePct,
    band: bandLabel,
  });
  const confidenceBarClass = resolveConfidenceBarClass(
    data.confidenceBand,
    isPct || data.insufficientData
  );

  const suggestedTarget = data.suggestedTargetPriceVnd;
  const hasSuggestedTarget =
    suggestedTarget !== null &&
    Number.isFinite(suggestedTarget) &&
    suggestedTarget > 0;
  const canAutoWatch = !isPct && !data.insufficientData && hasSuggestedTarget;
  const formattedTargetPrice = hasSuggestedTarget
    ? formatBuyOrWaitTargetPrice(
        suggestedTarget,
        activeCurrency,
        resolvedLocale,
        activeCategorySlug,
        priceUnit
      )
    : null;

  const isSavedAtSuggested = canAutoWatch && existingTarget === suggestedTarget;
  const isUpdatingExisting =
    canAutoWatch &&
    !isSavedAtSuggested &&
    existingTarget !== null &&
    existingTarget > 0;
  const assistantEnabled = isRateAssistantEnabled();
  const askClawPrompt =
    assistantEnabled && !isPct
      ? buildBuyOrWaitAssistantPrompt({
          slug: activeSlug || data.slug,
          name: activeItem.name,
          locale: resolvedLocale,
          currency: activeCurrency,
          verdict: data.verdict,
          insufficientData: data.insufficientData,
          confidence: data.confidence,
          statusLabel: statusBadgeText,
        })
      : null;
  const canAskClaw = assistantEnabled && !isPct && askClawPrompt !== null;

  const handleAskClaw = () => {
    if (!canAskClaw || !askClawPrompt) return;
    openAssistantWithPrompt(askClawPrompt);
  };

  const handleAutoWatch = () => {
    if (!canAutoWatch || !activeSlug) return;
    setSaveError(false);
    const basePrice =
      data.signals.lowestInStockPriceVnd !== null &&
      data.signals.lowestInStockPriceVnd > 0
        ? data.signals.lowestInStockPriceVnd
        : activeItem.min_price;
    const item = buildBuyOrWaitWatchlistItem({
      slug: activeSlug,
      name: activeItem.name,
      brand: activeItem.brand,
      categoryPath: activeCategoryPath,
      thumbnail: activeItem.thumbnail,
      priceWhenAdded: basePrice,
      targetPrice: suggestedTarget,
      currency: activeCurrency,
    });
    // Merges targetPrice into any existing entry (preserving addedAt,
    // priceWhenAdded, cached ratings/provenance) and skips redundant rewrites.
    const result = persistBuyOrWaitWatchlistItem(item);
    if (result.ok) {
      setSavedTarget(result.targetPrice);
      setExistingTarget(result.targetPrice);
    } else {
      setSavedTarget(null);
      setSaveError(true);
    }
  };

  const reasons =
    data.reasons.length > 0 ? data.reasons : [copy.noReasonsFallback];

  const autoWatchBtnLabel =
    formattedTargetPrice === null
      ? ''
      : isSavedAtSuggested
        ? formatBuyOrWaitTemplate(copy.autoWatchSavedBtn, {
            price: formattedTargetPrice,
          })
        : isUpdatingExisting
          ? formatBuyOrWaitTemplate(copy.autoWatchUpdateBtn, {
              price: formattedTargetPrice,
            })
          : formatBuyOrWaitTemplate(copy.autoWatchBtn, {
              price: formattedTargetPrice,
            });

  const confirmedPriceText =
    savedTarget !== null && existingTarget === savedTarget
      ? formatBuyOrWaitTargetPrice(
          savedTarget,
          activeCurrency,
          resolvedLocale,
          activeCategorySlug,
          priceUnit
        )
      : null;

  return (
    <Card
      role="region"
      aria-labelledby={headingId}
      className="mb-[32px] min-w-0 overflow-hidden p-[20px] shadow-xs sm:p-[24px]"
      data-testid="buy-or-wait-card"
      data-state={
        isPct
          ? 'unsupported'
          : data.insufficientData
            ? 'insufficient-data'
            : 'ready'
      }
      data-verdict={isPct ? 'unsupported' : data.verdict}
    >
      <div className="flex flex-col gap-[16px]">
        {/* Header: title + verdict badge */}
        <div className="flex flex-col gap-[12px] sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <span className="inline-block text-[12px] font-semibold tracking-wide text-fg-secondary uppercase">
              {copy.eyebrow}
            </span>
            <h2
              id={headingId}
              className="mt-[2px]! mb-[4px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary! break-words"
            >
              {copy.heading}
            </h2>
            <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
              {copy.subtitle}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-[8px]">
            <Badge
              variant={verdictVariant}
              className="px-[10px] py-[4px] text-[13px] font-semibold"
              data-testid="buy-or-wait-verdict"
            >
              {verdictLabel}
            </Badge>
            {isPct ? null : data.insufficientData ? (
              <Badge
                variant="secondary"
                className="px-[10px] py-[4px] text-[12px] font-medium"
                data-testid="buy-or-wait-insufficient-badge"
              >
                {statusBadgeText}
              </Badge>
            ) : data.signals.isOmnibusCertified ? (
              <Badge
                variant="outline"
                className="px-[10px] py-[4px] text-[12px] font-medium"
              >
                {copy.omnibusCertifiedBadge}
              </Badge>
            ) : null}
          </div>
        </div>

        {/* Context-accurate notice for PCT / truncated / out-of-stock / early data */}
        {showNotice && (
          <div
            role="note"
            className="rounded-[10px] border-[1px] border-solid border-border-strong bg-elevated px-[14px] py-[10px] text-[13px] leading-[1.5] text-fg-secondary"
            data-testid="buy-or-wait-insufficient-notice"
          >
            {noticeText}
          </div>
        )}

        {/* Confidence progress bar + band */}
        <div
          className="flex flex-col gap-[6px]"
          data-testid="buy-or-wait-confidence"
        >
          <div className="flex flex-wrap items-center justify-between gap-[8px] text-[13px]">
            <span className="font-medium text-fg-secondary">
              {copy.confidenceLabel}
            </span>
            <span className="rate-tabular font-semibold text-fg-primary">
              {bandLabel} ({formattedConfidencePct})
            </span>
          </div>
          <div
            role="progressbar"
            aria-label={confidenceAria}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={data.confidence}
            aria-valuetext={`${bandLabel} (${formattedConfidencePct})`}
            className="h-[10px] w-full overflow-hidden rounded-[999px] border-[1px] border-solid border-border-subtle bg-elevated"
          >
            {data.confidence > 0 && (
              <div
                className={`h-full rounded-[999px] transition-[width] duration-200 motion-reduce:transition-none ${confidenceBarClass}`}
                style={{ width: `${data.confidence}%` }}
              />
            )}
          </div>
        </div>

        {/* Compact signal chips */}
        {(data.signals.observedSpanDays > 0 ||
          data.signals.inStockOfferCount > 0 ||
          data.signals.percentile90d !== null) && (
          <div className="flex flex-wrap items-center gap-[8px] text-[12px] text-fg-secondary">
            {data.signals.observedSpanDays > 0 && (
              <span className="rate-tabular rounded-[6px] border-[1px] border-solid border-border-subtle bg-elevated px-[8px] py-[4px]">
                {formatBuyOrWaitTemplate(copy.observedDaysLabel, {
                  days: formatNumber(
                    data.signals.observedSpanDays,
                    resolvedLocale
                  ),
                })}
              </span>
            )}
            {data.signals.inStockOfferCount > 0 && (
              <span className="rate-tabular rounded-[6px] border-[1px] border-solid border-border-subtle bg-elevated px-[8px] py-[4px]">
                {formatBuyOrWaitTemplate(copy.inStockCountLabel, {
                  count: formatNumber(
                    data.signals.inStockOfferCount,
                    resolvedLocale
                  ),
                })}
              </span>
            )}
            {data.signals.percentile90d !== null && (
              <span className="rate-tabular rounded-[6px] border-[1px] border-solid border-border-subtle bg-elevated px-[8px] py-[4px]">
                {formatBuyOrWaitTemplate(copy.percentile90dLabel, {
                  pct: formatNumber(data.signals.percentile90d, resolvedLocale),
                })}
              </span>
            )}
          </div>
        )}

        {/* Rationale bullets */}
        <div className="min-w-0">
          <h3 className="mt-[0px]! mb-[8px]! text-[14px]! leading-[1.4]! font-semibold! text-fg-primary!">
            {copy.reasonsHeading}
          </h3>
          <ul
            className="m-[0px]! flex list-disc flex-col gap-[6px] pl-[18px] text-[13px] leading-[1.55] text-fg-secondary"
            data-testid="buy-or-wait-reasons"
          >
            {reasons.map((reason, idx) => (
              <li key={idx} className="break-words">
                {reason}
              </li>
            ))}
          </ul>
        </div>

        {/* Target price & 1-click auto-watch action */}
        <div className="flex flex-col gap-[12px] border-t-[1px] border-solid border-border-subtle pt-[16px] sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1" data-testid="buy-or-wait-target">
            <div className="text-[12px] font-medium text-fg-secondary">
              {copy.targetPriceHeading}
            </div>
            {formattedTargetPrice !== null ? (
              <div className="rate-tabular mt-[2px] text-[20px] leading-tight font-bold text-fg-primary break-words">
                {formattedTargetPrice}
              </div>
            ) : (
              <p className="m-[0px]! mt-[2px]! text-[13px]! leading-[1.45]! text-fg-secondary!">
                {copy.targetPriceUnavailable}
              </p>
            )}
          </div>

          <div className="flex w-full flex-col gap-[8px] sm:w-auto sm:flex-row sm:flex-wrap sm:items-center">
            {canAutoWatch && (
              <Button
                type="button"
                variant={isSavedAtSuggested ? 'success' : 'primary'}
                wrap
                className="min-h-[44px] w-full sm:w-auto"
                onClick={handleAutoWatch}
                data-testid="buy-or-wait-autowatch-btn"
              >
                {autoWatchBtnLabel}
              </Button>
            )}
            {canAskClaw && (
              <Button
                type="button"
                variant="outline"
                wrap
                className="min-h-[44px] w-full sm:w-auto"
                onClick={handleAskClaw}
                data-testid="buy-or-wait-ask-claw-btn"
              >
                {copy.askClawBtn}
              </Button>
            )}
            <IntentLink
              href="/watchlist"
              data-slot="link"
              className="inline-flex min-h-[44px] w-full items-center justify-center rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[14px] text-[13px] font-medium text-fg-primary no-underline hover:bg-elevated hover:underline sm:w-auto"
              data-testid="buy-or-wait-watchlist-link"
            >
              {copy.watchlistLink}
            </IntentLink>
          </div>
        </div>

        {/* Save confirmation / error live region */}
        {confirmedPriceText !== null && !saveError && (
          <div
            role="status"
            aria-live="polite"
            className="flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-good-fg/25 bg-status-good-bg px-[14px] py-[10px] text-[13px] text-status-good-fg"
            data-testid="buy-or-wait-confirmation"
          >
            <span>
              {formatBuyOrWaitTemplate(copy.autoWatchConfirmed, {
                price: confirmedPriceText,
              })}
            </span>
          </div>
        )}
        {saveError && (
          <div
            role="alert"
            className="rounded-[10px] border-[1px] border-solid border-status-bad-fg/25 bg-status-bad-bg px-[14px] py-[10px] text-[13px] text-status-bad-fg"
            data-testid="buy-or-wait-save-error"
          >
            {copy.autoWatchSaveError}
          </div>
        )}
      </div>
    </Card>
  );
}

export default BuyOrWaitCard;
