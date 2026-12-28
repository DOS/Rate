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
  BuyOrWaitResult,
  BuyOrWaitVerdict,
} from '@/lib/buy-or-wait';
import { isPlainRecord, normalizeZero } from '@/lib/client-guards';
import { buildWatchlistComboHref } from '@/lib/combo-cart-links';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import {
  formatPlainPercent,
  formatPriceVnd,
  toFormatLocale,
} from '@/lib/locale-format';
import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';
import { cn } from '@/lib/utils';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge, type BadgeVariant } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  resolveWatchlistAiAdvisorCopy,
  resolveWatchlistAiAdvisorLocale,
  type WatchlistAiAdvisorLocale,
} from './watchlist-ai-advisor-copy';
import { upsertWatchlistItem, type WatchlistItem } from './watchlist-store';

export const ADVISOR_MAX_CONCURRENCY = 3;
export const ADVISOR_MIN_TARGET_VND = 1_000;
export const ADVISOR_MAX_RESPONSE_BYTES = 64 * 1024;
export const ADVISOR_REQUEST_TIMEOUT_MS = 10_000;

export const ADVISOR_VERDICT_ORDER: readonly BuyOrWaitVerdict[] = [
  'buy_now',
  'good_price',
  'wait_for_drop',
  'avoid_inflated',
] as const;

const VALID_VERDICTS = new Set<string>(ADVISOR_VERDICT_ORDER);
const VALID_CONFIDENCE_BANDS = new Set<string>(['high', 'medium', 'low']);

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

export interface WatchlistAiAdvisorItem {
  readonly item: WatchlistItem;
  readonly displayName: string;
  readonly detailHref: string;
  readonly currentMinPrice: number;
  readonly currency: 'VND' | 'PCT';
  readonly isEligible: boolean;
  readonly skipReason?: 'non_retail' | 'pct_currency';
}

export interface WatchlistAiAdvisorProps {
  readonly items: readonly WatchlistAiAdvisorItem[];
  readonly locale?: string;
  readonly autoStart?: boolean;
  readonly onItemsSynced?: (updatedItems: WatchlistItem[]) => void;
  /** SSR or unit-test fixture overrides. */
  readonly initialResults?: Readonly<Record<string, BuyOrWaitResult>>;
  readonly initialErrors?: Readonly<Record<string, string>>;
  readonly fetchImpl?: typeof fetch;
  readonly maxConcurrency?: number;
}

export interface PartitionedAdvisorItems {
  readonly eligible: WatchlistAiAdvisorItem[];
  readonly skippedNonRetail: number;
  readonly skippedPct: number;
}

export interface AdvisorVerdictSummary {
  readonly buy_now: number;
  readonly good_price: number;
  readonly wait_for_drop: number;
  readonly avoid_inflated: number;
  readonly total: number;
}

export interface AdvisorBatchResult {
  readonly results: Record<string, BuyOrWaitResult>;
  readonly errors: Record<string, string>;
  readonly skippedPctSlugs: string[];
  readonly aborted: boolean;
}

export interface AdvisorTargetSyncResult {
  readonly syncedCount: number;
  readonly syncedSlugs: string[];
  readonly latestItems: WatchlistItem[];
}

export function clampAdvisorConcurrency(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return ADVISOR_MAX_CONCURRENCY;
  }
  return Math.max(1, Math.min(ADVISOR_MAX_CONCURRENCY, Math.floor(raw)));
}

export function buildAdvisorCacheKey(
  slug: string,
  locale: WatchlistAiAdvisorLocale
): string {
  return `${slug.trim().toLowerCase()}:${locale}`;
}

