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
import { authorizedJsonHeaders } from '@/lib/auth/access-token';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  formatListingPrice,
  formatNumber,
  formatPercent,
} from '@/lib/locale-format';
import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain-shell';
import { buildShoppingIntentSummary } from '@/lib/shopping-intent-summary';
import type {
  SavedShoppingIntent,
  ShoppingIntentCheckPayload,
  ShoppingIntentCheckResultItem,
  ShoppingIntentCriteria,
  ShoppingIntentDiffSummary,
  ShoppingIntentMatchItem,
  ShoppingIntentMatchPayload,
  ShoppingIntentParsePayload,
  ShoppingIntentSummaryChip,
} from '@/lib/shopping-intent-types';
import {
  MAX_BATCH_CHECK_SHOPPING_INTENTS,
  MAX_SAVED_SHOPPING_INTENTS,
  MAX_SHOPPING_INTENT_QUERY_LENGTH,
  SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS,
  buildShoppingIntentPricesSnapshot,
  diffShoppingIntentMatches,
  getSavedShoppingIntents,
  hasActiveShoppingIntentCriteria,
  recordShoppingIntentCheckSnapshots,
  removeShoppingIntent,
  saveShoppingIntent,
  selectAllIntentsForManualCheck,
  selectIntentsForBackgroundCheck,
  setShoppingIntentAlertsEnabled,
  subscribeShoppingIntents,
} from './shopping-intent-store';
import {
  applyWatchlistIntentHandoffOverrides,
  type AssistantIntentWatchHandoffParams,
} from '@/components/assistant/assistant-intent-handoff';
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
  readonly initialActiveSavedIntentId?: string | null;
  readonly initialIntentDiffsById?: Readonly<
    Record<string, ShoppingIntentDiffSummary>
  >;
  readonly initialIsBatchChecking?: boolean;
  readonly initialBatchCheckProgress?: {
    readonly checked: number;
    readonly total: number;
  } | null;
  readonly handoffIntent?: AssistantIntentWatchHandoffParams | null;
  readonly onHandoffConsumed?: () => void;
}

export type IntentErrorKind = 'none' | 'invalid' | 'rate_limit' | 'generic';

const PANEL_UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'object.prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'tolocalestring',
  'isprototypeof',
  'propertyisenumerable',
]);

function isSafeRecordKey(key: string): boolean {
  return (
    key.length >= 1 &&
    key.length <= 96 &&
    !PANEL_UNSAFE_KEYS.has(key.toLowerCase())
  );
}

function setOwnRecordProp<V>(
  target: Record<string, V>,
  key: string,
  value: V
): void {
  if (!isSafeRecordKey(key)) return;
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function mergeSafeRecord<V>(
  base: Readonly<Record<string, V>>,
  patch: Readonly<Record<string, V>>
): Record<string, V> {
  const out: Record<string, V> = {};
  for (const key of Object.keys(base)) {
    if (isSafeRecordKey(key) && Object.hasOwn(base, key)) {
      setOwnRecordProp(out, key, base[key]!);
    }
  }
  for (const key of Object.keys(patch)) {
    if (isSafeRecordKey(key) && Object.hasOwn(patch, key)) {
      setOwnRecordProp(out, key, patch[key]!);
    }
  }
  return out;
}

function omitSafeRecordKey<V>(
  base: Readonly<Record<string, V>>,
  keyToRemove: string
): Record<string, V> {
  const out: Record<string, V> = {};
  for (const key of Object.keys(base)) {
    if (
      key !== keyToRemove &&
      isSafeRecordKey(key) &&
      Object.hasOwn(base, key)
    ) {
      setOwnRecordProp(out, key, base[key]!);
    }
  }
  return out;
}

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

export async function executeShoppingIntentBatchCheck(input: {
  readonly intents: readonly SavedShoppingIntent[];
  readonly currentSavedIntents?: readonly SavedShoppingIntent[];
  readonly locale: 'vi' | 'en' | 'cs';
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<
  | {
      readonly ok: true;
      readonly payload: ShoppingIntentCheckPayload;
      readonly diffsById: Record<string, ShoppingIntentDiffSummary>;
      readonly resultsById: Record<string, ShoppingIntentCheckResultItem>;
      readonly updatedSavedIntents: SavedShoppingIntent[];
    }
  | {
      readonly ok: false;
      readonly aborted?: boolean;
      readonly errorKind: IntentErrorKind;
    }
> {
  const batch = input.intents.slice(0, MAX_BATCH_CHECK_SHOPPING_INTENTS);
  if (batch.length === 0) {
    return { ok: false, errorKind: 'none' };
  }
  const doFetch = input.fetchImpl ?? fetch;
  try {
    const response = await doFetch('/api/v1/rate/watchlist/intent-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        intents: batch.map((item) => ({
          id: item.id,
          criteria: item.criteria,
        })),
        locale: input.locale,
        limit: MATCH_RESULT_LIMIT,
      }),
      redirect: 'error',
      signal: input.signal,
    });

    if (input.signal.aborted) {
      cancelUnreadResponseBody(response);
      return { ok: false, aborted: true, errorKind: 'none' };
    }

    const statusErrorKind: IntentErrorKind =
      response.status === 429
        ? 'rate_limit'
        : response.status === 400 || response.status === 413
          ? 'invalid'
          : 'generic';

    const contentType = response.headers.get('content-type') ?? '';
    if (
      !response.ok ||
      !contentType.toLowerCase().includes('application/json')
    ) {
      cancelUnreadResponseBody(response);
      return { ok: false, errorKind: statusErrorKind };
    }

    const json = (await response.json()) as {
      readonly ok?: boolean;
      readonly data?: ShoppingIntentCheckPayload;
    };
    if (input.signal.aborted) {
      return { ok: false, aborted: true, errorKind: 'none' };
    }
    if (json?.ok !== true || !json.data || !Array.isArray(json.data.results)) {
      return { ok: false, errorKind: statusErrorKind };
    }

    const savedById = new Map<string, SavedShoppingIntent>();
    for (let i = 0; i < batch.length; i += 1) {
      const item = batch[i]!;
      if (isSafeRecordKey(item.id)) {
        savedById.set(item.id, item);
      }
    }

    const diffsById: Record<string, ShoppingIntentDiffSummary> = {};
    const resultsById: Record<string, ShoppingIntentCheckResultItem> = {};
    const snapshotUpdates: Array<{
      readonly id: string;
      readonly checkedAt: string;
      readonly matches: readonly ShoppingIntentMatchItem[];
    }> = [];

    const checkedAt =
      typeof json.data.checkedAt === 'string' && json.data.checkedAt.trim()
        ? json.data.checkedAt
        : new Date().toISOString();

    for (let i = 0; i < json.data.results.length; i += 1) {
      const resItem = json.data.results[i];
      if (
        !resItem ||
        typeof resItem.id !== 'string' ||
        !isSafeRecordKey(resItem.id) ||
        !Array.isArray(resItem.matches)
      ) {
        continue;
      }
      const saved = savedById.get(resItem.id);
      if (!saved) continue;
      const diff = diffShoppingIntentMatches(
        saved.lastSeenPricesByProductId,
        resItem.matches
      );
      setOwnRecordProp(diffsById, resItem.id, diff);
      setOwnRecordProp(resultsById, resItem.id, resItem);
      snapshotUpdates.push({
        id: resItem.id,
        checkedAt,
        matches: resItem.matches,
      });
    }

    const writeResult = recordShoppingIntentCheckSnapshots(snapshotUpdates);
    const fallbackBaseList = writeResult.storageReadable
      ? writeResult.items
      : (input.currentSavedIntents ?? input.intents);
    const updatedSavedIntents = writeResult.persisted
      ? writeResult.items
      : fallbackBaseList.map((item) => {
          if (!Object.hasOwn(diffsById, item.id)) return item;
          return {
            ...item,
            lastCheckedAt: checkedAt,
            lastSeenPricesByProductId:
              diffsById[item.id]!.nextPricesByProductId,
          };
        });

    const survivingIds = new Set(updatedSavedIntents.map((item) => item.id));
    const filteredDiffsById: Record<string, ShoppingIntentDiffSummary> = {};
    const filteredResultsById: Record<string, ShoppingIntentCheckResultItem> =
      {};
    for (const key of Object.keys(diffsById)) {
      if (survivingIds.has(key) && Object.hasOwn(diffsById, key)) {
        setOwnRecordProp(filteredDiffsById, key, diffsById[key]!);
      }
    }
    for (const key of Object.keys(resultsById)) {
      if (survivingIds.has(key) && Object.hasOwn(resultsById, key)) {
        setOwnRecordProp(filteredResultsById, key, resultsById[key]!);
      }
    }

    return {
      ok: true,
      payload: json.data,
      diffsById: filteredDiffsById,
      resultsById: filteredResultsById,
      updatedSavedIntents,
    };
  } catch (err) {
    if (
      input.signal.aborted ||
      (err instanceof Error && err.name === 'AbortError') ||
      (typeof err === 'object' &&
        err !== null &&
        (err as { name?: unknown }).name === 'AbortError')
    ) {
      return { ok: false, aborted: true, errorKind: 'none' };
    }
    return { ok: false, errorKind: 'generic' };
  }
}

