'use client';

import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ContentText from '@/components/elementary/ContentText';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import { IntentLink } from '@/components/elementary/IntentLink';
import StarRating from '@/components/elementary/StarRating';
import ThumbImage from '@/components/elementary/ThumbImage';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  formatListingPrice,
  formatNumber,
  formatPercent,
} from '@/lib/locale-format';
import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
  ShoppingIntentMatchItem,
  ShoppingIntentMatchPayload,
  ShoppingIntentParsePayload,
  ShoppingIntentSummaryChip,
} from '@/lib/shopping-intent-types';
import {
  MAX_SHOPPING_INTENT_QUERY_LENGTH,
  getSavedShoppingIntents,
  hasActiveShoppingIntentCriteria,
  removeShoppingIntent,
  saveShoppingIntent,
  subscribeShoppingIntents,
} from './shopping-intent-store';
import { syncWatchlistAlertToCloudIfSignedIn } from './watchlist-cloud-sync';
import {
  computeWatchlistTargetPrice,
  getWatchlist,
  subscribeWatchlist,
  upsertWatchlistItem,
} from './watchlist-store';

export interface ShoppingIntentPanelProps {
  readonly locale?: string;
  readonly initialQuery?: string;
  readonly initialMatchedQuery?: string;
  readonly initialSavedIntents?: readonly SavedShoppingIntent[];
  readonly initialCriteria?: ShoppingIntentCriteria | null;
  readonly initialSummaryChips?: readonly ShoppingIntentSummaryChip[];
  readonly initialMatchResult?: ShoppingIntentMatchPayload | null;
  readonly initialWatchedSlugs?: readonly string[];
}

type IntentErrorKind = 'none' | 'invalid' | 'rate_limit' | 'generic';

const BUDGET_STEP_VND = 5_000_000;
const MIN_STEP_BUDGET_VND = 2_000_000;
const DEFAULT_PRESET_BUDGET_VND = 20_000_000;
const MATCH_RESULT_LIMIT = 6;

const VIETNAMESE_PLATFORM_TOKENS: ReadonlySet<string> = new Set([
  'cellphones',
  'dienmayxanh',
  'fptshop',
  'hoanghamobile',
  'nguyenkim',
  'phongvu',
  'thegioididong',
  'tiki',
]);

function sanitizeExternalOfferUrl(
  raw: string | null | undefined
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeInternalProductHref(
  rawHref: string | null | undefined,
  categorySlug: string,
  slug: string
): string {
  if (typeof rawHref === 'string') {
    const trimmed = rawHref.trim();
    if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
      return trimmed;
    }
  }
  return `/${encodeURIComponent(categorySlug)}/${encodeURIComponent(slug)}`;
}

function formatPlatformLabel(platform: string): string {
  const clean = platform.trim().toLowerCase();
  switch (clean) {
    case 'shopee':
      return 'Shopee';
    case 'lazada':
      return 'Lazada';
    case 'tiki':
      return 'Tiki';
    case 'tiktok':
    case 'tiktok_shop':
      return 'TikTok Shop';
    case 'cellphones':
      return 'CellphoneS';
    case 'fptshop':
      return 'FPT Shop';
    case 'thegioididong':
      return 'The Gioi Di Dong';
    case 'dienmayxanh':
      return 'Dien May Xanh';
    case 'hoanghamobile':
      return 'Hoang Ha Mobile';
    case 'phongvu':
      return 'Phong Vu';
    case 'gearvn':
      return 'GearVN';
    case 'hacom':
      return 'HACOM';
    default:
      return platform.trim().toUpperCase();
  }
}

function cycleRamRequirement(current: number | null): number | null {
  if (current === null) return 16;
  if (current < 16) return 16;
  if (current === 16) return 32;
  if (current === 32) return 64;
  return null;
}

function cycleStorageRequirement(current: number | null): number | null {
  if (current === null) return 256;
  if (current < 256) return 256;
  if (current === 256) return 512;
  if (current === 512) return 1024;
  return null;
}

function formatStorageToggleValue(gb: number): string {
  if (gb >= 1024 && gb % 1024 === 0) {
    return `${gb / 1024}TB`;
  }
  return `${gb}GB`;
}

export function adjustShoppingIntentBudget(
  criteria: ShoppingIntentCriteria,
  deltaVnd: number
): ShoppingIntentCriteria {
  if (criteria.maxPriceVnd === null) {
    const nextMax = DEFAULT_PRESET_BUDGET_VND;
    const nextMin =
      criteria.minPriceVnd !== null && criteria.minPriceVnd > nextMax
        ? null
        : criteria.minPriceVnd;
    return {
      ...criteria,
      minPriceVnd: nextMin,
      maxPriceVnd: nextMax,
    };
  }
  const nextMax = Math.max(
    MIN_STEP_BUDGET_VND,
    Math.min(MAX_VALID_VND_PRICE, criteria.maxPriceVnd + deltaVnd)
  );
  const nextMin =
    criteria.minPriceVnd !== null && criteria.minPriceVnd > nextMax
      ? null
      : criteria.minPriceVnd;
  return {
    ...criteria,
    minPriceVnd: nextMin,
    maxPriceVnd: nextMax,
  };
}