export function partitionAdvisorItems(
  items: readonly WatchlistAiAdvisorItem[]
): PartitionedAdvisorItems {
  const eligible: WatchlistAiAdvisorItem[] = [];
  const seen = new Set<string>();
  let skippedNonRetail = 0;
  let skippedPct = 0;

  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i];
    if (!entry) continue;
    const rawSlug = entry.item?.slug?.trim().toLowerCase();
    if (!rawSlug) continue;
    if (!entry.isEligible) {
      if (entry.skipReason === 'pct_currency' || entry.currency === 'PCT') {
        skippedPct += 1;
      } else {
        skippedNonRetail += 1;
      }
      continue;
    }
    if (entry.currency === 'PCT') {
      skippedPct += 1;
      continue;
    }
    if (seen.has(rawSlug)) continue;
    seen.add(rawSlug);
    eligible.push(entry);
  }

  return { eligible, skippedNonRetail, skippedPct };
}

export type ParsedAdvisorPayload =
  | { readonly kind: 'ok'; readonly data: BuyOrWaitResult }
  | { readonly kind: 'skip_pct' }
  | { readonly kind: 'invalid' };

export function parseBuyOrWaitApiPayload(
  raw: unknown,
  expectedSlug: string
): ParsedAdvisorPayload {
  if (!isPlainRecord(raw) || raw.ok !== true || !isPlainRecord(raw.data)) {
    return { kind: 'invalid' };
  }
  const data = raw.data;
  const slug = typeof data.slug === 'string' ? data.slug.trim() : '';
  if (!slug || slug.toLowerCase() !== expectedSlug.trim().toLowerCase()) {
    return { kind: 'invalid' };
  }
  if (data.currency === 'PCT') {
    return { kind: 'skip_pct' };
  }
  if (data.currency !== 'VND') {
    return { kind: 'invalid' };
  }
  if (typeof data.verdict !== 'string' || !VALID_VERDICTS.has(data.verdict)) {
    return { kind: 'invalid' };
  }
  if (
    typeof data.confidence !== 'number' ||
    !Number.isFinite(data.confidence) ||
    data.confidence < 0 ||
    data.confidence > 100
  ) {
    return { kind: 'invalid' };
  }
  if (
    typeof data.confidenceBand !== 'string' ||
    !VALID_CONFIDENCE_BANDS.has(data.confidenceBand)
  ) {
    return { kind: 'invalid' };
  }
  if (!isPlainRecord(data.signals)) {
    return { kind: 'invalid' };
  }
  const rawSuggested = data.suggestedTargetPriceVnd;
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
  return {
    kind: 'ok',
    data: data as unknown as BuyOrWaitResult,
  };
}

export function isAdvisorTargetSyncEligible(
  entry: WatchlistAiAdvisorItem,
  advice: BuyOrWaitResult | null | undefined,
  options?: { readonly requireChange?: boolean }
): boolean {
  if (!entry.isEligible || entry.currency !== 'VND') return false;
  if (!advice || advice.currency !== 'VND' || advice.insufficientData) {
    return false;
  }
  const suggested = advice.suggestedTargetPriceVnd;
  if (
    typeof suggested !== 'number' ||
    !Number.isFinite(suggested) ||
    suggested < ADVISOR_MIN_TARGET_VND ||
    suggested > MAX_VALID_VND_PRICE
  ) {
    return false;
  }
  const roundedSuggested = Math.round(suggested);
  const currentMin =
    typeof entry.currentMinPrice === 'number' &&
    Number.isFinite(entry.currentMinPrice) &&
    entry.currentMinPrice > 0
      ? entry.currentMinPrice
      : 0;
  if (currentMin <= 0 || roundedSuggested >= currentMin) {
    return false;
  }
  if (options?.requireChange) {
    const existingTarget = Number(entry.item.targetPrice);
    if (
      Number.isFinite(existingTarget) &&
      Math.round(existingTarget) === roundedSuggested
    ) {
      return false;
    }
  }
  return true;
}

export function summarizeAdvisorVerdicts(
  results: readonly BuyOrWaitResult[]
): AdvisorVerdictSummary {
  let buyNow = 0;
  let goodPrice = 0;
  let waitForDrop = 0;
  let avoidInflated = 0;

  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (!r) continue;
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
    total: buyNow + goodPrice + waitForDrop + avoidInflated,
  };
}