export interface ShoppingIntentMultiBatchProgress {
  readonly checked: number;
  readonly total: number;
  readonly diffsById: Record<string, ShoppingIntentDiffSummary>;
  readonly resultsById: Record<string, ShoppingIntentCheckResultItem>;
  readonly updatedSavedIntents: SavedShoppingIntent[];
}

export async function executeShoppingIntentMultiBatchCheck(input: {
  readonly intents: readonly SavedShoppingIntent[];
  readonly currentSavedIntents?: readonly SavedShoppingIntent[];
  readonly getCurrentSavedIntents?: () => readonly SavedShoppingIntent[];
  readonly locale: 'vi' | 'en' | 'cs';
  readonly signal: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly onChunkSuccess?: (
    progress: ShoppingIntentMultiBatchProgress
  ) => void;
}): Promise<
  | {
      readonly ok: true;
      readonly checkedCount: number;
      readonly totalCount: number;
      readonly diffsById: Record<string, ShoppingIntentDiffSummary>;
      readonly resultsById: Record<string, ShoppingIntentCheckResultItem>;
      readonly updatedSavedIntents: SavedShoppingIntent[];
    }
  | {
      readonly ok: false;
      readonly aborted?: boolean;
      readonly errorKind: IntentErrorKind;
      readonly checkedCount: number;
      readonly totalCount: number;
      readonly diffsById: Record<string, ShoppingIntentDiffSummary>;
      readonly resultsById: Record<string, ShoppingIntentCheckResultItem>;
      readonly updatedSavedIntents: SavedShoppingIntent[];
    }