export function removeChipFromShoppingIntentCriteria(
  criteria: ShoppingIntentCriteria,
  chip: ShoppingIntentSummaryChip
): ShoppingIntentCriteria {
  switch (chip.kind) {
    case 'category':
      return { ...criteria, categorySlug: null };
    case 'budget':
      return { ...criteria, minPriceVnd: null, maxPriceVnd: null };
    case 'ram':
      return { ...criteria, minRamGb: null };
    case 'storage':
      return { ...criteria, minStorageGb: null };
    case 'trusted':
      return { ...criteria, trustedMerchantsOnly: false };
    case 'deal':
      return { ...criteria, genuineDealsOnly: false };
    case 'rating':
      return { ...criteria, minStars5: null };
    case 'brand': {
      const target = chip.key.startsWith('brand:')
        ? chip.key.slice('brand:'.length).toLowerCase()
        : chip.label.toLowerCase();
      return {
        ...criteria,
        brands: criteria.brands.filter((b) => b.toLowerCase() !== target),
      };
    }
    case 'keyword': {
      const target = chip.key.startsWith('keyword:')
        ? chip.key.slice('keyword:'.length).toLowerCase()
        : chip.label.replace(/^"|"$/g, '').toLowerCase();
      return {
        ...criteria,
        keywords: criteria.keywords.filter((kw) => kw.toLowerCase() !== target),
      };
    }
    default:
      return criteria;
  }
}

function normalizeResolvedLocale(raw: string | undefined): 'vi' | 'en' | 'cs' {
  const clean = (raw ?? '').trim().toLowerCase();
  if (clean.startsWith('en')) return 'en';
  if (clean.startsWith('cs')) return 'cs';
  return 'vi';
}

function normalizeGoalQueryText(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SHOPPING_INTENT_QUERY_LENGTH);
}