export function collectAdvisorComboSlugs(
  results: readonly BuyOrWaitResult[]
): string[] {
  const slugs: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (!r || r.currency !== 'VND') continue;
    if (r.verdict !== 'buy_now' && r.verdict !== 'good_price') continue;
    const key = r.slug.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    slugs.push(r.slug.trim());
  }
  return slugs;
}

export function buildAdvisorComboHref(
  results: readonly BuyOrWaitResult[]
): string | null {
  const slugs = collectAdvisorComboSlugs(results);
  return buildWatchlistComboHref(slugs, { minItems: 2 });
}

export function formatDeltaVsPriorFloor(
  deltaPct: number | null | undefined,
  locale: WatchlistAiAdvisorLocale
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

export function syncAdvisorTargets(
  entries: readonly WatchlistAiAdvisorItem[],
  resultsBySlug: Readonly<Record<string, BuyOrWaitResult>>,
  upsertFn: (item: WatchlistItem) => WatchlistItem[] = upsertWatchlistItem
): AdvisorTargetSyncResult {
  let syncedCount = 0;
  const syncedSlugs: string[] = [];
  let latestItems: WatchlistItem[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    const slug = entry.item.slug;
    const advice = Object.hasOwn(resultsBySlug, slug)
      ? resultsBySlug[slug]
      : undefined;
    if (!isAdvisorTargetSyncEligible(entry, advice, { requireChange: true })) {
      continue;
    }
    const nextTarget = Math.round(advice!.suggestedTargetPriceVnd!);
    latestItems = upsertFn({
      ...entry.item,
      targetPrice: nextTarget,
    });
    syncedCount += 1;
    syncedSlugs.push(slug);
  }

  return { syncedCount, syncedSlugs, latestItems };
}

type FetchOutcome =
  | { readonly kind: 'ok'; readonly data: BuyOrWaitResult }
  | { readonly kind: 'skip_pct' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'aborted' };

export interface RunBoundedBuyOrWaitBatchParams {
  readonly items: readonly WatchlistAiAdvisorItem[];
  readonly locale: WatchlistAiAdvisorLocale;
  readonly cache: Map<string, BuyOrWaitResult>;
  readonly inFlight?: Map<string, Promise<FetchOutcome>>;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly maxConcurrency?: number;
  readonly timeoutMs?: number;
  readonly onItemResult?: (
    slug: string,
    outcome: FetchOutcome,
    fromCache: boolean
  ) => void;
  readonly onProgress?: (done: number, total: number) => void;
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

export async function runBoundedBuyOrWaitBatch(
  params: RunBoundedBuyOrWaitBatchParams
): Promise<AdvisorBatchResult> {
  const {
    items,
    locale,
    cache,
    inFlight = new Map<string, Promise<FetchOutcome>>(),
    signal,
    fetchImpl = fetch,
    maxConcurrency,
    timeoutMs = ADVISOR_REQUEST_TIMEOUT_MS,
    onItemResult,
    onProgress,
  } = params;
  const copy = resolveWatchlistAiAdvisorCopy(locale);
  const limit = clampAdvisorConcurrency(maxConcurrency);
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

  const fetchOne = async (slug: string): Promise<FetchOutcome> => {
    const cacheKey = buildAdvisorCacheKey(slug, locale);
    const existingPromise = inFlight.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }

    const work = (async (): Promise<FetchOutcome> => {
      const { controller, cleanup } = createLinkedAbortController(
        signal,
        timeoutMs
      );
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
          ADVISOR_MAX_RESPONSE_BYTES,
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
        const parsed = parseBuyOrWaitApiPayload(bounded.value, slug);
        if (parsed.kind === 'skip_pct') {
          return { kind: 'skip_pct' };
        }
        if (parsed.kind !== 'ok') {
          return { kind: 'error', message: copy.errorInvalidResponse };
        }
        cache.set(cacheKey, parsed.data);
        return { kind: 'ok', data: parsed.data };
      } catch {
        if (signal?.aborted) {
          return { kind: 'aborted' };
        }
        return { kind: 'error', message: copy.errorNetwork };
      } finally {
        cleanup();
        inFlight.delete(cacheKey);
      }
    })();

    inFlight.set(cacheKey, work);
    return work;
  };

  const worker = async (): Promise<void> => {
    while (nextIndex < total) {
      if (signal?.aborted) return;
      const currentIdx = nextIndex;
      nextIndex += 1;
      const entry = items[currentIdx];
      if (!entry) continue;
      const slug = entry.item.slug;
      const cacheKey = buildAdvisorCacheKey(slug, locale);

      const cached = cache.get(cacheKey);
      let outcome: FetchOutcome;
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
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    out[key] = input[key]!;
  }
  return out;
}

export default function WatchlistAiAdvisor({
  items,
  locale,
  autoStart = false,
  onItemsSynced,
  initialResults,
  initialErrors,
  fetchImpl,
  maxConcurrency = ADVISOR_MAX_CONCURRENCY,
}: WatchlistAiAdvisorProps) {
  const advisorLocale = resolveWatchlistAiAdvisorLocale(locale);
  const formatLocale = toFormatLocale(advisorLocale);
  const copy = resolveWatchlistAiAdvisorCopy(advisorLocale);
  const headingId = useId();

  const { eligible, skippedNonRetail, skippedPct } = useMemo(
    () => partitionAdvisorItems(items),
    [items]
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
  const [runtimeSkippedPct, setRuntimeSkippedPct] = useState<number>(0);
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
  const [activeBucket, setActiveBucket] = useState<'all' | BuyOrWaitVerdict>(
    'all'
  );
  const [syncedSlugs, setSyncedSlugs] = useState<Record<string, boolean>>(() =>
    Object.create(null)
  );
  const [lastSyncCount, setLastSyncCount] = useState<number | null>(null);

  const cacheRef = useRef<Map<string, BuyOrWaitResult>>(new Map());
  const inFlightRef = useRef<Map<string, Promise<FetchOutcome>>>(new Map());
  const abortControllerRef = useRef<AbortController | null>(null);
  const autoStartedRef = useRef(false);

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
      targetItems: readonly WatchlistAiAdvisorItem[],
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
            buildAdvisorCacheKey(entry.item.slug, advisorLocale)
          );
        }
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;

      setStatus('running');
      setProgress({ done: 0, total: targetItems.length });
      setLastSyncCount(null);

      if (!options?.append) {
        setResults(Object.create(null));
        setErrors(Object.create(null));
        setCachedSlugs(Object.create(null));
        setRuntimeSkippedPct(0);
        setSyncedSlugs(Object.create(null));
      } else {
        setErrors((prev) => {
          const next = copyRecordWithoutProto(prev);
          for (let i = 0; i < targetItems.length; i += 1) {
            const slug = targetItems[i]?.item.slug;
            if (slug) delete next[slug];
          }
          return next;
        });
      }

      const batch = await runBoundedBuyOrWaitBatch({
        items: targetItems,
        locale: advisorLocale,
        cache: cacheRef.current,
        inFlight: inFlightRef.current,
        signal: controller.signal,
        fetchImpl,
        maxConcurrency,
        onItemResult: (slug, outcome, fromCache) => {
          if (controller.signal.aborted) return;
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
          } else if (outcome.kind === 'skip_pct') {
            setRuntimeSkippedPct((count) => count + 1);
          } else if (outcome.kind === 'error') {
            setErrors((prev) => {
              const next = copyRecordWithoutProto(prev);
              next[slug] = outcome.message;
              return next;
            });
          }
        },
        onProgress: (done, total) => {
          if (controller.signal.aborted) return;
          setProgress({ done, total });
        },
      });

      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (!batch.aborted) {
        setStatus('done');
      }
    },
    [advisorLocale, fetchImpl, maxConcurrency, stopActiveScan]
  );

  useEffect(() => {
    if (!autoStart || autoStartedRef.current) return;
    autoStartedRef.current = true;
    void runAnalysis(eligible);
  }, [autoStart, eligible, runAnalysis]);

  const orderedResults = useMemo(() => {
    const list: BuyOrWaitResult[] = [];
    for (let i = 0; i < eligible.length; i += 1) {
      const slug = eligible[i]!.item.slug;
      if (Object.hasOwn(results, slug)) {
        list.push(results[slug]!);
      }
    }
    return list;
  }, [eligible, results]);

  const summary = useMemo(
    () => summarizeAdvisorVerdicts(orderedResults),
    [orderedResults]
  );

  const comboHref = useMemo(
    () => buildAdvisorComboHref(orderedResults),
    [orderedResults]
  );

  const comboEligibleCount = useMemo(
    () => collectAdvisorComboSlugs(orderedResults).length,
    [orderedResults]
  );

  const syncCandidateCount = useMemo(() => {
    let count = 0;
    for (let i = 0; i < eligible.length; i += 1) {
      const entry = eligible[i]!;
      const advice = Object.hasOwn(results, entry.item.slug)
        ? results[entry.item.slug]
        : undefined;
      if (isAdvisorTargetSyncEligible(entry, advice, { requireChange: true })) {
        count += 1;
      }
    }
    return count;
  }, [eligible, results]);

  const errorCount = useMemo(() => Object.keys(errors).length, [errors]);
  const totalSkippedPct = skippedPct + runtimeSkippedPct;

  const visibleEntries = useMemo(() => {
    return eligible.filter((entry) => {
      const slug = entry.item.slug;
      const advice = Object.hasOwn(results, slug) ? results[slug] : undefined;
      const hasError = Object.hasOwn(errors, slug);
      if (activeBucket === 'all') {
        return Boolean(advice) || hasError || status === 'running';
      }
      return advice?.verdict === activeBucket;
    });
  }, [activeBucket, eligible, errors, results, status]);

  const handleBulkSyncTargets = useCallback(() => {
    const syncOutcome = syncAdvisorTargets(eligible, results);
    if (syncOutcome.syncedCount > 0) {
      setSyncedSlugs((prev) => {
        const next = copyRecordWithoutProto(prev);
        for (let i = 0; i < syncOutcome.syncedSlugs.length; i += 1) {
          next[syncOutcome.syncedSlugs[i]!] = true;
        }
        return next;
      });
      setLastSyncCount(syncOutcome.syncedCount);
      onItemsSynced?.(syncOutcome.latestItems);
    }
  }, [eligible, onItemsSynced, results]);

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
      data-testid="watchlist-ai-advisor"
      className="mb-[24px] w-full max-w-full min-w-0 rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface p-[16px] shadow-xs sm:p-[24px]"
    >
      {/* Header & primary action bar */}
      <div className="flex flex-col gap-[16px] lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1">
          <span className="rate-eyebrow mb-[8px]">{copy.eyebrow}</span>
          <h2
            id={headingId}
            className="mt-[0px]! mb-[6px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary! sm:text-[22px]!"
          >
            {copy.title}
          </h2>
          <p className="mb-[0px]! max-w-[720px] text-[13px]! leading-[1.55]! text-fg-secondary!">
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
              data-testid="ai-advisor-cancel-btn"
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
              data-testid="ai-advisor-analyze-btn"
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
              disabled={syncCandidateCount === 0}
              onClick={handleBulkSyncTargets}
              data-testid="ai-advisor-bulk-sync-btn"
              className="min-h-[44px] motion-reduce:transition-none"
            >
              {syncCandidateCount > 0
                ? copy.bulkSyncBtn(syncCandidateCount)
                : copy.bulkSyncDisabledBtn}
            </Button>
          )}

          {comboHref && (
            <Button
              variant="primary"
              size="sm"
              wrap
              asChild
              className="min-h-[44px] motion-reduce:transition-none"
            >
              <IntentLink href={comboHref} data-testid="ai-advisor-combo-link">
                {copy.comboOptimizerCta(comboEligibleCount)}
              </IntentLink>
            </Button>
          )}
        </div>
      </div>

      {/* Skipped notice */}
      {(skippedNonRetail > 0 || totalSkippedPct > 0) && (
        <div
          className="mt-[12px] text-[13px] text-fg-secondary"
          data-testid="ai-advisor-skipped-notice"
        >
          {copy.skippedNotice(skippedNonRetail, totalSkippedPct)}
        </div>
      )}

      {/* Progress bar */}
      {status === 'running' && (
        <div className="mt-[16px]" data-testid="ai-advisor-progress">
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
            className="h-[8px] w-full overflow-hidden rounded-[999px] bg-elevated"
          >
            <div
              className="h-full rounded-[999px] bg-brand transition-all duration-200 motion-reduce:transition-none"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        </div>
      )}

      {/* Bulk sync status message */}
      {lastSyncCount !== null && lastSyncCount > 0 && (
        <div
          role="status"
          data-testid="ai-advisor-sync-status"
          className="mt-[12px] flex items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-good-fg/25 bg-status-good-bg px-[12px] py-[10px] text-[13px] font-medium text-status-good-fg"
        >
          <CatalogUiIcon
            name="checkCircle"
            aria-hidden="true"
            className="shrink-0"
          />
          <span>{copy.bulkSyncDone(lastSyncCount)}</span>
        </div>
      )}

      {/* Partial error summary */}
      {errorCount > 0 && (
        <div
          role="status"
          data-testid="ai-advisor-error-summary"
          className="mt-[12px] flex items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/25 bg-status-warn-bg px-[12px] py-[10px] text-[13px] font-medium text-status-warn-fg"
        >
          <CatalogUiIcon
            name="exclamationTriangle"
            aria-hidden="true"
            className="shrink-0"
          />
          <span>{copy.partialErrorNotice(errorCount)}</span>
        </div>
      )}

      {/* No eligible items */}
      {eligible.length === 0 && (
        <div
          className="mt-[16px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]"
          data-testid="ai-advisor-no-eligible"
        >
          <div className="text-[14px] font-semibold text-fg-primary">
            {copy.noEligibleTitle}
          </div>
          <p className="mt-[4px]! mb-[0px]! text-[13px]! text-fg-secondary!">
            {copy.noEligibleBody}
          </p>
        </div>
      )}

      {/* Summary verdict counts */}
      {summary.total > 0 && (
        <div
          role="region"
          aria-label={copy.summaryGroupLabel}
          data-testid="ai-advisor-summary"
          className="mt-[16px] grid grid-cols-2 gap-[8px] sm:grid-cols-4 sm:gap-[12px]"
        >
          {ADVISOR_VERDICT_ORDER.map((verdict) => {
            const count = summary[verdict];
            const isSelected = activeBucket === verdict;
            const accentClass =
              verdict === 'buy_now'
                ? 'text-ink-success'
                : verdict === 'good_price'
                  ? 'text-ink-info'
                  : verdict === 'wait_for_drop'
                    ? 'text-ink-warning'
                    : 'text-ink-danger';
            return (
              <button
                key={verdict}
                type="button"
                aria-pressed={isSelected}
                onClick={() =>
                  setActiveBucket((prev) =>
                    prev === verdict ? 'all' : verdict
                  )
                }
                data-testid={`ai-advisor-summary-${verdict}`}
                className={cn(
                  'flex min-h-[44px] w-full min-w-0 flex-col items-start justify-between gap-[4px] rounded-[10px] border-[1px] border-solid p-[12px] text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none',
                  isSelected
                    ? 'border-ink-primary bg-brand-bg'
                    : 'border-border-subtle bg-elevated hover:border-border-strong'
                )}
              >
                <span className="text-[12px] leading-[1.3] font-medium text-fg-secondary">
                  {copy.verdictLabels[verdict]}
                </span>
                <span
                  className={cn(
                    'text-[22px] leading-none font-bold tabular-nums',
                    accentClass
                  )}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Bucket filter pills */}
      {summary.total > 0 && (
        <div
          role="group"
          aria-label={copy.filterGroupLabel}
          className="mt-[12px] flex flex-wrap items-center gap-[8px]"
        >
          <Button
            type="button"
            variant={activeBucket === 'all' ? 'primary' : 'outline'}
            size="sm"
            aria-pressed={activeBucket === 'all'}
            onClick={() => setActiveBucket('all')}
            data-testid="ai-advisor-filter-all"
            className="min-h-[44px] motion-reduce:transition-none"
          >
            {copy.filterAllLabel(summary.total + errorCount)}
          </Button>
          {ADVISOR_VERDICT_ORDER.map((verdict) => (
            <Button
              key={verdict}
              type="button"
              variant={activeBucket === verdict ? 'primary' : 'outline'}
              size="sm"
              aria-pressed={activeBucket === verdict}
              onClick={() => setActiveBucket(verdict)}
              data-testid={`ai-advisor-filter-${verdict}`}
              className="min-h-[44px] motion-reduce:transition-none"
            >
              {copy.verdictLabels[verdict]} ({summary[verdict]})
            </Button>
          ))}
        </div>
      )}

      {/* Per-item recommendations grid */}
      {(summary.total > 0 || errorCount > 0 || status === 'running') && (
        <div className="mt-[16px]" data-testid="ai-advisor-results">
          {visibleEntries.length === 0 ? (
            <div className="rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px] text-center text-[13px] text-fg-secondary">
              {copy.emptyBucketText}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-[12px] lg:grid-cols-2">
              {visibleEntries.map((entry) => {
                const slug = entry.item.slug;
                const advice = Object.hasOwn(results, slug)
                  ? results[slug]
                  : undefined;
                const errorMsg = Object.hasOwn(errors, slug)
                  ? errors[slug]
                  : undefined;
                const fromCache = Boolean(
                  Object.hasOwn(cachedSlugs, slug) && cachedSlugs[slug]
                );
                const isSynced = Boolean(
                  Object.hasOwn(syncedSlugs, slug) && syncedSlugs[slug]
                );

                if (errorMsg) {
                  return (
                    <Card
                      key={slug}
                      tone="elevated"
                      className="flex min-w-0 flex-col gap-[10px] border-status-warn-fg/25 p-[16px]"
                      data-testid={`ai-advisor-item-${slug}`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-[8px]">
                        <div className="min-w-0 flex-1">
                          <Badge variant="warning" className="mb-[6px]">
                            {copy.errorItemBadge}
                          </Badge>
                          <div className="break-words text-[15px] leading-[1.35] font-bold text-fg-primary">
                            {entry.displayName}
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
                          data-testid={`ai-advisor-retry-${slug}`}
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
                      tone="elevated"
                      className="flex min-w-0 flex-col gap-[8px] p-[16px]"
                      data-testid={`ai-advisor-item-${slug}`}
                    >
                      <div className="break-words text-[15px] font-semibold text-fg-primary">
                        {entry.displayName}
                      </div>
                      <div className="text-[13px] text-fg-secondary">
                        {copy.pendingLabel}
                      </div>
                    </Card>
                  );
                }

                const deltaText = formatDeltaVsPriorFloor(
                  advice.signals.deltaVsPriorFloorPct,
                  advisorLocale
                );
                const priorFloor = advice.signals.priorFloorPriceVnd;
                const canSync = isAdvisorTargetSyncEligible(entry, advice, {
                  requireChange: true,
                });
                const alreadyMatchesTarget =
                  !canSync &&
                  isAdvisorTargetSyncEligible(entry, advice, {
                    requireChange: false,
                  });
                const confidenceText = copy.confidenceChipLabel(
                  Math.round(advice.confidence),
                  copy.confidenceBandLabels[advice.confidenceBand]
                );

                return (
                  <Card
                    key={slug}
                    tone="elevated"
                    className="flex min-w-0 flex-col gap-[12px] p-[16px]"
                    data-testid={`ai-advisor-item-${slug}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-[8px]">
                      <div className="min-w-0 flex-1">
                        <div className="mb-[6px] flex flex-wrap items-center gap-[6px]">
                          <Badge
                            variant={VERDICT_BADGE_VARIANT[advice.verdict]}
                            className="whitespace-normal text-left"
                          >
                            {copy.verdictLabels[advice.verdict]}
                          </Badge>
                          <Badge
                            variant={
                              CONFIDENCE_BADGE_VARIANT[advice.confidenceBand]
                            }
                            data-testid={`ai-advisor-confidence-${slug}`}
                            className="whitespace-normal text-left tabular-nums"
                          >
                            {confidenceText}
                          </Badge>
                          {advice.insufficientData && (
                            <Badge variant="secondary">
                              {copy.insufficientDataBadge}
                            </Badge>
                          )}
                          {fromCache && (
                            <Badge variant="outline">{copy.cachedBadge}</Badge>
                          )}
                          {isSynced && (
                            <Badge variant="success">
                              {copy.targetSyncedChip}
                            </Badge>
                          )}
                          {!isSynced && alreadyMatchesTarget && (
                            <Badge variant="outline">
                              {copy.targetAlreadyLowerChip}
                            </Badge>
                          )}
                        </div>
                        <IntentLink
                          href={entry.detailHref}
                          data-slot="link"
                          className="inline-block break-words text-[15px] leading-[1.35] font-bold text-fg-primary no-underline transition-colors hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
                        >
                          {entry.displayName}
                        </IntentLink>
                        <div className="mt-[2px] text-[12px] text-fg-secondary">
                          {copy.verdictHints[advice.verdict]}
                        </div>
                      </div>
                    </div>

                    {/* Price & prior floor delta grid */}
                    <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-3">
                      <div className="rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[8px]">
                        <div className="text-[12px] text-fg-secondary">
                          {copy.currentPriceLabel}
                        </div>
                        <div className="text-[14px] font-bold text-fg-primary tabular-nums">
                          {entry.currentMinPrice > 0
                            ? formatPriceVnd(
                                entry.currentMinPrice,
                                formatLocale
                              )
                            : '-'}
                        </div>
                      </div>
                      <div className="rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[8px]">
                        <div className="text-[12px] text-fg-secondary">
                          {copy.suggestedTargetLabel}
                        </div>
                        <div className="text-[14px] font-bold text-ink-primary tabular-nums">
                          {advice.suggestedTargetPriceVnd
                            ? formatPriceVnd(
                                advice.suggestedTargetPriceVnd,
                                formatLocale
                              )
                            : '-'}
                        </div>
                      </div>
                      <div className="rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[8px]">
                        <div className="text-[12px] text-fg-secondary">
                          {copy.savedTargetLabel}
                        </div>
                        <div className="text-[14px] font-semibold text-fg-primary tabular-nums">
                          {entry.item.targetPrice > 0
                            ? formatPriceVnd(
                                entry.item.targetPrice,
                                formatLocale
                              )
                            : '-'}
                        </div>
                      </div>
                    </div>

                    {/* Delta vs priorFloorPriceVnd */}
                    <div
                      className="text-[13px] text-fg-secondary"
                      data-testid={`ai-advisor-delta-${slug}`}
                    >
                      {deltaText && priorFloor !== null && priorFloor > 0 ? (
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

                    {/* First reason bullet */}
                    {advice.reasons.length > 0 && (
                      <div className="text-[12px] leading-[1.5] text-fg-secondary">
                        {advice.reasons[0]}
                      </div>
                    )}

                    <div className="mt-auto flex flex-wrap items-center justify-end gap-[8px]">
                      <Button
                        variant="outline"
                        size="sm"
                        asChild
                        className="min-h-[44px] motion-reduce:transition-none"
                      >
                        <IntentLink href={entry.detailHref}>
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