> {
  const queue: SavedShoppingIntent[] = [];
  const seenQueueIds = new Set<string>();
  for (
    let i = 0;
    i < input.intents.length && queue.length < MAX_SAVED_SHOPPING_INTENTS;
    i += 1
  ) {
    const item = input.intents[i];
    if (item && isSafeRecordKey(item.id) && !seenQueueIds.has(item.id)) {
      seenQueueIds.add(item.id);
      queue.push(item);
    }
  }

  let latestSavedIntents: SavedShoppingIntent[] = [
    ...(input.getCurrentSavedIntents
      ? input.getCurrentSavedIntents()
      : (input.currentSavedIntents ?? queue)),
  ];
  if (queue.length === 0) {
    return {
      ok: false,
      errorKind: 'none',
      checkedCount: 0,
      totalCount: 0,
      diffsById: {},
      resultsById: {},
      updatedSavedIntents: latestSavedIntents,
    };
  }

  let accumulatedDiffsById: Record<string, ShoppingIntentDiffSummary> = {};
  let accumulatedResultsById: Record<string, ShoppingIntentCheckResultItem> =
    {};
  const checkedSnapshotsById: Record<
    string,
    {
      readonly checkedAt: string;
      readonly prices: Readonly<Record<string, number>>;
    }
  > = {};
  let checkedCount = 0;
  let totalCount = queue.length;

  for (
    let offset = 0;
    offset < queue.length;
    offset += MAX_BATCH_CHECK_SHOPPING_INTENTS
  ) {
    if (input.signal.aborted) {
      return {
        ok: false,
        aborted: true,
        errorKind: 'none',
        checkedCount,
        totalCount,
        diffsById: accumulatedDiffsById,
        resultsById: accumulatedResultsById,
        updatedSavedIntents: latestSavedIntents,
      };
    }

    const currentList = input.getCurrentSavedIntents
      ? input.getCurrentSavedIntents()
      : latestSavedIntents;
    const liveById = new Map<string, SavedShoppingIntent>();
    for (let i = 0; i < currentList.length; i += 1) {
      const item = currentList[i]!;
      if (isSafeRecordKey(item.id)) {
        liveById.set(item.id, item);
      }
    }

    const rawSlice = queue.slice(
      offset,
      offset + MAX_BATCH_CHECK_SHOPPING_INTENTS
    );
    const liveChunk: SavedShoppingIntent[] = [];
    for (let i = 0; i < rawSlice.length; i += 1) {
      const candidate = rawSlice[i]!;
      const liveItem = liveById.get(candidate.id);
      if (liveItem) {
        liveChunk.push(liveItem);
      } else {
        totalCount = Math.max(checkedCount, totalCount - 1);
      }
    }
    if (liveChunk.length === 0) {
      latestSavedIntents = [...currentList];
      input.onChunkSuccess?.({
        checked: checkedCount,
        total: totalCount,
        diffsById: {},
        resultsById: {},
        updatedSavedIntents: latestSavedIntents,
      });
      continue;
    }

    const outcome = await executeShoppingIntentBatchCheck({
      intents: liveChunk,
      currentSavedIntents: currentList,
      locale: input.locale,
      signal: input.signal,
      fetchImpl: input.fetchImpl,
    });

    if (!outcome.ok) {
      return {
        ok: false,
        aborted: outcome.aborted,
        errorKind: outcome.errorKind,
        checkedCount,
        totalCount,
        diffsById: accumulatedDiffsById,
        resultsById: accumulatedResultsById,
        updatedSavedIntents: latestSavedIntents,
      };
    }

    const chunkCheckedAt =
      typeof outcome.payload.checkedAt === 'string' &&
      outcome.payload.checkedAt.trim()
        ? outcome.payload.checkedAt
        : new Date().toISOString();
    for (const key of Object.keys(outcome.diffsById)) {
      if (isSafeRecordKey(key) && Object.hasOwn(outcome.diffsById, key)) {
        setOwnRecordProp(checkedSnapshotsById, key, {
          checkedAt: chunkCheckedAt,
          prices: outcome.diffsById[key]!.nextPricesByProductId,
        });
      }
    }

    const mergedSavedIntents = outcome.updatedSavedIntents.map((item) => {
      if (
        !isSafeRecordKey(item.id) ||
        !Object.hasOwn(checkedSnapshotsById, item.id)
      ) {
        return item;
      }
      const snap = checkedSnapshotsById[item.id]!;
      if (item.lastCheckedAt === snap.checkedAt) {
        return item;
      }
      const itemCheckedMs = item.lastCheckedAt
        ? Date.parse(item.lastCheckedAt)
        : Number.NEGATIVE_INFINITY;
      const snapCheckedMs = Date.parse(snap.checkedAt);
      if (
        Number.isFinite(itemCheckedMs) &&
        Number.isFinite(snapCheckedMs) &&
        itemCheckedMs >= snapCheckedMs
      ) {
        return item;
      }
      return {
        ...item,
        lastCheckedAt: snap.checkedAt,
        lastSeenPricesByProductId: snap.prices,
      };
    });

    const survivingIds = new Set(mergedSavedIntents.map((item) => item.id));
    const nextDiffs = mergeSafeRecord(accumulatedDiffsById, outcome.diffsById);
    const nextResults = mergeSafeRecord(
      accumulatedResultsById,
      outcome.resultsById
    );
    const filteredDiffs: Record<string, ShoppingIntentDiffSummary> = {};
    const filteredResults: Record<string, ShoppingIntentCheckResultItem> = {};
    for (const key of Object.keys(nextDiffs)) {
      if (survivingIds.has(key) && Object.hasOwn(nextDiffs, key)) {
        setOwnRecordProp(filteredDiffs, key, nextDiffs[key]!);
      }
    }
    for (const key of Object.keys(nextResults)) {
      if (survivingIds.has(key) && Object.hasOwn(nextResults, key)) {
        setOwnRecordProp(filteredResults, key, nextResults[key]!);
      }
    }

    latestSavedIntents = mergedSavedIntents;
    accumulatedDiffsById = filteredDiffs;
    accumulatedResultsById = filteredResults;
    checkedCount = Math.min(totalCount, checkedCount + liveChunk.length);

    input.onChunkSuccess?.({
      checked: checkedCount,
      total: totalCount,
      diffsById: outcome.diffsById,
      resultsById: outcome.resultsById,
      updatedSavedIntents: latestSavedIntents,
    });
  }

  return {
    ok: true,
    checkedCount,
    totalCount,
    diffsById: accumulatedDiffsById,
    resultsById: accumulatedResultsById,
    updatedSavedIntents: latestSavedIntents,
  };
}

export function scheduleShoppingIntentAutoCheck(input: {
  readonly triggeredRef: { current: boolean };
  readonly sourceIntents: readonly SavedShoppingIntent[];
  readonly startCheck: (
    staleBatch: readonly SavedShoppingIntent[],
    onSettled: () => void
  ) => AbortController | null;
}): () => void {
  if (input.triggeredRef.current) {
    return () => {};
  }
  const staleBatch = selectIntentsForBackgroundCheck(input.sourceIntents, {
    forceAll: false,
  });
  input.triggeredRef.current = true;
  if (staleBatch.length === 0) {
    return () => {};
  }
  let settled = false;
  const controller = input.startCheck(staleBatch, () => {
    settled = true;
  });
  return () => {
    if (!settled) {
      controller?.abort();
      input.triggeredRef.current = false;
    }
  };
}

export function reconcileSavedIntentSingleRefresh(input: {
  readonly savedIntent: SavedShoppingIntent;
  readonly currentSavedIntents: readonly SavedShoppingIntent[];
  readonly payload: ShoppingIntentMatchPayload;
  readonly checkedAt?: string;
}): {
  readonly surviving: boolean;
  readonly diff: ShoppingIntentDiffSummary | null;
  readonly updatedSavedIntents: SavedShoppingIntent[];
} {
  const { savedIntent, currentSavedIntents, payload } = input;
  if (!isSafeRecordKey(savedIntent.id)) {
    return {
      surviving: false,
      diff: null,
      updatedSavedIntents: [...currentSavedIntents],
    };
  }
  const latestSaved =
    currentSavedIntents.find((item) => item.id === savedIntent.id) ??
    savedIntent;
  const diff = diffShoppingIntentMatches(
    latestSaved.lastSeenPricesByProductId,
    payload.matches
  );
  const checkedAt =
    typeof input.checkedAt === 'string' && input.checkedAt.trim()
      ? input.checkedAt
      : new Date().toISOString();

  const writeResult = recordShoppingIntentCheckSnapshots([
    {
      id: savedIntent.id,
      checkedAt,
      matches: payload.matches,
    },
  ]);

  const fallbackBaseList = writeResult.storageReadable
    ? writeResult.items
    : currentSavedIntents;
  const updatedSavedIntents = writeResult.persisted
    ? writeResult.items
    : fallbackBaseList.map((item) => {
        if (item.id !== savedIntent.id) return item;
        return {
          ...item,
          lastCheckedAt: checkedAt,
          lastSeenPricesByProductId: diff.nextPricesByProductId,
        };
      });

  const surviving = updatedSavedIntents.some(
    (item) => item.id === savedIntent.id
  );
  return {
    surviving,
    diff: surviving ? diff : null,
    updatedSavedIntents,
  };
}