export default function ShoppingIntentPanel({
  locale: localeProp,
  initialQuery = '',
  initialMatchedQuery,
  initialSavedIntents,
  initialCriteria = null,
  initialSummaryChips,
  initialMatchResult = null,
  initialWatchedSlugs,
}: ShoppingIntentPanelProps) {
  const intlLocale = useLocale();
  const resolvedLocale = normalizeResolvedLocale(localeProp ?? intlLocale);
  const t = useTranslations('watchlist');
  const sectionId = useId();

  const [query, setQuery] = useState<string>(initialQuery);
  const [matchedQuery, setMatchedQuery] = useState<string>(() =>
    normalizeGoalQueryText(initialMatchedQuery ?? initialQuery)
  );
  const [activeCriteria, setActiveCriteria] =
    useState<ShoppingIntentCriteria | null>(
      initialCriteria ?? initialMatchResult?.criteria ?? null
    );
  const [summaryChips, setSummaryChips] = useState<
    readonly ShoppingIntentSummaryChip[]
  >(initialSummaryChips ?? initialMatchResult?.summaryChips ?? []);
  const [matchResult, setMatchResult] =
    useState<ShoppingIntentMatchPayload | null>(initialMatchResult);
  const [savedIntents, setSavedIntents] = useState<
    readonly SavedShoppingIntent[]
  >(initialSavedIntents ?? []);
  const [watchedSlugs, setWatchedSlugs] = useState<ReadonlySet<string>>(
    () => new Set((initialWatchedSlugs ?? []).map((s) => s.toLowerCase()))
  );
  const [isMatching, setIsMatching] = useState<boolean>(false);
  const [errorKind, setErrorKind] = useState<IntentErrorKind>('none');
  const [savedFeedback, setSavedFeedback] = useState<boolean>(false);
  const [criteriaModifiedFromQuery, setCriteriaModifiedFromQuery] =
    useState<boolean>(false);

  const abortRef = useRef<AbortController | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (initialSavedIntents !== undefined) return;
    setSavedIntents(getSavedShoppingIntents());
    return subscribeShoppingIntents(() => {
      setSavedIntents(getSavedShoppingIntents());
    });
  }, [initialSavedIntents]);

  useEffect(() => {
    if (initialWatchedSlugs !== undefined) return;
    const syncWatched = () => {
      setWatchedSlugs(
        new Set(getWatchlist().map((item) => item.slug.toLowerCase()))
      );
    };
    syncWatched();
    return subscribeWatchlist(syncWatched);
  }, [initialWatchedSlugs]);

  const examplePresets = useMemo(
    () => [t('intentExample1'), t('intentExample2'), t('intentExample3')],
    [t]
  );

  const executeMatchRequest = useCallback(
    async (
      criteriaToMatch: ShoppingIntentCriteria,
      controller: AbortController
    ) => {
      const response = await fetch('/api/v1/rate/watchlist/intent-match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          criteria: criteriaToMatch,
          locale: resolvedLocale,
          limit: MATCH_RESULT_LIMIT,
        }),
        redirect: 'error',
        signal: controller.signal,
      });

      if (controller.signal.aborted) {
        cancelUnreadResponseBody(response);
        return;
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.toLowerCase().includes('application/json')) {
        cancelUnreadResponseBody(response);
        setErrorKind(
          response.status === 429
            ? 'rate_limit'
            : response.status === 400 || response.status === 413
              ? 'invalid'
              : 'generic'
        );
        return;
      }

      const json = (await response.json()) as {
        readonly ok?: boolean;
        readonly data?: ShoppingIntentMatchPayload;
      };
      if (controller.signal.aborted) return;

      if (!response.ok || json?.ok !== true || !json.data) {
        setErrorKind(
          response.status === 429
            ? 'rate_limit'
            : response.status === 400 || response.status === 413
              ? 'invalid'
              : 'generic'
        );
        return;
      }

      setActiveCriteria(json.data.criteria);
      setSummaryChips(json.data.summaryChips);
      setMatchResult(json.data);
      setErrorKind('none');
    },
    [resolvedLocale]
  );

  const runMatchForCriteria = useCallback(
    async (
      nextCriteria: ShoppingIntentCriteria,
      options?: { readonly fromSaved?: boolean }
    ) => {
      abortRef.current?.abort();
      setSavedFeedback(false);
      setCriteriaModifiedFromQuery(!options?.fromSaved);

      if (!hasActiveShoppingIntentCriteria(nextCriteria)) {
        setActiveCriteria(null);
        setSummaryChips([]);
        setMatchResult(null);
        setMatchedQuery('');
        setIsMatching(false);
        setErrorKind('none');
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      setActiveCriteria(nextCriteria);
      setSummaryChips([]);
      setMatchResult(null);
      setIsMatching(true);
      setErrorKind('none');

      try {
        await executeMatchRequest(nextCriteria, controller);
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return;
        }
        setErrorKind('generic');
      } finally {
        if (abortRef.current === controller) {
          setIsMatching(false);
        }
      }
    },
    [executeMatchRequest]
  );

  const runParseAndMatch = useCallback(
    async (rawGoal: string) => {
      const trimmed = rawGoal
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, MAX_SHOPPING_INTENT_QUERY_LENGTH);
      if (!trimmed) {
        setErrorKind('invalid');
        return;
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setSavedFeedback(false);
      setCriteriaModifiedFromQuery(false);
      setSummaryChips([]);
      setMatchResult(null);
      setIsMatching(true);
      setErrorKind('none');

      try {
        const parseRes = await fetch('/api/v1/rate/watchlist/intent-parse', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query: trimmed,
            locale: resolvedLocale,
          }),
          redirect: 'error',
          signal: controller.signal,
        });

        if (controller.signal.aborted) {
          cancelUnreadResponseBody(parseRes);
          return;
        }

        const contentType = parseRes.headers.get('content-type') ?? '';
        if (!contentType.toLowerCase().includes('application/json')) {
          cancelUnreadResponseBody(parseRes);
          setErrorKind(
            parseRes.status === 429
              ? 'rate_limit'
              : parseRes.status === 400 || parseRes.status === 413
                ? 'invalid'
                : 'generic'
          );
          return;
        }

        const parsedJson = (await parseRes.json()) as {
          readonly ok?: boolean;
          readonly data?: ShoppingIntentParsePayload;
        };
        if (controller.signal.aborted) return;

        if (!parseRes.ok || parsedJson?.ok !== true || !parsedJson.data) {
          setErrorKind(
            parseRes.status === 429
              ? 'rate_limit'
              : parseRes.status === 400 || parseRes.status === 413
                ? 'invalid'
                : 'generic'
          );
          return;
        }

        const nextCriteria = parsedJson.data.criteria;
        if (!hasActiveShoppingIntentCriteria(nextCriteria)) {
          setActiveCriteria(null);
          setSummaryChips([]);
          setMatchResult(null);
          setMatchedQuery('');
          setErrorKind('invalid');
          return;
        }

        setMatchedQuery(trimmed);
        setActiveCriteria(nextCriteria);
        setSummaryChips(parsedJson.data.summaryChips);

        await executeMatchRequest(nextCriteria, controller);
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          return;
        }
        setErrorKind('generic');
      } finally {
        if (abortRef.current === controller) {
          setIsMatching(false);
        }
      }
    },
    [executeMatchRequest, resolvedLocale]
  );

  const handleSubmitForm = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void runParseAndMatch(query);
  };

  const handleSelectExample = (preset: string) => {
    setQuery(preset);
    void runParseAndMatch(preset);
  };

  const handleClearAll = () => {
    abortRef.current?.abort();
    setQuery('');
    setMatchedQuery('');
    setActiveCriteria(null);
    setSummaryChips([]);
    setMatchResult(null);
    setIsMatching(false);
    setErrorKind('none');
    setSavedFeedback(false);
    setCriteriaModifiedFromQuery(false);
  };

  const normalizedDraftQuery = normalizeGoalQueryText(query);
  const hasUnparsedQueryDraft = normalizedDraftQuery !== matchedQuery;

  const handleSaveIntent = () => {
    if (
      isMatching ||
      hasUnparsedQueryDraft ||
      errorKind !== 'none' ||
      matchResult === null ||
      !activeCriteria ||
      !hasActiveShoppingIntentCriteria(activeCriteria)
    ) {
      return;
    }
    const fallbackLabel = summaryChips.map((chip) => chip.label).join(', ');
    const preferredLabel =
      criteriaModifiedFromQuery && fallbackLabel
        ? fallbackLabel
        : matchedQuery || fallbackLabel;
    const effectiveQuery = preferredLabel.slice(
      0,
      MAX_SHOPPING_INTENT_QUERY_LENGTH
    );
    if (!effectiveQuery) return;

    const writeResult = saveShoppingIntent({
      query: effectiveQuery,
      criteria: activeCriteria,
    });
    setSavedIntents(writeResult.items);
    if (!writeResult.persisted) {
      setSavedFeedback(false);
      setErrorKind('generic');
      return;
    }

    if (criteriaModifiedFromQuery) {
      setQuery(effectiveQuery);
      setMatchedQuery(normalizeGoalQueryText(effectiveQuery));
      setCriteriaModifiedFromQuery(false);
    }

    setErrorKind('none');
    setSavedFeedback(true);
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setSavedFeedback(false);
    }, 2500);
  };

  const handleRefreshSaved = (item: SavedShoppingIntent) => {
    setQuery(item.query);
    setMatchedQuery(normalizeGoalQueryText(item.query));
    void runMatchForCriteria(item.criteria, { fromSaved: true });
  };

  const handleRemoveSaved = (id: string) => {
    const writeResult = removeShoppingIntent(id);
    setSavedIntents(writeResult.items);
    if (!writeResult.persisted) {
      setErrorKind('generic');
    }
  };

  const handlePinMatchToWatchlist = (match: ShoppingIntentMatchItem) => {
    const normalizedSlug = match.slug.trim().toLowerCase();
    if (!normalizedSlug) return;
    if (
      watchedSlugs.has(normalizedSlug) ||
      getWatchlist().some(
        (entry) => entry.slug.trim().toLowerCase() === normalizedSlug
      )
    ) {
      return;
    }
    const targetPrice = computeWatchlistTargetPrice(
      match.lowestVerifiedPriceVnd,
      5,
      match.currency
    );
    upsertWatchlistItem({
      slug: match.slug,
      name: match.displayName || match.name,
      brand: match.brand,
      categoryPath: `/${match.categorySlug}`,
      thumbnail: match.imageUrl,
      priceWhenAdded: match.lowestVerifiedPriceVnd,
      targetPrice,
      currency: match.currency,
      addedAt: new Date().toISOString(),
      ...(match.buyerStars5 !== null ? { buyerRating: match.buyerStars5 } : {}),
      ...(match.reviewCount !== null ? { reviewCount: match.reviewCount } : {}),
      ...(match.expertStars5 !== null
        ? { expertScore10: Math.round(match.expertStars5 * 2 * 100) / 100 }
        : {}),
    });
    const persistedWatchlist = getWatchlist();
    const didPersist = persistedWatchlist.some(
      (entry) => entry.slug.trim().toLowerCase() === normalizedSlug
    );
    if (!didPersist) {
      setErrorKind('generic');
      return;
    }
    setWatchedSlugs(
      new Set(persistedWatchlist.map((entry) => entry.slug.toLowerCase()))
    );
    void syncWatchlistAlertToCloudIfSignedIn({
      slug: match.slug,
      targetPrice,
      fallbackBasePrice: match.lowestVerifiedPriceVnd,
      currency: match.currency,
      categoryPath: `/${match.categorySlug}`,
      locale: resolvedLocale,
    });
  };

  const hasActiveFilters =
    activeCriteria !== null && hasActiveShoppingIntentCriteria(activeCriteria);
  const canSaveActiveIntent =
    hasActiveFilters &&
    !isMatching &&
    !hasUnparsedQueryDraft &&
    errorKind === 'none' &&
    matchResult !== null;

  return (
    <section
      aria-labelledby={`${sectionId}-title`}
      aria-busy={isMatching}
      data-testid="watchlist-shopping-intent"
      className="rate-scoreboard-dark rate-surface-dark mb-[24px] min-h-[540px] p-[16px] sm:min-h-[450px] md:p-[24px] lg:min-h-[410px]"
    >
      {/* Header */}
      <div className="mb-[16px] flex flex-col items-start justify-between gap-[16px] lg:flex-row lg:items-center">
        <div>
          <span className="rate-eyebrow mb-[8px]">{t('intentEyebrow')}</span>
          <h2
            id={`${sectionId}-title`}
            className="mt-[0px]! mb-[4px]! text-[22px]! leading-[1.3]! font-bold! text-fg-primary!"
          >
            {t('intentTitle')}
          </h2>
          <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('intentSubtitle')}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap gap-[8px]">
          {hasActiveFilters && (
            <>
              <Button
                type="button"
                variant="outline-primary"
                size="sm"
                wrap
                disabled={!canSaveActiveIntent}
                onClick={handleSaveIntent}
                data-testid="shopping-intent-save-btn"
              >
                <CatalogUiIcon name="bell" aria-hidden="true" />
                {t('intentSaveBtn')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                onClick={handleClearAll}
                data-testid="shopping-intent-clear-btn"
              >
                {t('intentClearBtn')}
              </Button>
            </>
          )}
        </div>
      </div>

      {/* Natural-Language Goal Form + Presets */}
      <div className="mb-[16px] rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]">
        <form
          onSubmit={handleSubmitForm}
          className="flex flex-col gap-[8px] sm:flex-row sm:items-end"
        >
          <div className="min-w-0 flex-1">
            <label
              htmlFor={`${sectionId}-goal-input`}
              className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
            >
              {t('intentInputLabel')}
            </label>
            <Input
              id={`${sectionId}-goal-input`}
              type="text"
              maxLength={MAX_SHOPPING_INTENT_QUERY_LENGTH}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('intentInputPlaceholder')}
              data-testid="shopping-intent-input"
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            size="default"
            wrap
            disabled={isMatching || query.trim().length === 0}
            className="w-full shrink-0 sm:w-auto"
            data-testid="shopping-intent-submit-btn"
          >
            <CatalogUiIcon name="search" aria-hidden="true" />
            {isMatching ? t('intentMatchingBtn') : t('intentMatchBtn')}
          </Button>
        </form>

        {savedFeedback && (
          <div
            role="status"
            className="mt-[8px] flex items-center gap-[6px] text-[13px] font-medium text-ink-success"
            data-testid="shopping-intent-saved-feedback"
          >
            <CatalogUiIcon name="checkCircle" aria-hidden="true" />
            {t('intentSavedFeedback')}
          </div>
        )}

        {/* 3 Clickable Example Presets */}
        <div className="mt-[12px]">
          <div className="mb-[6px] text-[12px] font-medium text-fg-secondary">
            {t('intentExamplesLabel')}
          </div>
          <div
            className="flex flex-wrap gap-[8px]"
            data-testid="shopping-intent-presets"
          >
            {examplePresets.map((preset, index) => (
              <Button
                key={index}
                type="button"
                variant="outline"
                size="sm"
                wrap
                onClick={() => handleSelectExample(preset)}
                className="text-left"
                data-testid={`shopping-intent-preset-${index}`}
              >
                {preset}
              </Button>
            ))}
          </div>
        </div>
      </div>

      {/* Parsed Criteria Chips & Quick Toggle Adjustments */}
      {activeCriteria && hasActiveFilters && (
        <div
          className="mb-[16px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]"
          data-testid="shopping-intent-criteria-bar"
        >
          <div className="mb-[8px] text-[13px] font-semibold text-fg-primary">
            {t('intentCriteriaLabel')}
          </div>

          {summaryChips.length > 0 && (
            <div
              className="mb-[12px] flex flex-wrap gap-[8px]"
              data-testid="shopping-intent-chips"
            >
              {summaryChips.map((chip) => (
                <Badge
                  key={chip.key}
                  variant="brand"
                  className="inline-flex items-center gap-[6px] py-[4px] pr-[6px] pl-[10px]"
                >
                  <span>{chip.label}</span>
                  <button
                    type="button"
                    onClick={() =>
                      void runMatchForCriteria(
                        removeChipFromShoppingIntentCriteria(
                          activeCriteria,
                          chip
                        )
                      )
                    }
                    aria-label={t('intentRemoveChipAria', {
                      label: chip.label,
                    })}
                    className="inline-flex h-[20px] w-[20px] items-center justify-center rounded-[4px] bg-[transparent] p-[0px] text-ink-primary hover:bg-brand-bg"
                  >
                    <CatalogUiIcon name="x" size={14} aria-hidden="true" />
                  </button>
                </Badge>
              ))}
            </div>
          )}

          {/* Quick Adjustment Toggles */}
          <div
            className="flex flex-wrap gap-[8px]"
            data-testid="shopping-intent-toggles"
          >
            {activeCriteria.maxPriceVnd !== null ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  disabled={activeCriteria.maxPriceVnd <= MIN_STEP_BUDGET_VND}
                  onClick={() =>
                    void runMatchForCriteria(
                      adjustShoppingIntentBudget(
                        activeCriteria,
                        -BUDGET_STEP_VND
                      )
                    )
                  }
                  data-testid="shopping-intent-toggle-budget-down"
                >
                  {t('intentToggleBudgetDown')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={() =>
                    void runMatchForCriteria(
                      adjustShoppingIntentBudget(
                        activeCriteria,
                        BUDGET_STEP_VND
                      )
                    )
                  }
                  data-testid="shopping-intent-toggle-budget-up"
                >
                  {t('intentToggleBudgetUp')}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                onClick={() =>
                  void runMatchForCriteria(
                    adjustShoppingIntentBudget(activeCriteria, 0)
                  )
                }
                data-testid="shopping-intent-toggle-budget-preset"
              >
                {t('intentToggleBudgetSet20M')}
              </Button>
            )}

            <Button
              type="button"
              variant={
                activeCriteria.minRamGb !== null ? 'outline-primary' : 'outline'
              }
              size="sm"
              wrap
              aria-pressed={activeCriteria.minRamGb !== null}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  minRamGb: cycleRamRequirement(activeCriteria.minRamGb),
                })
              }
              data-testid="shopping-intent-toggle-ram"
            >
              {activeCriteria.minRamGb !== null
                ? t('intentToggleRamValue', { gb: activeCriteria.minRamGb })
                : t('intentToggleRamAny')}
            </Button>

            <Button
              type="button"
              variant={
                activeCriteria.minStorageGb !== null
                  ? 'outline-primary'
                  : 'outline'
              }
              size="sm"
              wrap
              aria-pressed={activeCriteria.minStorageGb !== null}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  minStorageGb: cycleStorageRequirement(
                    activeCriteria.minStorageGb
                  ),
                })
              }
              data-testid="shopping-intent-toggle-storage"
            >
              {activeCriteria.minStorageGb !== null
                ? t('intentToggleStorageValue', {
                    label: formatStorageToggleValue(
                      activeCriteria.minStorageGb
                    ),
                  })
                : t('intentToggleStorageAny')}
            </Button>

            <Button
              type="button"
              variant={
                activeCriteria.trustedMerchantsOnly
                  ? 'outline-success'
                  : 'outline'
              }
              size="sm"
              wrap
              aria-pressed={activeCriteria.trustedMerchantsOnly}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  trustedMerchantsOnly: !activeCriteria.trustedMerchantsOnly,
                })
              }
              data-testid="shopping-intent-toggle-trusted"
            >
              <CatalogUiIcon name="shieldCheck" aria-hidden="true" />
              {t('intentToggleTrusted')}
            </Button>

            <Button
              type="button"
              variant={
                activeCriteria.genuineDealsOnly ? 'outline-success' : 'outline'
              }
              size="sm"
              wrap
              aria-pressed={activeCriteria.genuineDealsOnly}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  genuineDealsOnly: !activeCriteria.genuineDealsOnly,
                })
              }
              data-testid="shopping-intent-toggle-genuine-deal"
            >
              <CatalogUiIcon name="graphDownArrow" aria-hidden="true" />
              {t('intentToggleGenuineDeal')}
            </Button>
          </div>
        </div>
      )}

      {/* Saved Shopping Intents List (localStorage, zero PII) */}
      {savedIntents.length > 0 && (
        <div
          className="mb-[16px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px]"
          data-testid="shopping-intent-saved-list"
        >
          <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
            <span className="text-[13px] font-semibold text-fg-primary">
              {t('intentSavedListTitle', { count: savedIntents.length })}
            </span>
            <span className="text-[12px] text-fg-secondary">
              {t('intentSavedLocalHint')}
            </span>
          </div>

          <ul className="m-[0px]! flex list-none flex-col gap-[8px] p-[0px]">
            {savedIntents.map((saved) => (
              <li
                key={saved.id}
                className="flex flex-col justify-between gap-[8px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[12px] sm:flex-row sm:items-center"
                data-testid="shopping-intent-saved-item"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-semibold text-fg-primary">
                    {saved.query}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap gap-[8px]">
                  <Button
                    type="button"
                    variant="outline-primary"
                    size="sm"
                    wrap
                    onClick={() => handleRefreshSaved(saved)}
                    data-testid="shopping-intent-refresh-saved-btn"
                  >
                    {t('intentRefreshSavedBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    wrap
                    aria-label={t('intentRemoveSavedAria', {
                      query: saved.query,
                    })}
                    onClick={() => handleRemoveSaved(saved.id)}
                    data-testid="shopping-intent-remove-saved-btn"
                  >
                    {t('intentRemoveSavedBtn')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Error State */}
      {errorKind !== 'none' && (
        <div
          role="alert"
          className="mb-[16px] flex items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/25 bg-status-bad-bg p-[12px] text-[13px] font-medium text-status-bad-fg"
          data-testid="shopping-intent-error"
        >
          <CatalogUiIcon
            name="exclamationTriangle"
            aria-hidden="true"
            className="shrink-0"
          />
          <span>
            {errorKind === 'rate_limit'
              ? t('intentErrorRateLimit')
              : errorKind === 'invalid'
                ? t('intentErrorInvalid')
                : t('intentErrorGeneric')}
          </span>
        </div>
      )}

      {/* Results / Loading / Empty / Idle */}
      {isMatching && !matchResult ? (
        <div
          className="rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px] text-[13px] text-fg-secondary"
          data-testid="shopping-intent-loading"
        >
          {t('intentLoadingMatches')}
        </div>
      ) : matchResult ? (
        matchResult.matches.length === 0 ? (
          <Card
            tone="elevated"
            className="p-[24px] text-center"
            data-testid="shopping-intent-empty-matches"
          >
            <h3 className="mt-[0px]! mb-[6px]! text-[16px]! leading-[1.4]! font-bold! text-fg-primary!">
              {t('intentEmptyMatchesTitle')}
            </h3>
            <p className="mx-auto! mb-[0px]! max-w-[540px] text-[13px]! leading-[1.5]! text-fg-secondary!">
              {t('intentEmptyMatchesDesc')}
            </p>
          </Card>
        ) : (
          <div
            data-testid="shopping-intent-results"
            className={
              isMatching
                ? 'opacity-60 transition-opacity'
                : 'transition-opacity'
            }
          >
            <div className="mb-[12px] text-[13px] font-semibold text-fg-secondary">
              {t('intentResultsHeader', {
                count: matchResult.count,
                scanned: formatNumber(
                  matchResult.totalCandidatesScanned,
                  resolvedLocale
                ),
              })}
            </div>

            <div className="grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-3">
              {matchResult.matches.map((match) => {
                const isPinned = watchedSlugs.has(match.slug.toLowerCase());
                const safeProductHref = sanitizeInternalProductHref(
                  match.productHref,
                  match.categorySlug,
                  match.slug
                );
                const safeOfferHref = sanitizeExternalOfferUrl(
                  match.bestOffer?.url
                );
                const outboundOffer = safeOfferHref
                  ? buildAffiliateOutboundLink(safeOfferHref, {
                      placement: 'watchlist_deal',
                    })
                  : null;
                const formattedPrice = formatListingPrice(
                  match.lowestVerifiedPriceVnd,
                  match.currency,
                  resolvedLocale,
                  { categorySlug: match.categorySlug }
                );
                const bestPlatformClean =
                  match.bestOffer?.platform.trim().toLowerCase() ?? '';
                const bestPlatformDisplay = match.bestOffer
                  ? formatPlatformLabel(match.bestOffer.platform)
                  : '';

                return (
                  <Card
                    key={match.masterProductId}
                    tone="elevated"
                    className="flex h-full flex-col p-[16px]"
                    data-testid="shopping-intent-match-card"
                  >
                    <div className="mb-[12px] flex items-start gap-[12px]">
                      <ThumbImage
                        src={match.imageUrl}
                        alt={match.displayName || match.name}
                        category={match.categorySlug}
                        className="shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
                        size={64}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="mb-[4px] flex flex-wrap items-center gap-[6px]">
                          <Badge variant="secondary">{match.brand}</Badge>
                          {match.ramGb !== null && (
                            <Badge variant="outline">
                              {`${match.ramGb}GB RAM`}
                            </Badge>
                          )}
                          {match.storageGb !== null && (
                            <Badge variant="outline">
                              {formatStorageToggleValue(match.storageGb)}
                            </Badge>
                          )}
                        </div>
                        <h3 className="mt-[0px]! mb-[4px]! text-[15px]! leading-[1.4]! font-bold! text-fg-primary!">
                          <IntentLink
                            href={safeProductHref}
                            data-slot="link"
                            className="text-fg-primary no-underline hover:text-ink-primary"
                          >
                            <ContentText
                              text={match.displayName || match.name}
                              locale={resolvedLocale}
                            />
                          </IntentLink>
                        </h3>
                        <div className="rate-tabular text-[16px] font-bold text-ink-danger">
                          {formattedPrice}
                        </div>
                      </div>
                    </div>

                    {/* Strictly 5-star Buyer-before-Expert Ratings */}
                    <div
                      className="mb-[12px] flex min-h-[24px] flex-wrap items-center gap-[8px]"
                      data-testid="shopping-intent-match-ratings"
                    >
                      <StarRating
                        value={match.buyerStars5}
                        count={match.reviewCount ?? undefined}
                        size="sm"
                      />
                      <ExpertStarRating
                        score10={
                          match.expertStars5 !== null
                            ? match.expertStars5 * 2
                            : null
                        }
                        size="sm"
                        showEmptyStars
                      />
                    </div>

                    {/* Deal & Merchant Trust Badges */}
                    <div className="mb-[12px] flex flex-wrap gap-[6px]">
                      {match.dealVerdict === 'all_time_low' && (
                        <Badge variant="success">
                          {t('intentBadgeAllTimeLow')}
                        </Badge>
                      )}
                      {match.dealVerdict === 'genuine_deal' && (
                        <Badge variant="success">
                          {t('intentBadgeGenuineDeal')}
                        </Badge>
                      )}
                      {match.savingsVsMedianPct !== null &&
                        match.savingsVsMedianPct > 0 && (
                          <Badge variant="info">
                            {t('intentSavingsBadge', {
                              pct: formatPercent(
                                match.savingsVsMedianPct,
                                resolvedLocale,
                                { digits: 1 }
                              ),
                            })}
                          </Badge>
                        )}
                      {match.bestOffer?.baitPriceWarning ? (
                        <Badge variant="danger">
                          <CatalogUiIcon
                            name="exclamationTriangle"
                            aria-hidden="true"
                          />
                          {t('intentBadgeBaitWarning')}
                        </Badge>
                      ) : (
                        <>
                          {match.bestOffer?.isOfficialMall && (
                            <Badge variant="brand">
                              {t('intentBadgeOfficialMall')}
                            </Badge>
                          )}
                          {match.bestOffer?.verifiedSafe ? (
                            <Badge variant="success">
                              <CatalogUiIcon
                                name="shieldCheck"
                                aria-hidden="true"
                              />
                              {t('intentBadgeVerifiedSafe')}
                            </Badge>
                          ) : (
                            match.bestOffer?.isTrustedMerchant && (
                              <Badge variant="secondary">
                                {t('intentBadgeTrustedSeller')}
                              </Badge>
                            )
                          )}
                        </>
                      )}
                    </div>

                    {/* Matched Criteria Tags */}
                    {match.matchedTags.length > 0 && (
                      <div className="mb-[12px] flex flex-wrap gap-[6px]">
                        {match.matchedTags.map((tag, idx) => (
                          <Badge key={idx} variant="default">
                            {tag}
                          </Badge>
                        ))}
                      </div>
                    )}

                    {/* Best Store Meta */}
                    <div className="mb-[12px] text-[12px] text-fg-secondary">
                      {match.bestOffer ? (
                        <>
                          {t('intentBestStoreMeta', {
                            merchant: match.bestOffer.merchantName,
                            platform: bestPlatformDisplay,
                            stores: match.merchantCount,
                          })}
                          {resolvedLocale !== 'vi' &&
                          VIETNAMESE_PLATFORM_TOKENS.has(bestPlatformClean) ? (
                            <span className="sr-only" lang="vi">
                              {bestPlatformDisplay}
                            </span>
                          ) : null}
                        </>
                      ) : (
                        t('intentStoreCoverageOnly', {
                          stores: match.merchantCount,
                          platforms: match.platformCount,
                        })
                      )}
                    </div>

                    {/* Actions: 1-Click Pin to Price Alert + View Product / Offer */}
                    <div className="mt-auto flex flex-col gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[12px]">
                      <Button
                        type="button"
                        variant={isPinned ? 'outline-success' : 'primary'}
                        size="sm"
                        wrap
                        disabled={isPinned}
                        onClick={() => handlePinMatchToWatchlist(match)}
                        className="w-full"
                        data-testid="shopping-intent-pin-alert-btn"
                      >
                        <CatalogUiIcon
                          name={isPinned ? 'checkCircle' : 'bell'}
                          aria-hidden="true"
                        />
                        {isPinned
                          ? t('intentPinnedPriceAlertBtn')
                          : t('intentPinPriceAlertBtn')}
                      </Button>

                      <div className="flex flex-wrap gap-[8px]">
                        <Button
                          variant="outline"
                          size="sm"
                          wrap
                          asChild
                          className="flex-1"
                        >
                          <IntentLink href={safeProductHref}>
                            {t('intentViewProductBtn')}
                          </IntentLink>
                        </Button>
                        {outboundOffer && (
                          <Button
                            variant="outline-primary"
                            size="sm"
                            wrap
                            asChild
                            className="flex-1"
                          >
                            <a
                              href={outboundOffer.href}
                              target="_blank"
                              rel={
                                outboundOffer.isAffiliate
                                  ? 'noopener noreferrer sponsored'
                                  : 'noopener noreferrer'
                              }
                            >
                              {t('intentOpenOfferBtn')}
                            </a>
                          </Button>
                        )}
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          </div>
        )
      ) : (
        <div
          className="rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px] text-[13px] text-fg-secondary"
          data-testid="shopping-intent-idle"
        >
          {t('intentIdlePrompt')}
        </div>
      )}
    </section>
  );
}