export async function promoteShoppingIntentMatchToWatchlist(input: {
  readonly match: ShoppingIntentMatchItem;
  readonly locale: 'vi' | 'en' | 'cs';
  readonly alreadyWatchedSlugs?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
  readonly onLocalPersisted?: (watchedSlugs: Set<string>) => void;
  readonly getAuthHeaders?: () => Promise<Record<string, string> | null>;
  readonly fetchImpl?: typeof fetch;
}): Promise<{
  readonly promoted: boolean;
  readonly alreadyWatched: boolean;
  readonly syncedCloud: boolean;
  readonly watchedSlugs: Set<string>;
}> {
  const { match } = input;
  const normalizedSlug = match.slug.trim().toLowerCase();
  if (!normalizedSlug) {
    return {
      promoted: false,
      alreadyWatched: false,
      syncedCloud: false,
      watchedSlugs: new Set(),
    };
  }

  const existingLocal = getWatchlist();
  if (
    input.alreadyWatchedSlugs?.has(normalizedSlug) ||
    existingLocal.some(
      (entry) => entry.slug.trim().toLowerCase() === normalizedSlug
    )
  ) {
    return {
      promoted: false,
      alreadyWatched: true,
      syncedCloud: false,
      watchedSlugs: new Set(existingLocal.map((e) => e.slug.toLowerCase())),
    };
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
    ...(match.expertScoreOrigin
      ? { expertScoreOrigin: match.expertScoreOrigin }
      : {}),
  });

  const persistedWatchlist = getWatchlist();
  const didPersist = persistedWatchlist.some(
    (entry) => entry.slug.trim().toLowerCase() === normalizedSlug
  );
  const watchedSlugs = new Set(
    persistedWatchlist.map((entry) => entry.slug.toLowerCase())
  );
  if (!didPersist) {
    return {
      promoted: false,
      alreadyWatched: false,
      syncedCloud: false,
      watchedSlugs,
    };
  }

  input.onLocalPersisted?.(watchedSlugs);

  if (input.signal?.aborted) {
    return {
      promoted: true,
      alreadyWatched: false,
      syncedCloud: false,
      watchedSlugs,
    };
  }

  let syncedCloud = false;
  const resolveAuthHeaders = input.getAuthHeaders ?? authorizedJsonHeaders;
  const doFetch = input.fetchImpl ?? fetch;
  try {
    const headers = await resolveAuthHeaders();
    if (headers && !input.signal?.aborted) {
      const res = await doFetch('/api/v1/rate/watchlist', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          slug: match.slug,
          targetPrice,
          locale: input.locale,
        }),
        redirect: 'error',
        signal: input.signal,
      });
      syncedCloud = res.ok;
      cancelUnreadResponseBody(res);
    }
  } catch {
    // Local watchlist entry is already persisted; ignore optional cloud sync failure.
  }

  return {
    promoted: true,
    alreadyWatched: false,
    syncedCloud,
    watchedSlugs,
  };
}

export type ShoppingIntentHandoffAction =
  | {
      readonly mode: 'criteria';
      readonly query: string;
      readonly matchedQuery: string;
      readonly criteria: ShoppingIntentCriteria;
      readonly summaryChips: ShoppingIntentSummaryChip[];
      readonly criteriaModifiedFromQuery: boolean;
    }
  | {
      readonly mode: 'parse';
      readonly query: string;
      readonly handoffOverrides: AssistantIntentWatchHandoffParams;
    };

export function resolveShoppingIntentHandoffAction(
  handoffIntent: AssistantIntentWatchHandoffParams,
  locale: 'vi' | 'en' | 'cs'
): ShoppingIntentHandoffAction {
  if (
    handoffIntent.criteria &&
    hasActiveShoppingIntentCriteria(handoffIntent.criteria)
  ) {
    return {
      mode: 'criteria',
      query: handoffIntent.query,
      matchedQuery: normalizeGoalQueryText(handoffIntent.query),
      criteria: handoffIntent.criteria,
      summaryChips: buildShoppingIntentSummary(handoffIntent.criteria, locale),
      criteriaModifiedFromQuery: Boolean(handoffIntent.edited),
    };
  }
  return {
    mode: 'parse',
    query: handoffIntent.query,
    handoffOverrides: handoffIntent,
  };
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
  initialActiveSavedIntentId = null,
  initialIntentDiffsById,
  initialIsBatchChecking = false,
  initialBatchCheckProgress = null,
  handoffIntent = null,
  onHandoffConsumed,
}: ShoppingIntentPanelProps) {
  const intlLocale = useLocale();
  const resolvedLocale = normalizeResolvedLocale(localeProp ?? intlLocale);
  const t = useTranslations('watchlist');
  const sectionId = useId();

  const initialHandoffAction =
    !initialCriteria && !initialMatchResult && handoffIntent
      ? resolveShoppingIntentHandoffAction(handoffIntent, resolvedLocale)
      : null;
  const initialHandoffCriteriaAction =
    initialHandoffAction?.mode === 'criteria' ? initialHandoffAction : null;

  const [query, setQuery] = useState<string>(
    initialQuery || handoffIntent?.query || ''
  );
  const [matchedQuery, setMatchedQuery] = useState<string>(() =>
    normalizeGoalQueryText(
      initialMatchedQuery ??
        (initialQuery || initialHandoffCriteriaAction?.matchedQuery || '')
    )
  );
  const [activeCriteria, setActiveCriteria] =
    useState<ShoppingIntentCriteria | null>(
      initialCriteria ??
        initialMatchResult?.criteria ??
        initialHandoffCriteriaAction?.criteria ??
        null
    );
  const [summaryChips, setSummaryChips] = useState<
    readonly ShoppingIntentSummaryChip[]
  >(
    initialSummaryChips ??
      initialMatchResult?.summaryChips ??
      initialHandoffCriteriaAction?.summaryChips ??
      []
  );
  const [matchResult, setMatchResult] =
    useState<ShoppingIntentMatchPayload | null>(initialMatchResult);
  const [savedIntents, setSavedIntents] = useState<
    readonly SavedShoppingIntent[]
  >(initialSavedIntents ?? []);
  const [watchedSlugs, setWatchedSlugs] = useState<ReadonlySet<string>>(
    () => new Set((initialWatchedSlugs ?? []).map((s) => s.toLowerCase()))
  );
  const [isMatching, setIsMatching] = useState<boolean>(false);
  const [isBatchChecking, setIsBatchChecking] = useState<boolean>(
    initialIsBatchChecking
  );
  const [batchCheckProgress, setBatchCheckProgress] = useState<{
    readonly checked: number;
    readonly total: number;
  } | null>(initialBatchCheckProgress);
  const [activeSavedIntentId, setActiveSavedIntentId] = useState<string | null>(
    initialActiveSavedIntentId
  );
  const [intentDiffsById, setIntentDiffsById] = useState<
    Readonly<Record<string, ShoppingIntentDiffSummary>>
  >(() =>
    initialIntentDiffsById ? mergeSafeRecord({}, initialIntentDiffsById) : {}
  );
  const [errorKind, setErrorKind] = useState<IntentErrorKind>('none');
  const [savedFeedback, setSavedFeedback] = useState<boolean>(false);
  const [handoffNotice, setHandoffNotice] = useState<boolean>(
    Boolean(handoffIntent)
  );
  const [criteriaModifiedFromQuery, setCriteriaModifiedFromQuery] =
    useState<boolean>(
      initialHandoffCriteriaAction?.criteriaModifiedFromQuery ?? false
    );

  const abortRef = useRef<AbortController | null>(null);
  const consumedHandoffSigRef = useRef<string | null>(null);
  const batchAbortRef = useRef<AbortController | null>(null);
  const promoAbortControllersRef = useRef<Set<AbortController>>(new Set());
  const batchResultsByIdRef = useRef<
    Record<
      string,
      {
        readonly item: ShoppingIntentCheckResultItem;
        readonly cachedAtMs: number;
      }
    >
  >({});
  const savedIntentsRef = useRef<readonly SavedShoppingIntent[]>(savedIntents);
  savedIntentsRef.current = savedIntents;
  const autoCheckTriggeredRef = useRef<boolean>(false);
  const activeSavedIntentIdRef = useRef<string | null>(
    initialActiveSavedIntentId
  );
  activeSavedIntentIdRef.current = activeSavedIntentId;
  const isMatchingRef = useRef<boolean>(false);
  isMatchingRef.current = isMatching;
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const promoSet = promoAbortControllersRef.current;
    return () => {
      abortRef.current?.abort();
      batchAbortRef.current?.abort();
      for (const ctrl of promoSet) {
        ctrl.abort();
      }
      promoSet.clear();
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (initialSavedIntents !== undefined) return;
    const loaded = getSavedShoppingIntents();
    savedIntentsRef.current = loaded;
    setSavedIntents(loaded);
    return subscribeShoppingIntents(() => {
      const updated = getSavedShoppingIntents();
      savedIntentsRef.current = updated;
      setSavedIntents(updated);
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

  const startBatchCheck = useCallback(
    (
      intentsToCheck: readonly SavedShoppingIntent[],
      options?: {
        readonly manual?: boolean;
        readonly onSettled?: () => void;
      }
    ): AbortController | null => {
      if (intentsToCheck.length === 0) return null;
      batchAbortRef.current?.abort();
      const controller = new AbortController();
      batchAbortRef.current = controller;
      setIsBatchChecking(true);
      setBatchCheckProgress({
        checked: 0,
        total: intentsToCheck.length,
      });
      if (options?.manual) {
        setErrorKind('none');
      }

      void (async () => {
        try {
          const outcome = await executeShoppingIntentMultiBatchCheck({
            intents: intentsToCheck,
            getCurrentSavedIntents: () => savedIntentsRef.current,
            locale: resolvedLocale,
            signal: controller.signal,
            onChunkSuccess: (progress) => {
              if (
                batchAbortRef.current !== controller ||
                controller.signal.aborted
              ) {
                return;
              }
              setBatchCheckProgress({
                checked: progress.checked,
                total: progress.total,
              });
              const nowMs = Date.now();
              const stampedResults: Record<
                string,
                {
                  readonly item: ShoppingIntentCheckResultItem;
                  readonly cachedAtMs: number;
                }
              > = {};
              for (const key of Object.keys(progress.resultsById)) {
                if (Object.hasOwn(progress.resultsById, key)) {
                  setOwnRecordProp(stampedResults, key, {
                    item: progress.resultsById[key]!,
                    cachedAtMs: nowMs,
                  });
                }
              }
              batchResultsByIdRef.current = mergeSafeRecord(
                batchResultsByIdRef.current,
                stampedResults
              );
              setIntentDiffsById((prev) =>
                mergeSafeRecord(prev, progress.diffsById)
              );
              savedIntentsRef.current = progress.updatedSavedIntents;
              setSavedIntents(progress.updatedSavedIntents);

              const currentActiveId = activeSavedIntentIdRef.current;
              if (
                currentActiveId &&
                !isMatchingRef.current &&
                isSafeRecordKey(currentActiveId) &&
                Object.hasOwn(progress.resultsById, currentActiveId)
              ) {
                const fresh = progress.resultsById[currentActiveId]!;
                setActiveCriteria(fresh.criteria);
                setSummaryChips(fresh.summaryChips);
                setMatchResult({
                  locale: resolvedLocale,
                  criteria: fresh.criteria,
                  summaryChips: fresh.summaryChips,
                  totalCandidatesScanned: fresh.totalCandidatesScanned,
                  count: fresh.count,
                  matches: fresh.matches,
                  freshness: fresh.freshness,
                });
              }
            },
          });
          if (
            batchAbortRef.current !== controller ||
            controller.signal.aborted
          ) {
            return;
          }
          if (!outcome.ok && !outcome.aborted && options?.manual) {
            setErrorKind(outcome.errorKind);
          }
        } finally {
          if (
            !controller.signal.aborted ||
            batchAbortRef.current !== controller
          ) {
            options?.onSettled?.();
          }
          if (batchAbortRef.current === controller) {
            setIsBatchChecking(false);
            setBatchCheckProgress(null);
          }
        }
      })();

      return controller;
    },
    [resolvedLocale]
  );

  useEffect(() => {
    const sourceIntents =
      initialSavedIntents !== undefined
        ? initialSavedIntents
        : getSavedShoppingIntents();
    return scheduleShoppingIntentAutoCheck({
      triggeredRef: autoCheckTriggeredRef,
      sourceIntents,
      startCheck: (staleBatch, onSettled) =>
        startBatchCheck(staleBatch, { manual: false, onSettled }),
    });
  }, [initialSavedIntents, startBatchCheck]);

  const examplePresets = useMemo(
    () => [t('intentExample1'), t('intentExample2'), t('intentExample3')],
    [t]
  );

  const executeMatchRequest = useCallback(
    async (
      criteriaToMatch: ShoppingIntentCriteria,
      controller: AbortController,
      savedIntent?: SavedShoppingIntent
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

      if (savedIntent && isSafeRecordKey(savedIntent.id)) {
        const reconciled = reconcileSavedIntentSingleRefresh({
          savedIntent,
          currentSavedIntents: savedIntentsRef.current,
          payload: json.data,
        });
        savedIntentsRef.current = reconciled.updatedSavedIntents;
        setSavedIntents(reconciled.updatedSavedIntents);
        batchResultsByIdRef.current = omitSafeRecordKey(
          batchResultsByIdRef.current,
          savedIntent.id
        );
        if (reconciled.surviving && reconciled.diff) {
          const freshDiff = reconciled.diff;
          setIntentDiffsById((prev) => {
            const patch: Record<string, ShoppingIntentDiffSummary> = {};
            setOwnRecordProp(patch, savedIntent.id, freshDiff);
            return mergeSafeRecord(prev, patch);
          });
        } else {
          setIntentDiffsById((prev) => omitSafeRecordKey(prev, savedIntent.id));
        }
      }
    },
    [resolvedLocale]
  );

  const runMatchForCriteria = useCallback(
    async (
      nextCriteria: ShoppingIntentCriteria,
      options?: {
        readonly fromSaved?: boolean;
        readonly savedIntent?: SavedShoppingIntent;
        readonly criteriaModified?: boolean;
      }
    ) => {
      abortRef.current?.abort();
      setSavedFeedback(false);
      setCriteriaModifiedFromQuery(
        options?.criteriaModified ?? !options?.fromSaved
      );
      const targetSavedIntent = options?.fromSaved
        ? options.savedIntent
        : undefined;
      setActiveSavedIntentId(targetSavedIntent?.id ?? null);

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
      setSummaryChips(buildShoppingIntentSummary(nextCriteria, resolvedLocale));
      setMatchResult(null);
      setIsMatching(true);
      setErrorKind('none');

      try {
        await executeMatchRequest(nextCriteria, controller, targetSavedIntent);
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

  const runParseAndMatch = useCallback(
    async (
      rawGoal: string,
      handoffOverrides?: AssistantIntentWatchHandoffParams | null
    ) => {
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
      setActiveSavedIntentId(null);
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

        const overridden = applyWatchlistIntentHandoffOverrides(
          parsedJson.data.criteria,
          handoffOverrides
        );
        const nextCriteria = overridden.criteria;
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
        if (overridden.modified) {
          setCriteriaModifiedFromQuery(true);
          setSummaryChips(
            buildShoppingIntentSummary(nextCriteria, resolvedLocale)
          );
        } else {
          setSummaryChips(parsedJson.data.summaryChips);
        }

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

  useEffect(() => {
    if (!handoffIntent) {
      consumedHandoffSigRef.current = null;
      return;
    }
    const sig = JSON.stringify([
      handoffIntent.query,
      Boolean(handoffIntent.edited),
      handoffIntent.criteria ?? null,
      handoffIntent.maxPriceVnd ?? null,
      handoffIntent.trustedMerchantsOnly ?? null,
      handoffIntent.genuineDealsOnly ?? null,
    ]);
    if (consumedHandoffSigRef.current === sig) {
      return;
    }
    consumedHandoffSigRef.current = sig;
    const action = resolveShoppingIntentHandoffAction(
      handoffIntent,
      resolvedLocale
    );
    setQuery(action.query);
    setHandoffNotice(true);
    if (action.mode === 'criteria') {
      setMatchedQuery(action.matchedQuery);
      setSummaryChips(action.summaryChips);
      setCriteriaModifiedFromQuery(action.criteriaModifiedFromQuery);
      void runMatchForCriteria(action.criteria, {
        criteriaModified: action.criteriaModifiedFromQuery,
      });
    } else {
      void runParseAndMatch(action.query, action.handoffOverrides);
    }
    onHandoffConsumed?.();
  }, [
    handoffIntent,
    onHandoffConsumed,
    resolvedLocale,
    runMatchForCriteria,
    runParseAndMatch,
  ]);

  const handleSubmitForm = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setHandoffNotice(false);
    void runParseAndMatch(query);
  };

  const handleSelectExample = (preset: string) => {
    setHandoffNotice(false);
    setQuery(preset);
    void runParseAndMatch(preset);
  };

  const handleClearAll = () => {
    abortRef.current?.abort();
    setQuery('');
    setMatchedQuery('');
    setActiveCriteria(null);
    setActiveSavedIntentId(null);
    setSummaryChips([]);
    setMatchResult(null);
    setIsMatching(false);
    setErrorKind('none');
    setSavedFeedback(false);
    setHandoffNotice(false);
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
      lastCheckedAt: new Date().toISOString(),
      lastSeenPricesByProductId: buildShoppingIntentPricesSnapshot(
        matchResult.matches
      ),
    });
    savedIntentsRef.current = writeResult.items;
    setSavedIntents(writeResult.items);
    if (!writeResult.persisted) {
      setSavedFeedback(false);
      setErrorKind('generic');
      return;
    }
    setActiveSavedIntentId(writeResult.items[0]?.id ?? null);

    if (criteriaModifiedFromQuery) {
      setQuery(effectiveQuery);
      setMatchedQuery(normalizeGoalQueryText(effectiveQuery));
      setCriteriaModifiedFromQuery(false);
    }

    setErrorKind('none');
    setHandoffNotice(false);
    setSavedFeedback(true);
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setSavedFeedback(false);
    }, 2500);
  };

  const handleCheckAllSaved = () => {
    if (isBatchChecking || savedIntents.length === 0) return;
    const allIntents = selectAllIntentsForManualCheck(savedIntents);
    if (allIntents.length > 0) {
      startBatchCheck(allIntents, { manual: true });
    }
  };

  const handleCancelBatchCheck = () => {
    const activeController = batchAbortRef.current;
    if (!activeController) return;
    batchAbortRef.current = null;
    activeController.abort();
    setIsBatchChecking(false);
    setBatchCheckProgress(null);
  };

  const handleToggleSavedAlerts = (item: SavedShoppingIntent) => {
    const nextEnabled = item.alertsEnabled === false;
    const writeResult = setShoppingIntentAlertsEnabled(item.id, nextEnabled);
    savedIntentsRef.current = writeResult.items;
    setSavedIntents(writeResult.items);
    if (!writeResult.persisted) {
      setErrorKind('generic');
    }
  };

  const handleRefreshSaved = (item: SavedShoppingIntent) => {
    setQuery(item.query);
    setMatchedQuery(normalizeGoalQueryText(item.query));
    if (
      activeSavedIntentId !== item.id &&
      isSafeRecordKey(item.id) &&
      Object.hasOwn(batchResultsByIdRef.current, item.id)
    ) {
      const cachedEntry = batchResultsByIdRef.current[item.id]!;
      if (
        Date.now() - cachedEntry.cachedAtMs <
        SHOPPING_INTENT_AUTO_CHECK_COOLDOWN_MS
      ) {
        abortRef.current?.abort();
        const cached = cachedEntry.item;
        setActiveSavedIntentId(item.id);
        setActiveCriteria(cached.criteria);
        setSummaryChips(cached.summaryChips);
        setMatchResult({
          locale: resolvedLocale,
          criteria: cached.criteria,
          summaryChips: cached.summaryChips,
          totalCandidatesScanned: cached.totalCandidatesScanned,
          count: cached.count,
          matches: cached.matches,
          freshness: cached.freshness,
        });
        setIsMatching(false);
        setCriteriaModifiedFromQuery(false);
        setErrorKind('none');
        return;
      }
    }
    void runMatchForCriteria(item.criteria, {
      fromSaved: true,
      savedIntent: item,
    });
  };

  const handleRemoveSaved = (id: string) => {
    const writeResult = removeShoppingIntent(id);
    savedIntentsRef.current = writeResult.items;
    setSavedIntents(writeResult.items);
    if (isSafeRecordKey(id)) {
      batchResultsByIdRef.current = omitSafeRecordKey(
        batchResultsByIdRef.current,
        id
      );
      setIntentDiffsById((prev) => omitSafeRecordKey(prev, id));
    }
    if (activeSavedIntentId === id) {
      setActiveSavedIntentId(null);
    }
    if (!writeResult.persisted) {
      setErrorKind('generic');
    }
  };

  const handlePinMatchToWatchlist = (match: ShoppingIntentMatchItem) => {
    const controller = new AbortController();
    promoAbortControllersRef.current.add(controller);
    void promoteShoppingIntentMatchToWatchlist({
      match,
      locale: resolvedLocale,
      alreadyWatchedSlugs: watchedSlugs,
      signal: controller.signal,
      onLocalPersisted: (nextWatchedSlugs) => {
        setWatchedSlugs(nextWatchedSlugs);
      },
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        if (!res.promoted && !res.alreadyWatched) {
          setErrorKind('generic');
        }
      })
      .finally(() => {
        promoAbortControllersRef.current.delete(controller);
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
      id="shopping-intent"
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
                className="min-h-11 motion-reduce:transition-none sm:min-h-9"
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
                className="min-h-11 motion-reduce:transition-none sm:min-h-9"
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
              className="min-h-11 sm:min-h-10"
            />
          </div>
          <Button
            type="submit"
            variant="primary"
            size="default"
            wrap
            disabled={isMatching || query.trim().length === 0}
            className="min-h-11 w-full shrink-0 motion-reduce:transition-none sm:min-h-10 sm:w-auto"
            data-testid="shopping-intent-submit-btn"
          >
            <CatalogUiIcon name="search" aria-hidden="true" />
            {isMatching ? t('intentMatchingBtn') : t('intentMatchBtn')}
          </Button>
        </form>

        {handoffNotice && (
          <div
            role="status"
            className="mt-[8px] flex items-center gap-[6px] text-[13px] font-medium text-ink-info"
            data-testid="shopping-intent-handoff-notice"
          >
            <CatalogUiIcon name="bell" aria-hidden="true" />
            {t('intentFromAssistantNotice')}
          </div>
        )}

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
            className="flex max-w-full min-w-0 flex-nowrap gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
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
                className="min-h-11 max-w-full shrink-0 snap-start text-left motion-reduce:transition-none sm:min-h-9"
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
              className="mb-[12px] flex max-w-full min-w-0 flex-nowrap gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
              data-testid="shopping-intent-chips"
            >
              {summaryChips.map((chip) => (
                <Badge
                  key={chip.key}
                  variant="brand"
                  className="inline-flex shrink-0 snap-start items-center gap-[6px] py-[4px] pr-[6px] pl-[10px]"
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
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[4px] bg-[transparent] p-[0px] text-ink-primary transition-colors hover:bg-brand-bg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:h-7 sm:min-h-0 sm:w-7 sm:min-w-0"
                  >
                    <CatalogUiIcon name="x" size={14} aria-hidden="true" />
                  </button>
                </Badge>
              ))}
            </div>
          )}

          {/* Quick Adjustment Toggles */}
          <div
            className="flex max-w-full min-w-0 flex-nowrap gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
            data-testid="shopping-intent-toggles"
          >
            {activeCriteria.maxPriceVnd !== null ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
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
                  className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                >
                  {t('intentToggleBudgetDown')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() =>
                    void runMatchForCriteria(
                      adjustShoppingIntentBudget(
                        activeCriteria,
                        BUDGET_STEP_VND
                      )
                    )
                  }
                  data-testid="shopping-intent-toggle-budget-up"
                  className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                >
                  {t('intentToggleBudgetUp')}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  void runMatchForCriteria(
                    adjustShoppingIntentBudget(activeCriteria, 0)
                  )
                }
                data-testid="shopping-intent-toggle-budget-preset"
                className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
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
              aria-pressed={activeCriteria.minRamGb !== null}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  minRamGb: cycleRamRequirement(activeCriteria.minRamGb),
                })
              }
              data-testid="shopping-intent-toggle-ram"
              className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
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
              className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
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
              aria-pressed={activeCriteria.trustedMerchantsOnly}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  trustedMerchantsOnly: !activeCriteria.trustedMerchantsOnly,
                })
              }
              data-testid="shopping-intent-toggle-trusted"
              className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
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
              aria-pressed={activeCriteria.genuineDealsOnly}
              onClick={() =>
                void runMatchForCriteria({
                  ...activeCriteria,
                  genuineDealsOnly: !activeCriteria.genuineDealsOnly,
                })
              }
              data-testid="shopping-intent-toggle-genuine-deal"
              className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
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
            <div className="flex flex-wrap items-center gap-[8px]">
              <span className="text-[13px] font-semibold text-fg-primary">
                {t('intentSavedListTitle', { count: savedIntents.length })}
              </span>
              <span className="text-[12px] text-fg-secondary">
                {t('intentSavedLocalHint')}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-[8px]">
              <Button
                type="button"
                variant="outline-primary"
                size="sm"
                wrap
                disabled={isBatchChecking || isMatching}
                onClick={handleCheckAllSaved}
                data-testid="shopping-intent-check-all-btn"
                className="min-h-11 motion-reduce:transition-none sm:min-h-9"
              >
                <CatalogUiIcon name="search" aria-hidden="true" />
                {isBatchChecking
                  ? batchCheckProgress &&
                    batchCheckProgress.total > MAX_BATCH_CHECK_SHOPPING_INTENTS
                    ? `${t('intentCheckingAllBtn')} (${batchCheckProgress.checked}/${batchCheckProgress.total})`
                    : t('intentCheckingAllBtn')
                  : t('intentCheckAllBtn')}
              </Button>
              {isBatchChecking && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  wrap
                  onClick={handleCancelBatchCheck}
                  data-testid="shopping-intent-cancel-check-btn"
                  className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                >
                  {t('intentCancelCheckBtn')}
                </Button>
              )}
            </div>
          </div>

          <ul className="m-[0px]! flex list-none flex-col gap-[8px] p-[0px]">
            {savedIntents.map((saved) => {
              const alertsOn = saved.alertsEnabled !== false;
              const diff =
                isSafeRecordKey(saved.id) &&
                Object.hasOwn(intentDiffsById, saved.id)
                  ? intentDiffsById[saved.id]
                  : undefined;

              return (
                <li
                  key={saved.id}
                  className="flex flex-col justify-between gap-[8px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[12px] sm:flex-row sm:items-center"
                  data-testid="shopping-intent-saved-item"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-semibold text-fg-primary">
                      {saved.query}
                    </div>
                    {diff && (
                      <div
                        className="mt-[6px] flex flex-wrap gap-[6px]"
                        data-testid="shopping-intent-diff-badges"
                      >
                        {diff.newMatchesCount > 0 && (
                          <Badge
                            variant="success"
                            data-testid="shopping-intent-new-matches-badge"
                          >
                            {t('intentNewMatchesBadge', {
                              count: diff.newMatchesCount,
                            })}
                          </Badge>
                        )}
                        {diff.newPriceDropsCount > 0 && (
                          <Badge
                            variant="info"
                            data-testid="shopping-intent-price-drops-badge"
                          >
                            {t('intentPriceDropsBadge', {
                              count: diff.newPriceDropsCount,
                            })}
                          </Badge>
                        )}
                        {diff.newMatchesCount === 0 &&
                          diff.newPriceDropsCount === 0 && (
                            <Badge
                              variant="secondary"
                              data-testid="shopping-intent-no-new-deals-badge"
                            >
                              {t('intentNoNewDealsBadge')}
                            </Badge>
                          )}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-[8px]">
                    <Button
                      type="button"
                      variant={alertsOn ? 'outline-success' : 'outline'}
                      size="sm"
                      wrap
                      aria-pressed={alertsOn}
                      aria-label={t('intentAlertsToggleAria', {
                        query: saved.query,
                      })}
                      onClick={() => handleToggleSavedAlerts(saved)}
                      data-testid="shopping-intent-toggle-alerts-btn"
                      className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                    >
                      <CatalogUiIcon name="bell" aria-hidden="true" />
                      {alertsOn
                        ? t('intentAlertsOnBtn')
                        : t('intentAlertsOffBtn')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline-primary"
                      size="sm"
                      wrap
                      onClick={() => handleRefreshSaved(saved)}
                      data-testid="shopping-intent-refresh-saved-btn"
                      className="min-h-11 motion-reduce:transition-none sm:min-h-9"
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
                      className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                    >
                      {t('intentRemoveSavedBtn')}
                    </Button>
                  </div>
                </li>
              );
            })}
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
                ? 'opacity-60 transition-opacity motion-reduce:transition-none'
                : 'transition-opacity motion-reduce:transition-none'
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
                const activeDiff =
                  activeSavedIntentId &&
                  isSafeRecordKey(activeSavedIntentId) &&
                  Object.hasOwn(intentDiffsById, activeSavedIntentId)
                    ? intentDiffsById[activeSavedIntentId]
                    : undefined;
                const isNewMatchForActiveIntent = Boolean(
                  activeDiff?.newMatchProductIds.includes(match.masterProductId)
                );
                const priceDropVnd =
                  activeDiff &&
                  isSafeRecordKey(match.masterProductId) &&
                  Object.hasOwn(
                    activeDiff.priceDropsByProductId,
                    match.masterProductId
                  )
                    ? activeDiff.priceDropsByProductId[match.masterProductId]
                    : undefined;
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
                            className="text-fg-primary no-underline transition-colors hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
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
                        isAutomatedBenchmark={
                          match.expertScoreOrigin === 'automated_benchmark'
                        }
                      />
                    </div>

                    {/* Deal & Merchant Trust Badges */}
                    <div className="mb-[12px] flex flex-wrap gap-[6px]">
                      {isNewMatchForActiveIntent && (
                        <Badge
                          variant="brand"
                          data-testid="shopping-intent-card-new-match-badge"
                        >
                          {t('intentCardNewMatchBadge')}
                        </Badge>
                      )}
                      {typeof priceDropVnd === 'number' && priceDropVnd > 0 && (
                        <Badge
                          variant="success"
                          data-testid="shopping-intent-card-price-drop-badge"
                        >
                          {t('intentCardPriceDropBadge', {
                            amount: formatListingPrice(
                              priceDropVnd,
                              match.currency,
                              resolvedLocale,
                              { categorySlug: match.categorySlug }
                            ),
                          })}
                        </Badge>
                      )}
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
                        className="min-h-11 w-full motion-reduce:transition-none sm:min-h-9"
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
                          className="min-h-11 flex-1 motion-reduce:transition-none sm:min-h-9"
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
                            className="min-h-11 flex-1 motion-reduce:transition-none sm:min-h-9"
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
