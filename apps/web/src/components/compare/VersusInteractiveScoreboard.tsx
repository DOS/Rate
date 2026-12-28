'use client';

import './versus-expert-badge.css';
import {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import {
  getRatingCriterionLabel,
  type RatingCriterionKey,
  type UseCasePresetId,
} from '@repo/shared-data/rules';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { buildWatchlistComboHref } from '@/lib/combo-cart-links';
import {
  hasSubjectiveAutomatedBenchmarkCriteria,
  isRecordAutomatedBenchmarkOnly,
  isSubjectiveAutomatedBenchmarkCriterion,
} from '@/lib/expert-citations';
import { MAX_VALID_VND_PRICE } from '@/lib/category-entity-slugs';
import { resolveListingPriceCurrency } from '@/lib/listing-price-currency';
import {
  CRITERION_RANK_WRITERS,
  comparePositiveMinPrices,
  sharedScoredCriteria,
} from '@/lib/leaderboard-score-utils';
import {
  availableCategoryUseCasePresets,
  computeCustomWeightedScore5,
  defaultCategoryWeights,
  extractCategoryCriteriaScoresForCategory,
  isDefaultCategoryWeights,
  mergeUseCaseQueryIntoSearch,
  normalizeCategoryWeights,
  parseUseCaseWeightsFromParams,
  resolveCategoryPreset,
  resolveLocalizedPresetName,
  sanitizeSliderWeight,
  sharedCategoryCriteriaForPair,
  toLegacyCriteriaWeights,
  toLegacyVersusPersona,
  type ActiveWeightMode,
  type CategoryCriterionWeights,
} from '@/lib/use-case-weights-core';
import UseCaseWeightBar from './UseCaseWeightBar';
import LazyVersusAiTimingVerdict from './LazyVersusAiTimingVerdict';
import {
  getRadarSignal,
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarLabel,
  radarMarkdownCell,
} from '@/lib/deal-radar-client';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  safeIsArray,
} from '@/lib/client-guards';
import { escapeCsvCell } from '@/lib/csv-safe';
import { versusPersonaLeadCopy, versusVerdictFor } from '@/lib/versus-verdict';
import {
  PERSONA_WEIGHTS,
  computeVersusResult,
  computeVersusWeightedResult,
  resolveVersusPersona,
  sanitizeVersusScore5,
  versusAvailablePersonas,
  versusCategoryCriteriaHeadToHead,
  versusCriterionScore5,
  versusCriteriaHeadToHead,
  versusCriterionWinner,
  type CriteriaWeights,
  type PersonaPresetKey,
  type ScoredVersusItem,
  type VersusOverallScoreSource,
} from '@/lib/versus-score';
import RadarBadge from '@/components/radar/RadarBadge';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import {
  formatListingPrice,
  formatPercent,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatScoreFixed,
  formatStarsText,
  roundScore,
} from '@/lib/rating-display';

export {
  PERSONA_WEIGHTS,
  computeVersusResult,
  computeVersusWeightedResult,
  resolveVersusPersona,
  sanitizeVersusScore5,
  versusAvailablePersonas,
  versusCategoryCriteriaHeadToHead,
  versusCriterionScore5,
  versusCriteriaHeadToHead,
  versusCriterionWinner,
};
export type { CriteriaWeights, PersonaPresetKey, ScoredVersusItem };

interface VersusInteractiveScoreboardProps {
  readonly scoreA: ScoredVersusItem;
  readonly scoreB: ScoredVersusItem;
  readonly locale?: string;
  readonly initialWeightMode?: ActiveWeightMode;
  readonly initialCategoryWeights?: CategoryCriterionWeights;
  readonly initialShowSliders?: boolean;
}

export const MAX_VERSUS_LOCATION_SEGMENT_LENGTH = 4_096;
export const MAX_VERSUS_SEARCH_LENGTH = 8_192;
export const MAX_VERSUS_AUDIT_URL_LENGTH = 2_048;
export const VERSUS_COPIED_RESET_DELAY_MS = 2_200;
export const VERSUS_CLIPBOARD_WRITE_TIMEOUT_MS = 5_000;
export const VERSUS_OBJECT_URL_REVOKE_DELAY_MS = 1_000;
export const MAX_PENDING_VERSUS_OBJECT_URLS = 32;

const UNSET = Symbol('unset');

export interface VersusHistoryLocationLike {
  readonly pathname?: unknown;
  readonly search?: unknown;
  readonly hash?: unknown;
  readonly href?: unknown;
}

export interface VersusHistoryLike {
  readonly state?: unknown;
  readonly replaceState?: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

export interface VersusWindowLike {
  readonly location?: VersusHistoryLocationLike | null;
  readonly history?: VersusHistoryLike | null;
}

export interface SafeVersusLocationParts {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface VersusClipboardLike {
  readonly writeText?: (text: string) => Promise<void> | void;
}

export interface GuardedVersusCopyController {
  readonly mountedRef: { current: boolean };
  readonly seqRef: { current: number };
  readonly timerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly setCopied: (copied: boolean) => void;
  readonly resetDelayMs?: number;
  readonly setTimeoutFn?: (
    cb: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface VersusDownloadAnchorLike {
  href: string;
  download: string;
  rel?: string;
  click: () => void;
  remove?: () => void;
}

export interface VersusDownloadBodyLike {
  readonly appendChild?: (node: VersusDownloadAnchorLike) => unknown;
  readonly removeChild?: (node: VersusDownloadAnchorLike) => unknown;
}

export interface VersusDownloadDocumentLike {
  readonly createElement?: (tagName: string) => VersusDownloadAnchorLike;
  readonly body?: VersusDownloadBodyLike | null;
}

export interface VersusDeferredObjectUrlRevoker {
  readonly schedule: (objectUrl: string) => void;
  readonly revokeNow: (objectUrl: string) => void;
  readonly flushAll: () => void;
  readonly pendingCount: () => number;
}

function resolveWindowCandidate(winOverride: unknown): unknown {
  if (winOverride !== UNSET) return winOverride;
  return typeof window !== 'undefined' ? window : undefined;
}

export function readSafeVersusLocationParts(
  winOverride: unknown = UNSET
): SafeVersusLocationParts | null {
  try {
    const win = resolveWindowCandidate(winOverride);
    if (win === null || typeof win !== 'object' || safeIsArray(win)) {
      return null;
    }
    const loc = (win as VersusWindowLike).location;
    if (loc === null || typeof loc !== 'object' || safeIsArray(loc)) {
      return null;
    }
    const pathname = loc.pathname;
    const search = loc.search;
    const hash = loc.hash;
    if (
      typeof pathname !== 'string' ||
      pathname.length === 0 ||
      pathname.length > MAX_VERSUS_LOCATION_SEGMENT_LENGTH ||
      !pathname.startsWith('/') ||
      pathname.startsWith('//') ||
      pathname.startsWith('/\\') ||
      pathname.includes('?') ||
      pathname.includes('#') ||
      HAS_CONTROL_CHAR_RE.test(pathname) ||
      HAS_LONE_SURROGATE_RE.test(pathname)
    ) {
      return null;
    }
    if (
      typeof search !== 'string' ||
      search.length > MAX_VERSUS_SEARCH_LENGTH ||
      (search !== '' && !search.startsWith('?')) ||
      search.includes('#') ||
      HAS_CONTROL_CHAR_RE.test(search) ||
      HAS_LONE_SURROGATE_RE.test(search)
    ) {
      return null;
    }
    if (
      typeof hash !== 'string' ||
      hash.length > MAX_VERSUS_LOCATION_SEGMENT_LENGTH ||
      (hash !== '' && !hash.startsWith('#')) ||
      HAS_CONTROL_CHAR_RE.test(hash) ||
      HAS_LONE_SURROGATE_RE.test(hash)
    ) {
      return null;
    }
    return { pathname, search, hash };
  } catch {
    return null;
  }
}

export function replaceVersusHistoryQuery(
  catSlug: string,
  nextMode: ActiveWeightMode,
  nextWeights: CategoryCriterionWeights,
  available: readonly RatingCriterionKey[],
  options?: {
    readonly window?: unknown;
    readonly mergeQuery?: typeof mergeUseCaseQueryIntoSearch;
  }
): boolean {
  let winOverride: unknown = UNSET;
  let mergeQueryFn: typeof mergeUseCaseQueryIntoSearch =
    mergeUseCaseQueryIntoSearch;
  try {
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || safeIsArray(options)) {
        return false;
      }
      if (Object.hasOwn(options, 'window')) {
        winOverride = options.window;
      }
      if (Object.hasOwn(options, 'mergeQuery')) {
        if (typeof options.mergeQuery !== 'function') {
          return false;
        }
        mergeQueryFn = options.mergeQuery;
      }
    }
  } catch {
    return false;
  }

  const loc = readSafeVersusLocationParts(winOverride);
  if (!loc) return false;

  const safeAvailable = safeIsArray(available) ? available : [];
  let merged: unknown;
  try {
    merged =
      safeAvailable.length > 0
        ? mergeQueryFn(
            loc.search,
            catSlug,
            nextMode,
            nextWeights,
            safeAvailable
          )
        : mergeQueryFn(
            loc.search,
            catSlug,
            'default',
            defaultCategoryWeights(catSlug),
            []
          );
  } catch {
    return false;
  }

  if (
    typeof merged !== 'string' ||
    merged.length > MAX_VERSUS_SEARCH_LENGTH ||
    (merged !== '' && !merged.startsWith('?')) ||
    merged.includes('#') ||
    HAS_CONTROL_CHAR_RE.test(merged) ||
    HAS_LONE_SURROGATE_RE.test(merged)
  ) {
    return false;
  }

  const currentHref = `${loc.pathname}${loc.search}${loc.hash}`;
  const nextHref = `${loc.pathname}${merged}${loc.hash}`;
  if (nextHref === currentHref) {
    return false;
  }

  let historyLike: VersusHistoryLike | null = null;
  let replaceStateFn: VersusHistoryLike['replaceState'];
  try {
    const win = resolveWindowCandidate(winOverride);
    if (win === null || typeof win !== 'object' || safeIsArray(win)) {
      return false;
    }
    const candidateHistory = (win as VersusWindowLike).history;
    if (
      candidateHistory === null ||
      typeof candidateHistory !== 'object' ||
      safeIsArray(candidateHistory)
    ) {
      return false;
    }
    const candidateFn = candidateHistory.replaceState;
    if (typeof candidateFn !== 'function') {
      return false;
    }
    historyLike = candidateHistory;
    replaceStateFn = candidateFn;
  } catch {
    return false;
  }

  // Pass null state so Next.js App Router's patched history.replaceState runs
  // its URL/useSearchParams sync path (passing existing state with __NA: true
  // triggers Next's early return and leaves canonicalUrl/useSearchParams stale).
  try {
    replaceStateFn.call(historyLike, null, '', nextHref);
    return true;
  } catch {
    return false;
  }
}

export function readSafeVersusAuditUrl(winOverride: unknown = UNSET): string {
  try {
    const win = resolveWindowCandidate(winOverride);
    if (win === null || typeof win !== 'object' || safeIsArray(win)) {
      return '';
    }
    const loc = (win as VersusWindowLike).location;
    if (loc === null || typeof loc !== 'object' || safeIsArray(loc)) {
      return '';
    }
    const rawHref = loc.href;
    if (
      typeof rawHref !== 'string' ||
      rawHref.length === 0 ||
      rawHref.length > MAX_VERSUS_AUDIT_URL_LENGTH * 2 ||
      HAS_CONTROL_CHAR_RE.test(rawHref) ||
      HAS_LONE_SURROGATE_RE.test(rawHref)
    ) {
      return '';
    }
    const trimmed = rawHref.trim();
    if (!trimmed) return '';
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    if (parsed.username || parsed.password) {
      return '';
    }
    const normalized = parsed.toString();
    if (
      normalized.length > MAX_VERSUS_AUDIT_URL_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(normalized) ||
      HAS_LONE_SURROGATE_RE.test(normalized)
    ) {
      return '';
    }
    return normalized;
  } catch {
    return '';
  }
}

export function clearVersusCopyTimer(
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void
): void {
  try {
    const timer = timerRef.current;
    timerRef.current = null;
    if (timer === null || timer === undefined) return;
    const clearFn =
      typeof clearTimeoutFn === 'function'
        ? clearTimeoutFn
        : typeof clearTimeout === 'function'
          ? clearTimeout
          : null;
    if (clearFn) {
      clearFn(timer);
    }
  } catch {
    // Ignore timer cleanup errors
  }
}

export function readSafeVersusClipboard(
  navOverride: unknown = UNSET
): VersusClipboardLike | null {
  try {
    const nav =
      navOverride === UNSET
        ? typeof navigator !== 'undefined'
          ? navigator
          : undefined
        : navOverride;
    if (nav === null || typeof nav !== 'object' || safeIsArray(nav)) {
      return null;
    }
    const clipboard = (nav as { clipboard?: unknown }).clipboard;
    if (
      clipboard === null ||
      typeof clipboard !== 'object' ||
      safeIsArray(clipboard)
    ) {
      return null;
    }
    const writeText = (clipboard as VersusClipboardLike).writeText;
    if (typeof writeText !== 'function') {
      return null;
    }
    return clipboard as VersusClipboardLike;
  } catch {
    return null;
  }
}

export async function writeVersusTextToClipboard(
  clipboard: unknown,
  text: string,
  timeoutMs: number = VERSUS_CLIPBOARD_WRITE_TIMEOUT_MS
): Promise<boolean> {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (
    clipboard === null ||
    typeof clipboard !== 'object' ||
    safeIsArray(clipboard)
  ) {
    return false;
  }
  let writeTextFn: VersusClipboardLike['writeText'];
  try {
    const candidate = (clipboard as VersusClipboardLike).writeText;
    if (typeof candidate === 'function') {
      writeTextFn = candidate;
    }
  } catch {
    return false;
  }
  if (typeof writeTextFn !== 'function') return false;

  const safeTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(60_000, Math.floor(timeoutMs))
      : VERSUS_CLIPBOARD_WRITE_TIMEOUT_MS;

  let writePromise: Promise<unknown>;
  try {
    writePromise = Promise.resolve(writeTextFn.call(clipboard, text));
  } catch {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        try {
          clearTimeout(timer);
        } catch {
          // Ignore timer cleanup errors
        }
        timer = null;
      }
      resolve(ok);
    };

    try {
      if (typeof setTimeout === 'function') {
        timer = setTimeout(() => {
          timer = null;
          finish(false);
        }, safeTimeoutMs);
      }
    } catch {
      timer = null;
    }

    writePromise.then(
      () => finish(true),
      () => finish(false)
    );
  });
}

export async function runGuardedVersusCopy(
  performCopy: () => Promise<boolean>,
  controller: GuardedVersusCopyController
): Promise<boolean> {
  let seq: number;
  try {
    if (!controller.mountedRef.current) return false;
    seq = controller.seqRef.current + 1;
    controller.seqRef.current = seq;
    clearVersusCopyTimer(controller.timerRef, controller.clearTimeoutFn);
  } catch {
    return false;
  }

  let copied = false;
  try {
    copied = (await performCopy()) === true;
  } catch {
    copied = false;
  }

  try {
    if (!controller.mountedRef.current || controller.seqRef.current !== seq) {
      return false;
    }
  } catch {
    return false;
  }

  if (!copied) {
    clearVersusCopyTimer(controller.timerRef, controller.clearTimeoutFn);
    try {
      controller.setCopied(false);
    } catch {
      // Ignore state setter errors
    }
    return false;
  }

  try {
    controller.setCopied(true);
  } catch {
    // Ignore state setter errors
  }
  clearVersusCopyTimer(controller.timerRef, controller.clearTimeoutFn);

  const safeDelay =
    typeof controller.resetDelayMs === 'number' &&
    Number.isFinite(controller.resetDelayMs) &&
    controller.resetDelayMs >= 0
      ? Math.min(60_000, Math.floor(controller.resetDelayMs))
      : VERSUS_COPIED_RESET_DELAY_MS;

  const scheduleTimeout:
    ((cb: () => void, ms: number) => ReturnType<typeof setTimeout>) | null =
    typeof controller.setTimeoutFn === 'function'
      ? controller.setTimeoutFn
      : typeof setTimeout === 'function'
        ? (cb, ms) => setTimeout(cb, ms)
        : null;

  if (scheduleTimeout) {
    try {
      let fired = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      timer = scheduleTimeout(() => {
        fired = true;
        if (timer !== null && controller.timerRef.current === timer) {
          controller.timerRef.current = null;
        }
        try {
          if (
            controller.mountedRef.current &&
            controller.seqRef.current === seq
          ) {
            controller.setCopied(false);
          }
        } catch {
          // Ignore state setter errors
        }
      }, safeDelay);
      if (!fired && timer !== null) {
        controller.timerRef.current = timer;
      }
    } catch {
      controller.timerRef.current = null;
    }
  }

  return true;
}

export function createVersusDeferredObjectUrlRevoker(options?: {
  readonly delayMs?: number;
  readonly maxPending?: number;
  readonly revokeObjectURL?: (objectUrl: string) => void;
  readonly setTimeoutFn?: (
    cb: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}): VersusDeferredObjectUrlRevoker {
  let delayMs = VERSUS_OBJECT_URL_REVOKE_DELAY_MS;
  let maxPending = MAX_PENDING_VERSUS_OBJECT_URLS;
  let hasCustomRevoke = false;
  let customRevoke: ((objectUrl: string) => void) | undefined;
  let customSetTimeout:
    ((cb: () => void, ms: number) => ReturnType<typeof setTimeout>) | undefined;
  let customClearTimeout:
    ((timer: ReturnType<typeof setTimeout>) => void) | undefined;

  try {
    if (
      options !== undefined &&
      options !== null &&
      typeof options === 'object' &&
      !safeIsArray(options)
    ) {
      if (
        typeof options.delayMs === 'number' &&
        Number.isFinite(options.delayMs) &&
        options.delayMs >= 0
      ) {
        delayMs = Math.min(60_000, Math.floor(options.delayMs));
      }
      if (
        typeof options.maxPending === 'number' &&
        Number.isFinite(options.maxPending) &&
        options.maxPending >= 1
      ) {
        maxPending = Math.min(256, Math.floor(options.maxPending));
      }
      if (Object.hasOwn(options, 'revokeObjectURL')) {
        hasCustomRevoke = true;
        if (typeof options.revokeObjectURL === 'function') {
          customRevoke = options.revokeObjectURL;
        }
      }
      if (typeof options.setTimeoutFn === 'function') {
        customSetTimeout = options.setTimeoutFn;
      }
      if (typeof options.clearTimeoutFn === 'function') {
        customClearTimeout = options.clearTimeoutFn;
      }
    }
  } catch {
    // Fall back to safe defaults
  }

  const pending = new Map<ReturnType<typeof setTimeout>, string>();

  const revokeNow = (objectUrl: string) => {
    if (typeof objectUrl !== 'string' || !objectUrl) return;
    try {
      if (hasCustomRevoke) {
        customRevoke?.(objectUrl);
      } else if (
        typeof URL !== 'undefined' &&
        typeof URL.revokeObjectURL === 'function'
      ) {
        URL.revokeObjectURL(objectUrl);
      }
    } catch {
      // Ignore revoke errors
    }
  };

  const clearTimerSafe = (timer: ReturnType<typeof setTimeout>) => {
    try {
      const clearFn =
        customClearTimeout ??
        (typeof clearTimeout === 'function' ? clearTimeout : null);
      if (clearFn) {
        clearFn(timer);
      }
    } catch {
      // Ignore timer cleanup errors
    }
  };

  const schedule = (objectUrl: string) => {
    if (typeof objectUrl !== 'string' || !objectUrl) return;
    while (pending.size >= maxPending) {
      const oldest = pending.entries().next();
      if (oldest.done) break;
      const [oldestTimer, oldestUrl] = oldest.value;
      pending.delete(oldestTimer);
      clearTimerSafe(oldestTimer);
      revokeNow(oldestUrl);
    }

    const scheduleTimeout:
      ((cb: () => void, ms: number) => ReturnType<typeof setTimeout>) | null =
      customSetTimeout ??
      (typeof setTimeout === 'function'
        ? (cb, ms) => setTimeout(cb, ms)
        : null);
    if (!scheduleTimeout) {
      revokeNow(objectUrl);
      return;
    }

    try {
      let fired = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      timer = scheduleTimeout(() => {
        fired = true;
        if (timer !== null) {
          pending.delete(timer);
        }
        revokeNow(objectUrl);
      }, delayMs);
      if (!fired && timer !== null) {
        pending.set(timer, objectUrl);
      }
    } catch {
      revokeNow(objectUrl);
    }
  };

  const flushAll = () => {
    const entries = Array.from(pending.entries());
    pending.clear();
    for (const [timer, objectUrl] of entries) {
      clearTimerSafe(timer);
      revokeNow(objectUrl);
    }
  };

  const pendingCount = () => pending.size;

  return { schedule, revokeNow, flushAll, pendingCount };
}

export function serializeVersusJsonExport(payload: unknown): string | null {
  try {
    const serialized = JSON.stringify(payload, null, 2);
    return typeof serialized === 'string' && serialized.length > 0
      ? serialized
      : null;
  } catch {
    return null;
  }
}

export function triggerVersusBlobDownload(
  content: string,
  mimeType: string,
  filename: string,
  options?: {
    readonly document?: VersusDownloadDocumentLike;
    readonly BlobCtor?: typeof Blob;
    readonly createObjectURL?: (blob: Blob) => string;
    readonly revokeObjectURL?: (objectUrl: string) => void;
    readonly revoker?: VersusDeferredObjectUrlRevoker;
  }
): boolean {
  if (
    typeof content !== 'string' ||
    typeof mimeType !== 'string' ||
    !mimeType.trim() ||
    typeof filename !== 'string' ||
    !filename.trim() ||
    HAS_CONTROL_CHAR_RE.test(filename) ||
    HAS_LONE_SURROGATE_RE.test(filename)
  ) {
    return false;
  }

  let hasOptionsObj = false;
  let BlobCtor: typeof Blob | undefined;
  let doc: VersusDownloadDocumentLike | undefined;
  let createElementFn: VersusDownloadDocumentLike['createElement'] | undefined;
  let createUrl: ((blob: Blob) => string) | null = null;
  let hasCustomRevoke = false;
  let customRevokeUrl: ((objectUrl: string) => void) | null = null;
  let revoker: VersusDeferredObjectUrlRevoker | null = null;

  try {
    if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || safeIsArray(options)) {
        return false;
      }
      hasOptionsObj = true;
    }

    BlobCtor =
      hasOptionsObj && Object.hasOwn(options!, 'BlobCtor')
        ? options!.BlobCtor
        : typeof Blob === 'function'
          ? Blob
          : undefined;
    if (typeof BlobCtor !== 'function') return false;

    doc =
      hasOptionsObj && Object.hasOwn(options!, 'document')
        ? options!.document
        : typeof document !== 'undefined'
          ? (document as unknown as VersusDownloadDocumentLike)
          : undefined;
    if (
      doc &&
      typeof doc === 'object' &&
      typeof doc.createElement === 'function'
    ) {
      createElementFn = doc.createElement;
    }
    if (!doc || typeof createElementFn !== 'function') return false;

    if (hasOptionsObj && Object.hasOwn(options!, 'createObjectURL')) {
      createUrl =
        typeof options!.createObjectURL === 'function'
          ? options!.createObjectURL
          : null;
    } else {
      createUrl =
        typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? (blob: Blob) => URL.createObjectURL(blob)
          : null;
    }
    if (!createUrl) return false;

    if (hasOptionsObj && Object.hasOwn(options!, 'revokeObjectURL')) {
      hasCustomRevoke = true;
      customRevokeUrl =
        typeof options!.revokeObjectURL === 'function'
          ? options!.revokeObjectURL
          : null;
    }

    if (hasOptionsObj && Object.hasOwn(options!, 'revoker')) {
      const candidateRevoker = options!.revoker;
      if (
        candidateRevoker &&
        typeof candidateRevoker === 'object' &&
        typeof candidateRevoker.schedule === 'function'
      ) {
        revoker = candidateRevoker;
      }
    }
  } catch {
    return false;
  }

  let objectUrl: string | null = null;
  let anchor: VersusDownloadAnchorLike | null = null;
  let attachedBody: VersusDownloadBodyLike | null = null;
  let appended = false;
  let scheduledDeferredRevoke = false;

  try {
    const blob = new BlobCtor([content], { type: mimeType });
    objectUrl = createUrl(blob);
    if (typeof objectUrl !== 'string' || !objectUrl) return false;
    anchor = createElementFn.call(doc, 'a');
    if (
      !anchor ||
      typeof anchor !== 'object' ||
      typeof anchor.click !== 'function'
    ) {
      return false;
    }
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    const body = doc.body ?? null;
    if (body && typeof body.appendChild === 'function') {
      attachedBody = body;
      body.appendChild(anchor);
      appended = true;
    }
    anchor.click();
    if (revoker) {
      revoker.schedule(objectUrl);
      scheduledDeferredRevoke = true;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && appended) {
      try {
        if (typeof anchor.remove === 'function') {
          anchor.remove();
        } else if (
          attachedBody &&
          typeof attachedBody.removeChild === 'function'
        ) {
          attachedBody.removeChild(anchor);
        }
      } catch {
        // Ignore DOM cleanup errors
      }
    }
    if (objectUrl && !scheduledDeferredRevoke) {
      try {
        if (hasCustomRevoke) {
          customRevokeUrl?.(objectUrl);
        } else if (revoker && typeof revoker.revokeNow === 'function') {
          revoker.revokeNow(objectUrl);
        } else if (
          typeof URL !== 'undefined' &&
          typeof URL.revokeObjectURL === 'function'
        ) {
          URL.revokeObjectURL(objectUrl);
        }
      } catch {
        // Ignore revoke errors
      }
    }
  }
}

export function sanitizeVersusExportSlug(value: unknown): string {
  if (typeof value !== 'string') return 'device';
  const cleaned = value
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 120);
  return cleaned || 'device';
}

export function sanitizeVersusMarkdownCell(value: unknown): string {
  if (typeof value !== 'string') return '-';
  const cleaned = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  return cleaned || '-';
}

export function sanitizeVersusPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let num: number;
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return 0;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return 0;
    }
    num = Number(trimmed);
  } else {
    num = value;
  }
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  const sanitized = sanitizeCurrencyPriceValue(num, currency);
  return sanitized > 0 && sanitized <= MAX_VALID_VND_PRICE ? sanitized : 0;
}

export function formatVersusPriceVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null
): string {
  const safe = sanitizeVersusPriceVnd(value, currency);
  if (safe <= 0) return '-';
  return currency === 'PCT'
    ? formatListingPrice(safe, currency, locale)
    : formatPriceVnd(safe, locale);
}

export function resolveVersusScoreMinPriceVnd(
  score:
    | (Pick<ScoredVersusItem, 'minPrice'> & {
        product?: { min_price?: unknown; metadata?: unknown } | null;
        categorySlug?: string | null;
      })
    | null
    | undefined,
  currency?: string | null
): number {
  if (!score) return 0;
  const resolvedCurrency =
    currency ??
    (score.product || score.categorySlug
      ? resolveListingPriceCurrency({
          master: score.product ?? undefined,
          categorySlug: score.categorySlug ?? undefined,
        })
      : undefined);
  if (score.product && Object.hasOwn(score.product, 'min_price')) {
    return sanitizeVersusPriceVnd(score.product.min_price, resolvedCurrency);
  }
  return sanitizeVersusPriceVnd(score.minPrice, resolvedCurrency);
}

export function buildVersusMarkdownMinPriceRow(
  rowLabel: string,
  minPriceA: unknown,
  minPriceB: unknown,
  safePriceAdv: string,
  locale?: string | null,
  currency?: string | null
): string {
  return `| **${rowLabel}** | ${formatVersusPriceVnd(minPriceA, locale, currency)} | ${formatVersusPriceVnd(minPriceB, locale, currency)} | ${safePriceAdv} |`;
}

export function formatVersusWeightedMarkdown(
  overallResult: ReturnType<typeof computeVersusWeightedResult>,
  safeWinnerName: string,
  copy: {
    tie1v1Badge: string;
    mdTieLine: (score: string) => string;
    valNoReviews: string;
    mdLeadingDevice: string;
    mdScoreDelta: (delta: string) => string;
    mdRowWeightedScore: string;
    mdRowTie: string;
    /** Tag after a score from experts/criteria (DOS/Rate#1663). */
    expertSourceTag?: string;
    expertSourceTagA?: string;
    expertSourceTagB?: string;
  }
): { summaryBullet: string; weightedScoreRow: string } {
  const shownA = displayedScore5(overallResult.finalA);
  const shownB = displayedScore5(overallResult.finalB);
  const anyScored = shownA > 0 || shownB > 0;
  const leadScore = formatScoreFixed(Math.max(shownA, shownB), 1);
  // A model with no buyer rating keeps its composite, said so (#1663).
  const sourceTag = (source: string | null, sideTag?: string) => {
    const resolvedTag = sideTag ?? copy.expertSourceTag;
    return source === 'expert_criteria' && resolvedTag
      ? ` (${sanitizeVersusMarkdownCell(resolvedTag)})`
      : '';
  };
  const winnerTag =
    overallResult.winnerSide === 'A'
      ? sourceTag(overallResult.sourceA, copy.expertSourceTagA)
      : sourceTag(overallResult.sourceB, copy.expertSourceTagB);
  const summaryBullet = overallResult.tie
    ? anyScored
      ? `- **${copy.tie1v1Badge}:** ${copy.mdTieLine(leadScore)}`
      : `- **${copy.tie1v1Badge}:** ${copy.valNoReviews}`
    : overallResult.delta != null
      ? `- **${copy.mdLeadingDevice}:** **${safeWinnerName}** (${leadScore}/5.0${winnerTag} - ${copy.mdScoreDelta(overallResult.delta)})`
      : `- **${copy.mdLeadingDevice}:** **${safeWinnerName}** (${leadScore}/5.0${winnerTag})`;
  const cellA =
    shownA > 0
      ? `**${formatScoreFixed(shownA, 1)}/5.0**${sourceTag(overallResult.sourceA, copy.expertSourceTagA)}`
      : 'N/A';
  const cellB =
    shownB > 0
      ? `**${formatScoreFixed(shownB, 1)}/5.0**${sourceTag(overallResult.sourceB, copy.expertSourceTagB)}`
      : 'N/A';
  const advantage = !anyScored
    ? '-'
    : overallResult.tie
      ? `**${sanitizeVersusMarkdownCell(copy.mdRowTie)}**`
      : `**${safeWinnerName}**`;
  return {
    summaryBullet,
    weightedScoreRow: `| **${copy.mdRowWeightedScore}** | ${cellA} | ${cellB} | ${advantage} |`,
  };
}

function VersusUrlWeightsSync({
  categorySlug,
  onSync,
}: {
  readonly categorySlug: string;
  readonly onSync: (
    cat: string,
    rawPreset: string | null,
    rawWeights: string | null
  ) => void;
}) {
  const searchParams = useSearchParams();
  const rawPreset = searchParams.get('preset');
  const rawWeights = searchParams.get('weights');
  useEffect(
    () => onSync(categorySlug, rawPreset, rawWeights),
    [categorySlug, rawPreset, rawWeights, onSync]
  );
  return null;
}

export default function VersusInteractiveScoreboard({
  scoreA: firstScore,
  scoreB: secondScore,
  locale: localeProp,
  initialWeightMode = 'default',
  initialCategoryWeights,
  initialShowSliders = false,
}: VersusInteractiveScoreboardProps) {
  // A pair has one URL, its sides sorted (DOS/Rate#1367), so the swap button
  // swaps the two sides here instead of linking to the other order.
  const [swapped, setSwapped] = useState<boolean>(false);
  const scoreA = swapped ? secondScore : firstScore;
  const scoreB = swapped ? firstScore : secondScore;
  const catSlug = scoreA.categorySlug || 'smartphones';
  const t = useTranslations('compare');
  const tStars = useTranslations('starRating');
  const hookLocale = useLocale();
  const locale = localeProp || hookLocale;
  // A side with no score reads like its stars, not "0.0" (DOS/Rate#1545).
  const summaryScore = (score: number): string =>
    score > 0 ? formatStarsText(score, locale) : tStars('empty');
  const useCaseLabelId = useId();
  const slidersPanelId = useId();
  const [weightMode, setWeightMode] =
    useState<ActiveWeightMode>(initialWeightMode);
  const [categoryWeights, setCategoryWeights] =
    useState<CategoryCriterionWeights>(() => {
      if (initialCategoryWeights) {
        return normalizeCategoryWeights(catSlug, initialCategoryWeights)
          .sliderWeights;
      }
      if (initialWeightMode !== 'default' && initialWeightMode !== 'custom') {
        return normalizeCategoryWeights(
          catSlug,
          resolveCategoryPreset(catSlug, initialWeightMode).weights
        ).sliderWeights;
      }
      return defaultCategoryWeights(catSlug);
    });
  const [showSliders, setShowSliders] = useState<boolean>(initialShowSliders);
  const [copiedVerdict, setCopiedVerdict] = useState<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const copySeqRef = useRef<number>(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const downloadRevokerRef = useRef<VersusDeferredObjectUrlRevoker | null>(
    null
  );
  const radarIndex = useDealRadarIndex();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      clearVersusCopyTimer(copyTimerRef);
      downloadRevokerRef.current?.flushAll();
    };
  }, []);

  const catScoresA = useMemo(
    () =>
      extractCategoryCriteriaScoresForCategory(
        scoreA.product,
        catSlug,
        CRITERION_RANK_WRITERS,
        scoreA.rankCriteria
      ),
    [scoreA.product, scoreA.rankCriteria, catSlug]
  );
  const catScoresB = useMemo(
    () =>
      extractCategoryCriteriaScoresForCategory(
        scoreB.product,
        catSlug,
        CRITERION_RANK_WRITERS,
        scoreB.rankCriteria
      ),
    [scoreB.product, scoreB.rankCriteria, catSlug]
  );
  const sharedCategoryCriteria = useMemo(
    () => sharedCategoryCriteriaForPair(catSlug, catScoresA, catScoresB),
    [catSlug, catScoresA, catScoresB]
  );

  const replaceVersusQuery = useCallback(
    (
      nextMode: ActiveWeightMode,
      nextWeights: CategoryCriterionWeights,
      available: readonly RatingCriterionKey[]
    ) => {
      replaceVersusHistoryQuery(catSlug, nextMode, nextWeights, available);
    },
    [catSlug]
  );

  const handleUrlWeightsSync = useCallback(
    (cat: string, rawPreset: string | null, rawWeights: string | null) => {
      const parsed = parseUseCaseWeightsFromParams(cat, {
        preset: rawPreset ?? undefined,
        weights: rawWeights ?? undefined,
      });
      setWeightMode(parsed.mode);
      setCategoryWeights(parsed.weights);
    },
    []
  );

  const selectUseCasePreset = (presetId: UseCasePresetId) => {
    const preset = resolveCategoryPreset(catSlug, presetId);
    const norm = normalizeCategoryWeights(
      catSlug,
      preset.weights,
      sharedCategoryCriteria
    );
    setWeightMode(preset.id);
    setCategoryWeights(norm.sliderWeights);
    replaceVersusQuery(preset.id, norm.sliderWeights, sharedCategoryCriteria);
  };

  const updateCategoryWeight = (key: RatingCriterionKey, val: number) => {
    const candidate: CategoryCriterionWeights = {
      ...categoryWeights,
      [key]: sanitizeSliderWeight(val, categoryWeights[key] ?? 0),
    };
    const normalized = normalizeCategoryWeights(
      catSlug,
      candidate,
      sharedCategoryCriteria
    );
    const collapsesToDefault =
      normalized.wasAllZeroReset ||
      isDefaultCategoryWeights(
        catSlug,
        'custom',
        normalized.sliderWeights,
        sharedCategoryCriteria
      );
    const nextMode: ActiveWeightMode = collapsesToDefault
      ? 'default'
      : 'custom';
    const nextWeights = collapsesToDefault
      ? defaultCategoryWeights(catSlug)
      : normalized.sliderWeights;
    setWeightMode(nextMode);
    setCategoryWeights(nextWeights);
    replaceVersusQuery(nextMode, nextWeights, sharedCategoryCriteria);
  };

  const resetVersusWeights = () => {
    selectUseCasePreset('default');
  };

  const versusCurrency = resolveListingPriceCurrency({
    master: scoreA.product ?? scoreB.product ?? undefined,
    categorySlug: scoreA.categorySlug ?? scoreB.categorySlug,
  });
  const safeMinPriceA = resolveVersusScoreMinPriceVnd(scoreA, versusCurrency);
  const safeMinPriceB = resolveVersusScoreMinPriceVnd(scoreB, versusCurrency);
  const priceSide = comparePositiveMinPrices(safeMinPriceA, safeMinPriceB);
  const priceAdvantageLabel =
    priceSide === 'A'
      ? scoreA.name
      : priceSide === 'B'
        ? scoreB.name
        : priceSide === 'equal'
          ? t('mdRowTie')
          : '-';

  // Presets and weights only where both models have a real criterion score;
  // otherwise they would change nothing, so they are not offered
  // (DOS/Rate#1556).
  const sharedCriteria = useMemo(
    () => sharedScoredCriteria(scoreA.rankCriteria, scoreB.rankCriteria),
    [scoreA.rankCriteria, scoreB.rankCriteria]
  );
  const availablePersonas = versusAvailablePersonas(sharedCriteria);
  const availableCategoryPresets = useMemo(
    () => availableCategoryUseCasePresets(catSlug, sharedCategoryCriteria),
    [catSlug, sharedCategoryCriteria]
  );
  const canWeigh =
    availablePersonas.length > 0 && availableCategoryPresets.length > 0;

  useEffect(() => {
    if (!canWeigh) {
      if (weightMode !== 'default' || showSliders) {
        const defaults = defaultCategoryWeights(catSlug);
        setWeightMode('default');
        setShowSliders(false);
        setCategoryWeights(defaults);
        replaceVersusQuery('default', defaults, []);
      }
      return;
    }
    if (
      weightMode !== 'default' &&
      (isDefaultCategoryWeights(
        catSlug,
        weightMode,
        categoryWeights,
        sharedCategoryCriteria
      ) ||
        (weightMode !== 'custom' &&
          !availableCategoryPresets.some((p) => p.id === weightMode)))
    ) {
      const defaults = defaultCategoryWeights(catSlug);
      setWeightMode('default');
      setCategoryWeights(defaults);
      replaceVersusQuery('default', defaults, sharedCategoryCriteria);
    }
  }, [
    canWeigh,
    weightMode,
    categoryWeights,
    showSliders,
    catSlug,
    availableCategoryPresets,
    sharedCategoryCriteria,
    replaceVersusQuery,
  ]);

  const hasActiveCustomWeights =
    canWeigh &&
    !isDefaultCategoryWeights(
      catSlug,
      weightMode,
      categoryWeights,
      sharedCategoryCriteria
    );

  const activePresetTitle = resolveLocalizedPresetName(
    catSlug,
    weightMode,
    locale,
    undefined,
    t('customWeightsActive')
  );

  const persona: PersonaPresetKey = useMemo(
    () =>
      hasActiveCustomWeights ? toLegacyVersusPersona(weightMode) : 'default',
    [hasActiveCustomWeights, weightMode]
  );
  const weights: CriteriaWeights = useMemo(
    () =>
      !hasActiveCustomWeights
        ? PERSONA_WEIGHTS.default
        : toLegacyCriteriaWeights(
            catSlug,
            categoryWeights,
            sharedCategoryCriteria
          ),
    [hasActiveCustomWeights, catSlug, categoryWeights, sharedCategoryCriteria]
  );

  // The same result as GET /api/v1/rate/versus (DOS/Rate#1647): the final
  // winner by the overall stars as shown, whatever weights are picked; a
  // preset or custom weights only add their own lead, shown apart.
  const versus = useMemo(
    () => computeVersusResult(scoreA, scoreB, persona, weights),
    [scoreA, scoreB, persona, weights]
  );
  const overallResult = versus.overall;
  const personaResult = versus.persona;
  const activePersona = versus.appliedPersona;
  const activeWeights = versus.appliedWeights;

  const isAutomatedSide = (sideItem: ScoredVersusItem): boolean =>
    sideItem.expertScoreOrigin === 'automated_benchmark' ||
    isRecordAutomatedBenchmarkOnly(sideItem.product);
  const isAutomatedA = isAutomatedSide(scoreA);
  const isAutomatedB = isAutomatedSide(scoreB);

  // A model with no buyer rating yet keeps its composite (expert and/or
  // criterion scores) as its overall stars; wherever they show, they say so
  // (DOS/Rate#1663, JOY 2026-11-16).
  const overallSourceLabel = (
    source: VersusOverallScoreSource | null,
    isAutomated: boolean
  ) =>
    source === 'buyers'
      ? t('overallSourceBuyers')
      : source === 'expert_criteria'
        ? t(
            isAutomated
              ? 'overallSourceAutomatedBenchmarkBadge'
              : 'overallSourceExpertBadge'
          )
        : '';
  const expertSourceNote = (
    source: VersusOverallScoreSource | null,
    name: string,
    isAutomated: boolean
  ) =>
    source === 'expert_criteria'
      ? t(
          isAutomated
            ? 'overallSourceAutomatedBenchmarkNote'
            : 'overallSourceExpertNote',
          { name }
        )
      : undefined;
  const expertSourceBadge = (
    source: VersusOverallScoreSource | null,
    name: string,
    side: 'a' | 'b',
    isAutomated: boolean
  ) =>
    source === 'expert_criteria' ? (
      <span
        className="rate-score-badge-expert"
        title={t(
          isAutomated
            ? 'overallSourceAutomatedBenchmarkNote'
            : 'overallSourceExpertNote',
          { name }
        )}
        data-testid={`versus-overall-source-${side}`}
      >
        {t(
          isAutomated
            ? 'overallSourceAutomatedBenchmarkBadge'
            : 'overallSourceExpertBadge'
        )}
      </span>
    ) : null;
  const sourceSuffix = (
    source: VersusOverallScoreSource | null,
    isAutomated: boolean
  ) =>
    source === 'expert_criteria'
      ? ` (${t(
          isAutomated
            ? 'overallSourceAutomatedBenchmarkBadge'
            : 'overallSourceExpertBadge'
        )})`
      : null;
  const expertSourceNotes = [
    {
      side: 'a',
      note: expertSourceNote(overallResult.sourceA, scoreA.name, isAutomatedA),
    },
    {
      side: 'b',
      note: expertSourceNote(overallResult.sourceB, scoreB.name, isAutomatedB),
    },
  ].filter((entry): entry is { side: string; note: string } => !!entry.note);
  // The verdict quotes the leader's score, or the level score of both: it
  // names the models whose stars come from experts/criteria or automated benchmarks.
  const verdictFallbackEntries = (
    overallResult.tie
      ? [
          {
            source: overallResult.sourceA,
            name: scoreA.name,
            isAutomated: isAutomatedA,
          },
          {
            source: overallResult.sourceB,
            name: scoreB.name,
            isAutomated: isAutomatedB,
          },
        ]
      : [
          {
            source:
              overallResult.winnerSide === 'A'
                ? overallResult.sourceA
                : overallResult.sourceB,
            name: overallResult.winner.name,
            isAutomated:
              overallResult.winnerSide === 'A' ? isAutomatedA : isAutomatedB,
          },
        ]
  ).filter((entry) => entry.source === 'expert_criteria');
  const verdictExpertNames = verdictFallbackEntries
    .filter((entry) => !entry.isAutomated)
    .map((entry) => entry.name);
  const verdictAutomatedNames = verdictFallbackEntries
    .filter((entry) => entry.isAutomated)
    .map((entry) => entry.name);

  // The criteria of the pair's category (no screen for earbuds); a side
  // without a real score reads "Chưa đủ dữ liệu", and a row wins only when
  // both sides have one (DOS/Rate#1143).
  const criterionLabels = {
    screen: t('criteriaScreen'),
    performance: t('criteriaPerformance'),
    camera: t('criteriaCamera'),
    battery: t('criteriaBattery'),
    value: t('criteriaValue'),
  };
  const noData = t('criterionNoData');
  const notRatedYet = t('notRatedYet');
  // The same rows and criterion winners as the API, on the shown stars
  // (DOS/Rate#1647).
  const criteriaRows = versusCriteriaHeadToHead(scoreA, scoreB).map((row) => ({
    key: row.key,
    label: criterionLabels[row.key],
    aVal: row.aVal,
    bVal: row.bVal,
    aWins: row.winner === 'A',
    bWins: row.winner === 'B',
    compared: row.winner != null,
  }));
  const activeCategoryWeightPct = useMemo(
    () =>
      normalizeCategoryWeights(
        catSlug,
        categoryWeights,
        canWeigh ? sharedCategoryCriteria : undefined
      ).normalizedPercent,
    [catSlug, categoryWeights, canWeigh, sharedCategoryCriteria]
  );
  const categoryCriteriaRows = versusCategoryCriteriaHeadToHead(
    scoreA,
    scoreB
  ).map((row) => ({
    key: row.key,
    label: getRatingCriterionLabel(row.criterion, locale),
    weightPercent: hasActiveCustomWeights
      ? (activeCategoryWeightPct[row.key] ?? 0)
      : row.criterion.weight,
    aVal: row.aVal,
    bVal: row.bVal,
    aWins: row.winner === 'A',
    bWins: row.winner === 'B',
    compared: row.winner != null,
  }));
  const criterionCell = (
    v: number | null,
    isAutomatedSide = false,
    criterionKey?: string
  ) =>
    v != null
      ? formatStarsText(v, locale)
      : isAutomatedSide &&
          criterionKey &&
          isSubjectiveAutomatedBenchmarkCriterion(catSlug, criterionKey)
        ? notRatedYet
        : noData;
  const hasAnyCriterionScore = categoryCriteriaRows.some(
    (row) => row.aVal != null || row.bVal != null
  );
  const showAutomatedSubjectiveCriteriaRows =
    (isAutomatedA || isAutomatedB) &&
    hasSubjectiveAutomatedBenchmarkCriteria(catSlug) &&
    categoryCriteriaRows.length > 0;
  const visibleCategoryCriteriaRows =
    hasAnyCriterionScore || showAutomatedSubjectiveCriteriaRows
      ? categoryCriteriaRows.map((r) => ({
          key: r.key,
          label: r.label,
          weightPercent:
            typeof r.weightPercent === 'number' &&
            Number.isFinite(r.weightPercent)
              ? r.weightPercent
              : 0,
          aVal: r.aVal,
          bVal: r.bVal,
          aWins: r.aWins,
          bWins: r.bWins,
          compared: r.compared,
        }))
      : [];
  const legacyExportCriteriaRows = criteriaRows.some(
    (r) => r.aVal != null || r.bVal != null
  )
    ? criteriaRows.map((r) => ({
        key: r.key,
        label: r.label,
        weightPercent: activeWeights[r.key] ?? 0,
        aVal: r.aVal,
        bVal: r.bVal,
        aWins: r.aWins,
        bWins: r.bWins,
        compared: r.compared,
      }))
    : [];
  const exportCriteriaRows =
    catSlug === 'smartphones'
      ? criteriaRows.map((r) => ({
          key: r.key,
          label: r.label,
          weightPercent: activeWeights[r.key] ?? 0,
          aVal: r.aVal,
          bVal: r.bVal,
          aWins: r.aWins,
          bWins: r.bWins,
          compared: r.compared,
        }))
      : visibleCategoryCriteriaRows.length > 0
        ? visibleCategoryCriteriaRows
        : legacyExportCriteriaRows;

  const personaLabels: Partial<Record<PersonaPresetKey, string>> & {
    custom: string;
  } = {
    default: t('personaDefault'),
    photography: t('personaPhotography'),
    gaming: t('personaGaming'),
    endurance: t('personaEndurance'),
    business: activePresetTitle,
    value_hunter: t('personaValueHunter'),
    custom: t('customWeightsActive'),
    ...(hasActiveCustomWeights ? { [activePersona]: activePresetTitle } : {}),
  };

  const customWeightedPair = useMemo(() => {
    if (!hasActiveCustomWeights) return null;
    const resA = computeCustomWeightedScore5(
      catSlug,
      catScoresA,
      categoryWeights,
      {
        onlyCriteria: sharedCategoryCriteria,
        officialScore5: overallResult.finalA,
      }
    );
    const resB = computeCustomWeightedScore5(
      catSlug,
      catScoresB,
      categoryWeights,
      {
        onlyCriteria: sharedCategoryCriteria,
        officialScore5: overallResult.finalB,
      }
    );
    if (resA.customScore5 == null || resB.customScore5 == null) return null;
    const isTie = resA.customScore5 === resB.customScore5;
    const gap = roundScore(Math.abs(resA.customScore5 - resB.customScore5), 2);
    const leadSide: 'A' | 'B' =
      resA.customScore5 >= resB.customScore5 ? 'A' : 'B';
    const leadItem = leadSide === 'A' ? scoreA : scoreB;
    const leadScore = leadSide === 'A' ? resA.customScore5 : resB.customScore5;
    return {
      scoreA5: resA.customScore5,
      scoreB5: resB.customScore5,
      isTie,
      leadSide,
      leadSlug: leadItem.slug,
      leadName: leadItem.name,
      leadScore5: leadScore,
      delta5: gap,
    };
  }, [
    hasActiveCustomWeights,
    catSlug,
    catScoresA,
    catScoresB,
    categoryWeights,
    sharedCategoryCriteria,
    overallResult.finalA,
    overallResult.finalB,
    scoreA,
    scoreB,
  ]);

  const handleCopy1v1Markdown = async () => {
    if (typeof window === 'undefined') return;
    await runGuardedVersusCopy(
      async () => {
        const clipboard = readSafeVersusClipboard();
        if (!clipboard) return false;
        const safeAuditUrl = readSafeVersusAuditUrl();
        const sigA = getRadarSignal(radarIndex, scoreA.slug);
        const sigB = getRadarSignal(radarIndex, scoreB.slug);
        const safeNameA = sanitizeVersusMarkdownCell(scoreA.name);
        const safeNameB = sanitizeVersusMarkdownCell(scoreB.name);
        const safeWinnerName = sanitizeVersusMarkdownCell(
          overallResult.winner.name
        );
        const safePriceAdv = sanitizeVersusMarkdownCell(priceAdvantageLabel);
        const { summaryBullet, weightedScoreRow } =
          formatVersusWeightedMarkdown(overallResult, safeWinnerName, {
            tie1v1Badge: t('tie1v1Badge'),
            mdTieLine: (score) => t('mdTieLine', { score }),
            valNoReviews: t('valNoReviews'),
            mdLeadingDevice: t('mdLeadingDevice'),
            mdScoreDelta: (delta) =>
              t('mdScoreDelta', {
                delta: formatStarsText(Number(delta), locale),
              }),
            mdRowWeightedScore: t('mdRowWeightedScore'),
            mdRowTie: t('mdRowTie'),
            expertSourceTag: t('overallSourceExpertBadge'),
            expertSourceTagA: t(
              isAutomatedA
                ? 'overallSourceAutomatedBenchmarkBadge'
                : 'overallSourceExpertBadge'
            ),
            expertSourceTagB: t(
              isAutomatedB
                ? 'overallSourceAutomatedBenchmarkBadge'
                : 'overallSourceExpertBadge'
            ),
          });
        const customMdBullet = customWeightedPair
          ? `- **${sanitizeVersusMarkdownCell(t('yourCustomScoreLabel'))} (${sanitizeVersusMarkdownCell(activePresetTitle)}):** ${
              customWeightedPair.isTie
                ? t('customWinnerTie', {
                    preset: sanitizeVersusMarkdownCell(activePresetTitle),
                    score: formatStarsText(
                      customWeightedPair.leadScore5,
                      locale,
                      2
                    ),
                  })
                : t('customWinnerSummary', {
                    preset: sanitizeVersusMarkdownCell(activePresetTitle),
                    winner: sanitizeVersusMarkdownCell(
                      customWeightedPair.leadName
                    ),
                    score: formatStarsText(
                      customWeightedPair.leadScore5,
                      locale,
                      2
                    ),
                    delta: formatStarsText(
                      customWeightedPair.delta5,
                      locale,
                      2
                    ),
                  })
            }`
          : personaLead
            ? `- ${t(
                personaLead.key,
                personaLead.key === 'versusPersonaLead'
                  ? {
                      ...personaLead.values,
                      winner: sanitizeVersusMarkdownCell(
                        personaResult?.winner.name
                      ),
                    }
                  : personaLead.values
              )}`
            : null;
        const lines = [
          `### ${t('md1v1Heading', { nameA: safeNameA, nameB: safeNameB })}`,
          summaryBullet,
          ...(customMdBullet ? [customMdBullet] : []),
          ...(safeAuditUrl
            ? [`- **${t('mdAuditUrl')}:** ${safeAuditUrl}`]
            : []),
          '',
          `| ${t('mdColCriterion')} | ${safeNameA} | ${safeNameB} | ${t('mdColAdvantage')} |`,
          `| --- | --- | --- | --- |`,
          weightedScoreRow,
          ...exportCriteriaRows.map((r) => {
            const winName = !r.compared
              ? '-'
              : r.aWins
                ? safeNameA
                : r.bWins
                  ? safeNameB
                  : sanitizeVersusMarkdownCell(t('mdRowTie'));
            return `| ${sanitizeVersusMarkdownCell(r.label)} | ${sanitizeVersusMarkdownCell(criterionCell(r.aVal, isAutomatedA, r.key))} | ${sanitizeVersusMarkdownCell(criterionCell(r.bVal, isAutomatedB, r.key))} | ${winName} |`;
          }),
          buildVersusMarkdownMinPriceRow(
            t('mdRowMinPrice'),
            safeMinPriceA,
            safeMinPriceB,
            safePriceAdv,
            locale,
            versusCurrency
          ),
          `| **${t('mdRowDealRadar')}** | ${radarMarkdownCell(sigA, locale)} | ${radarMarkdownCell(sigB, locale)} | ${sigA.verdict === 'genuine_deal' ? safeNameA : sigB.verdict === 'genuine_deal' ? safeNameB : '-'} |`,
        ];
        return writeVersusTextToClipboard(clipboard, lines.join('\n'));
      },
      {
        mountedRef,
        seqRef: copySeqRef,
        timerRef: copyTimerRef,
        setCopied: setCopiedVerdict,
      }
    );
  };

  const handleDownloadVersusCsv = () => {
    if (typeof window === 'undefined') return;
    try {
      const sigA = getRadarSignal(radarIndex, scoreA.slug);
      const sigB = getRadarSignal(radarIndex, scoreB.slug);
      const cellsA = radarCsvCells(sigA);
      const cellsB = radarCsvCells(sigB);
      const headers = [
        t('csvColCriterion'),
        t('csvColWeight'),
        scoreA.name,
        scoreB.name,
        t('csvColAdvantage'),
      ];
      const shownA = displayedScore5(overallResult.finalA);
      const shownB = displayedScore5(overallResult.finalB);
      const expertStarsA = expertScore10ToStars5(scoreA.expertScore10);
      const expertStarsB = expertScore10ToStars5(scoreB.expertScore10);
      const rows: Array<Array<string | number>> = [
        [
          t('csvRowWeightedScore5'),
          '-',
          shownA > 0 ? formatScoreFixed(shownA, 1) : '',
          shownB > 0 ? formatScoreFixed(shownB, 1) : '',
          shownA <= 0 && shownB <= 0
            ? '-'
            : overallResult.tie
              ? t('mdRowTie')
              : overallResult.winner.name,
        ],
        // Where each overall score comes from (DOS/Rate#1663).
        [
          t('csvRowOverallSource'),
          '-',
          overallSourceLabel(overallResult.sourceA, isAutomatedA),
          overallSourceLabel(overallResult.sourceB, isAutomatedB),
          '-',
        ],
        // The lead under the picked weights, apart from the overall row.
        ...(customWeightedPair
          ? [
              [
                `${t('yourCustomScoreLabel')} (${activePresetTitle})`,
                100,
                formatScoreFixed(customWeightedPair.scoreA5, 2),
                formatScoreFixed(customWeightedPair.scoreB5, 2),
                customWeightedPair.isTie
                  ? t('mdRowTie')
                  : customWeightedPair.leadName,
              ],
            ]
          : personaResult
            ? [
                [
                  personaLabels[activePersona] ?? personaLabels.custom,
                  100,
                  formatScoreFixed(displayedScore5(personaResult.finalA), 1),
                  formatScoreFixed(displayedScore5(personaResult.finalB), 1),
                  personaResult.tie ? t('mdRowTie') : personaResult.winner.name,
                ],
              ]
            : []),
        ...exportCriteriaRows.map((r) => [
          r.label,
          r.weightPercent,
          r.aVal != null ? formatScoreFixed(r.aVal, 1) : '',
          r.bVal != null ? formatScoreFixed(r.bVal, 1) : '',
          !r.compared
            ? ''
            : r.aWins
              ? scoreA.name
              : r.bWins
                ? scoreB.name
                : t('mdRowTie'),
        ]),
        [
          t(
            (expertStarsA != null || expertStarsB != null) &&
              (expertStarsA == null || isAutomatedA) &&
              (expertStarsB == null || isAutomatedB)
              ? 'csvRowAutomatedBenchmarkScore'
              : 'csvRowExpertScore10'
          ),
          '-',
          expertStarsA != null ? formatScoreFixed(expertStarsA, 1) : '',
          expertStarsB != null ? formatScoreFixed(expertStarsB, 1) : '',
          expertStarsA != null && expertStarsB != null
            ? expertStarsA > expertStarsB
              ? scoreA.name
              : expertStarsB > expertStarsA
                ? scoreB.name
                : t('mdRowTie')
            : expertStarsA != null
              ? scoreA.name
              : expertStarsB != null
                ? scoreB.name
                : '-',
        ],
        [
          t('csvRowMinPriceVnd'),
          '-',
          safeMinPriceA > 0 ? safeMinPriceA : '',
          safeMinPriceB > 0 ? safeMinPriceB : '',
          priceAdvantageLabel,
        ],
        [
          t('mdRowDealRadar'),
          '-',
          radarLabel(sigA, 0, locale),
          radarLabel(sigB, 0, locale),
          sigA.verdict === 'genuine_deal'
            ? scoreA.name
            : sigB.verdict === 'genuine_deal'
              ? scoreB.name
              : '-',
        ],
        ...RADAR_CSV_HEADERS.map((hdr, idx) => [
          hdr,
          '-',
          cellsA[idx] ?? '',
          cellsB[idx] ?? '',
          '-',
        ]),
      ];
      const csvContent = `\uFEFF${[
        headers.map(escapeCsvCell).join(','),
        ...rows.map((r) => r.map(escapeCsvCell).join(',')),
      ].join('\n')}`;
      downloadRevokerRef.current ??= createVersusDeferredObjectUrlRevoker();
      triggerVersusBlobDownload(
        csvContent,
        'text/csv;charset=utf-8;',
        `rate-1v1-${sanitizeVersusExportSlug(scoreA.slug)}-vs-${sanitizeVersusExportSlug(scoreB.slug)}.csv`,
        { revoker: downloadRevokerRef.current }
      );
    } catch {
      // Ignore CSV export errors
    }
  };

  const handleDownloadVersusJson = () => {
    if (typeof window === 'undefined') return;
    try {
      const sigA = getRadarSignal(radarIndex, scoreA.slug);
      const sigB = getRadarSignal(radarIndex, scoreB.slug);
      const safeSlugA = sanitizeVersusExportSlug(scoreA.slug);
      const safeSlugB = sanitizeVersusExportSlug(scoreB.slug);
      const shownA = displayedScore5(overallResult.finalA);
      const shownB = displayedScore5(overallResult.finalB);
      const payload = {
        source: 'Rate 1v1 Versus Scoreboard',
        versusSlug: `${safeSlugA}-vs-${safeSlugB}`,
        persona: activePersona,
        weights: activeWeights,
        useCaseMode: weightMode,
        categoryWeights: normalizeCategoryWeights(
          catSlug,
          categoryWeights,
          sharedCategoryCriteria
        ).normalizedPercent,
        customWeightedResult: customWeightedPair
          ? {
              tie: customWeightedPair.isTie,
              winnerSlug: customWeightedPair.isTie
                ? null
                : sanitizeVersusExportSlug(customWeightedPair.leadSlug),
              winnerName: customWeightedPair.isTie
                ? null
                : customWeightedPair.leadName,
              scoreA5: customWeightedPair.scoreA5,
              scoreB5: customWeightedPair.scoreB5,
              delta5: customWeightedPair.delta5,
            }
          : null,
        exportedAt: new Date().toISOString(),
        tie: overallResult.tie,
        winner: overallResult.tie
          ? null
          : {
              slug: sanitizeVersusExportSlug(overallResult.winner.slug),
              name: overallResult.winner.name,
              scoreDelta5:
                overallResult.delta != null
                  ? Number(overallResult.delta)
                  : null,
            },
        productA: {
          slug: safeSlugA,
          name: scoreA.name,
          brand: scoreA.brand,
          weightedScore5: shownA > 0 ? shownA : null,
          // As the API's `overall_score_source` (DOS/Rate#1663).
          overallScoreSource: overallResult.sourceA,
          currency: versusCurrency,
          expertScore10: scoreA.expertScore10,
          ...(scoreA.expertScoreOrigin
            ? { expertScoreOrigin: scoreA.expertScoreOrigin }
            : {}),
          minPrice: safeMinPriceA,
          minPriceVnd: safeMinPriceA,
          dealRadar: radarExportFields(sigA),
        },
        productB: {
          slug: safeSlugB,
          name: scoreB.name,
          brand: scoreB.brand,
          weightedScore5: shownB > 0 ? shownB : null,
          overallScoreSource: overallResult.sourceB,
          currency: versusCurrency,
          expertScore10: scoreB.expertScore10,
          ...(scoreB.expertScoreOrigin
            ? { expertScoreOrigin: scoreB.expertScoreOrigin }
            : {}),
          minPrice: safeMinPriceB,
          minPriceVnd: safeMinPriceB,
          dealRadar: radarExportFields(sigB),
        },
        // The lead under the picked preset or weights; never the winner.
        personaResult: personaResult
          ? {
              tie: personaResult.tie,
              winnerSlug: personaResult.tie
                ? null
                : sanitizeVersusExportSlug(personaResult.winner.slug),
              scoreA5: displayedScore5(personaResult.finalA) || null,
              scoreB5: displayedScore5(personaResult.finalB) || null,
            }
          : null,
        criteriaBreakdown: criteriaRows.map((r) => ({
          key: r.key,
          label: r.label,
          weightPercent: activeWeights[r.key],
          scoreA: r.aVal,
          scoreB: r.bVal,
        })),
        categoryCriteriaBreakdown: visibleCategoryCriteriaRows.map((r) => {
          const isSubjRow = isSubjectiveAutomatedBenchmarkCriterion(
            catSlug,
            r.key
          );
          return {
            key: r.key,
            label: r.label,
            weightPercent: r.weightPercent,
            scoreA: r.aVal,
            scoreB: r.bVal,
            emptyStateA:
              r.aVal != null
                ? null
                : isAutomatedA && isSubjRow
                  ? notRatedYet
                  : noData,
            emptyStateB:
              r.bVal != null
                ? null
                : isAutomatedB && isSubjRow
                  ? notRatedYet
                  : noData,
          };
        }),
      };
      const jsonContent = serializeVersusJsonExport(payload);
      if (!jsonContent) return;
      downloadRevokerRef.current ??= createVersusDeferredObjectUrlRevoker();
      triggerVersusBlobDownload(
        jsonContent,
        'application/json;charset=utf-8;',
        `rate-1v1-${safeSlugA}-vs-${safeSlugB}.json`,
        { revoker: downloadRevokerRef.current }
      );
    } catch {
      // Ignore JSON export errors
    }
  };

  // The final verdict reads the overall stars, so it names no weights.
  const verdict = versusVerdictFor(
    overallResult,
    scoreA.slug,
    'default',
    personaLabels,
    locale
  );
  // The lead under the picked preset or weights, apart from the verdict.
  const personaLead = versusPersonaLeadCopy(
    personaResult,
    scoreA.slug,
    activePersona,
    personaLabels,
    locale
  );

  const comboCartHref = useMemo(
    () =>
      buildWatchlistComboHref([scoreA.slug, scoreB.slug], {
        minItems: 2,
      }),
    [scoreA.slug, scoreB.slug]
  );

  const actionButtons = (
    <>
      {comboCartHref && (
        <Button
          variant="outline"
          size="sm"
          wrap
          asChild
          className="min-h-[44px] sm:min-h-9"
        >
          <IntentLink href={comboCartHref} data-testid="versus-combo-cart-link">
            {t('comboCartBtn', { count: 2 })}
          </IntentLink>
        </Button>
      )}
      <Button
        type="button"
        variant="warning"
        size="sm"
        wrap
        className="min-h-[44px] sm:min-h-9"
        onClick={handleCopy1v1Markdown}
      >
        {copiedVerdict ? t('copied1v1Markdown') : t('copy1v1VerdictBtn')}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        wrap
        className="min-h-[44px] sm:min-h-9"
        onClick={handleDownloadVersusCsv}
        data-testid="versus-export-csv-btn"
      >
        CSV
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        wrap
        className="min-h-[44px] sm:min-h-9"
        onClick={handleDownloadVersusJson}
        data-testid="versus-export-json-btn"
      >
        JSON
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        wrap
        className="min-h-[44px] sm:min-h-9"
        onClick={() => setSwapped((prev) => !prev)}
        aria-pressed={swapped}
        data-testid="versus-swap-btn"
        title={t('swapDevicesTitle')}
      >
        ⇄ {t('swapAbBtn')}
      </Button>
    </>
  );

  return (
    <>
      <Suspense fallback={null}>
        <VersusUrlWeightsSync
          categorySlug={catSlug}
          onSync={handleUrlWeightsSync}
        />
      </Suspense>
      {/* The verdict names the final winner by the overall stars; the
          picked weights only add their own lead below (DOS/Rate#1647). */}
      <p
        className="mt-[0px]! mb-[24px]! text-[13px]! leading-[1.5]! text-fg-secondary!"
        data-testid="versus-verdict"
        aria-live="polite"
      >
        {/* Narrows the values to each key's own placeholders. */}
        {verdict.key === 'versusAutoVerdictNoScore'
          ? t(verdict.key)
          : verdict.key === 'versusAutoVerdictTie'
            ? t(verdict.key, verdict.values)
            : t(verdict.key, verdict.values)}
        {verdict.weightsLabel &&
          ` ${t('versusVerdictWeights', { weights: verdict.weightsLabel })}`}
        {verdictExpertNames.length > 0 &&
          ` ${t('versusVerdictExpertSource', { name: verdictExpertNames.join(', ') })}`}
        {verdictAutomatedNames.length > 0 &&
          ` ${t('versusVerdictAutomatedBenchmarkSource', { name: verdictAutomatedNames.join(', ') })}`}
        {personaLead && !customWeightedPair && (
          <span className="mt-[4px] block" data-testid="versus-persona-lead">
            {t(personaLead.key, personaLead.values)}
          </span>
        )}
      </p>
      <Card className="rate-scoreboard-dark p-[16px] text-[13px] md:p-[24px]">
        {/* Top Action & RTINGS-Style Category Use-Case Filter Strip (#1864) */}
        <div className="mb-[16px] border-b border-border-strong pb-[16px]">
          <UseCaseWeightBar
            categorySlug={catSlug}
            availableCriteria={canWeigh ? sharedCategoryCriteria : []}
            mode={weightMode}
            weights={categoryWeights}
            showSliders={showSliders}
            onToggleSliders={() => setShowSliders((prev) => !prev)}
            onSelectPreset={selectUseCasePreset}
            onUpdateWeight={updateCategoryWeight}
            onReset={resetVersusWeights}
            locale={locale}
            variant="dark"
            groupLabelId={useCaseLabelId}
            slidersPanelId={slidersPanelId}
            trailingActions={actionButtons}
            testIdPrefix="versus-weights"
            copy={{
              groupLabel: t('useCaseLabel'),
              customizeBtn: t('customWeightsBtn'),
              customActiveBadge: t('customWeightsActive'),
              resetBtn: t('resetWeightsBtn'),
              normalizedSummaryPrefix: t('normalizedWeightsPrefix'),
              officialKeepNote: t('officialScoreKeepNote'),
            }}
          />
        </div>

        {/* Dynamic 1v1 Official Winner Banner (#1531 D3) */}
        <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-good-fg/35 bg-status-good-bg p-[16px]">
          <div>
            <Badge
              variant="success"
              className="mr-[8px] max-w-full whitespace-normal"
            >
              {overallResult.tie ? t('tie1v1Badge') : t('leading1v1Badge')}
            </Badge>
            {hasActiveCustomWeights && (
              <span
                className="mr-[8px] font-semibold text-fg-secondary"
                data-testid="versus-official-score-label"
              >
                {t('officialRateScoreLabel')}:
              </span>
            )}
            {overallResult.tie ? (
              <span className="text-fg-secondary">
                {overallResult.bothScored
                  ? t('tieDeltaNote')
                  : t('valNoReviews')}
              </span>
            ) : (
              <>
                <strong className="text-[14px] text-fg-primary">
                  {overallResult.winner.name}
                </strong>
                {overallResult.delta != null && (
                  <span className="ml-[8px] text-fg-secondary">
                    {t('leadingDeltaNote', {
                      delta: formatStarsText(
                        Number(overallResult.delta),
                        locale
                      ),
                    })}
                  </span>
                )}
              </>
            )}
          </div>
          <div className="rate-tabular font-bold text-ink-warning">
            {scoreA.name}: {summaryScore(overallResult.finalA)}
            {sourceSuffix(overallResult.sourceA, isAutomatedA)} • {scoreB.name}:{' '}
            {summaryScore(overallResult.finalB)}
            {sourceSuffix(overallResult.sourceB, isAutomatedB)}
          </div>
        </div>

        {/* Personalized Custom-Weight Score Callout (#1864, #1531 D3/D9) */}
        <div role="status" aria-live="polite">
          {customWeightedPair && (
            <div
              data-testid="versus-custom-score-banner"
              className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/45 bg-status-warn-bg p-[16px]"
            >
              <div>
                <Badge
                  variant="warning"
                  className="mr-[8px] max-w-full font-bold whitespace-normal"
                >
                  {t('yourCustomScoreLabel')}
                </Badge>
                <span className="text-fg-primary">
                  {customWeightedPair.isTie
                    ? t('customWinnerTie', {
                        preset: activePresetTitle,
                        score: formatStarsText(
                          customWeightedPair.leadScore5,
                          locale,
                          2
                        ),
                      })
                    : t('customWinnerSummary', {
                        preset: activePresetTitle,
                        winner: customWeightedPair.leadName,
                        score: formatStarsText(
                          customWeightedPair.leadScore5,
                          locale,
                          2
                        ),
                        delta: formatStarsText(
                          customWeightedPair.delta5,
                          locale,
                          2
                        ),
                      })}
                </span>
              </div>
              <div
                data-testid="versus-custom-score-stars"
                className="rate-tabular flex flex-wrap items-center gap-[8px] font-bold text-ink-warning"
              >
                <span>{scoreA.name}:</span>
                <StarRating
                  value={customWeightedPair.scoreA5}
                  digits={2}
                  size="sm"
                />
                <span aria-hidden="true">•</span>
                <span>{scoreB.name}:</span>
                <StarRating
                  value={customWeightedPair.scoreB5}
                  digits={2}
                  size="sm"
                />
              </div>
            </div>
          )}
        </div>

        {/* Product Headers */}
        <div className="mb-[16px] grid grid-cols-12 items-center gap-[12px] border-b border-border-strong pb-[16px]">
          <div className="col-span-5">
            <IntentLink
              href={scoreA.productHref}
              data-slot="link"
              className="inline-flex min-h-[24px] items-center text-[16px] font-bold text-fg-primary no-underline transition-colors hover:text-ink-primary"
            >
              {scoreA.name}
            </IntentLink>
            <div className="mt-[4px] flex flex-wrap gap-[8px]">
              <StarRating value={overallResult.finalA} variant="single" />
              {expertSourceBadge(
                overallResult.sourceA,
                scoreA.name,
                'a',
                isAutomatedA
              )}
              <ExpertStarRating
                score10={scoreA.expertScore10}
                count={
                  scoreA.expertReviewCount && scoreA.expertReviewCount > 0
                    ? scoreA.expertReviewCount
                    : undefined
                }
                size="sm"
                variant="single"
                emptyLabel={t('labScorePending')}
                isAutomatedBenchmark={isAutomatedA}
              />
            </div>
          </div>
          <div className="col-span-2 text-center">
            <Badge variant="brand" className="px-[12px] py-[6px] font-bold">
              VS
            </Badge>
          </div>
          <div className="col-span-5 text-right">
            <IntentLink
              href={scoreB.productHref}
              data-slot="link"
              className="inline-flex min-h-[24px] items-center text-[16px] font-bold text-fg-primary no-underline transition-colors hover:text-ink-primary"
            >
              {scoreB.name}
            </IntentLink>
            <div className="mt-[4px] flex flex-wrap justify-end gap-[8px]">
              <StarRating value={overallResult.finalB} variant="single" />
              {expertSourceBadge(
                overallResult.sourceB,
                scoreB.name,
                'b',
                isAutomatedB
              )}
              <ExpertStarRating
                score10={scoreB.expertScore10}
                count={
                  scoreB.expertReviewCount && scoreB.expertReviewCount > 0
                    ? scoreB.expertReviewCount
                    : undefined
                }
                size="sm"
                variant="single"
                emptyLabel={t('labScorePending')}
                isAutomatedBenchmark={isAutomatedB}
              />
            </div>
          </div>
        </div>

        {/* A model with no buyer rating shows its composite as its stars,
            and says so (DOS/Rate#1663). */}
        {expertSourceNotes.length > 0 && (
          <div
            className="mb-[16px] text-ink-warning"
            data-testid="versus-overall-source-note"
          >
            {expertSourceNotes.map(({ side, note }) => (
              <div key={side}>{note}</div>
            ))}
          </div>
        )}

        {/* Category-Driven Criteria Dual Progress Bar Comparison Rows */}
        {!hasAnyCriterionScore && !showAutomatedSubjectiveCriteriaRows ? (
          <div
            data-testid="versus-criteria-empty"
            className="mt-[8px] rounded-[8px] border border-border-subtle bg-surface/40 px-[12px] py-[10px] text-[13px] text-fg-secondary"
          >
            {t('criteriaSourceExpert')}: {noData}
          </div>
        ) : (
          <>
            <div className="mt-[8px] text-fg-secondary">
              {t('criteriaSourceExpert')}
            </div>
            {categoryCriteriaRows.map((row) => {
              const { aWins, bWins } = row;
              const isSubjRow = isSubjectiveAutomatedBenchmarkCriterion(
                catSlug,
                row.key
              );
              const emptyLabelA =
                isAutomatedA && isSubjRow ? notRatedYet : noData;
              const emptyLabelB =
                isAutomatedB && isSubjRow ? notRatedYet : noData;
              const aPct = Math.min(
                100,
                Math.round(((row.aVal ?? 0) / 5) * 100)
              );
              const bPct = Math.min(
                100,
                Math.round(((row.bVal ?? 0) / 5) * 100)
              );
              return (
                <div
                  key={row.key}
                  className="grid grid-cols-12 items-center gap-[8px] border-b border-border-subtle py-[8px]"
                >
                  <div className="col-span-4">
                    <div className="flex items-center gap-[8px]">
                      <span
                        className={`rate-tabular font-bold ${
                          aWins ? 'text-ink-success' : 'text-fg-secondary'
                        }`}
                      >
                        <StarRating
                          value={row.aVal}
                          size="sm"
                          variant="single"
                          emptyLabel={emptyLabelA}
                        />
                        {aWins && (
                          <span aria-hidden="true" className="ml-[4px]">
                            ✓
                          </span>
                        )}
                      </span>
                      <div className="hidden h-[6px] flex-1 overflow-hidden rounded-[6px] bg-border-strong/60 md:flex">
                        <div
                          className={`h-full ${
                            aWins ? 'bg-ink-success' : 'bg-fg-muted'
                          }`}
                          style={{
                            width: `${aPct}%`,
                            visibility: row.aVal != null ? undefined : 'hidden',
                          }}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="col-span-4 text-center font-semibold text-fg-primary">
                    {row.label}{' '}
                    <span className="rate-tabular text-fg-secondary">
                      ({formatPercent(row.weightPercent, locale)})
                    </span>
                  </div>
                  <div className="col-span-4 text-right">
                    <div className="flex items-center justify-end gap-[8px]">
                      <div className="hidden h-[6px] flex-1 justify-end overflow-hidden rounded-[6px] bg-border-strong/60 md:flex">
                        <div
                          className={`h-full ${
                            bWins ? 'bg-ink-success' : 'bg-fg-muted'
                          }`}
                          style={{
                            width: `${bPct}%`,
                            visibility: row.bVal != null ? undefined : 'hidden',
                          }}
                        />
                      </div>
                      <span
                        className={`rate-tabular font-bold ${
                          bWins ? 'text-ink-success' : 'text-fg-secondary'
                        }`}
                      >
                        {bWins && (
                          <span aria-hidden="true" className="mr-[4px]">
                            ✓
                          </span>
                        )}
                        <StarRating
                          value={row.bVal}
                          size="sm"
                          variant="single"
                          emptyLabel={emptyLabelB}
                        />
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </>
        )}

        {/* 1v1 Live Deal Radar & Fake-Sale Trap Comparison Row */}
        <div
          data-testid="versus-radar-row"
          className="mt-[8px] grid grid-cols-12 items-center gap-[8px] border-t border-border-strong pt-[16px]"
        >
          <div className="col-span-4">
            <RadarBadge
              signal={getRadarSignal(radarIndex, scoreA.slug)}
              minSpreadPct={Infinity}
              emptyFallback={
                <Badge
                  variant="secondary"
                  className="rate-tabular max-w-full whitespace-normal"
                >
                  {t('price60dStable')}
                </Badge>
              }
            />
          </div>
          <div className="col-span-4 text-center font-semibold text-ink-warning">
            {t('radarRowTitle')}
          </div>
          <div className="col-span-4 text-right">
            <RadarBadge
              signal={getRadarSignal(radarIndex, scoreB.slug)}
              minSpreadPct={Infinity}
              emptyFallback={
                <Badge
                  variant="secondary"
                  className="rate-tabular max-w-full whitespace-normal"
                >
                  {t('price60dStable')}
                </Badge>
              }
            />
          </div>
        </div>
      </Card>
      <LazyVersusAiTimingVerdict
        itemA={{
          slug: scoreA.slug,
          name: scoreA.name,
          brand: scoreA.brand,
          categorySlug: scoreA.categorySlug,
          categoryPath: scoreA.categoryPath,
          thumbnail: scoreA.thumbnail || null,
          minPrice: safeMinPriceA,
          entityType: scoreA.product?.entity_type,
          currency: resolveListingPriceCurrency({
            master: scoreA.product,
            categorySlug: scoreA.categorySlug,
          }),
        }}
        itemB={{
          slug: scoreB.slug,
          name: scoreB.name,
          brand: scoreB.brand,
          categorySlug: scoreB.categorySlug,
          categoryPath: scoreB.categoryPath,
          thumbnail: scoreB.thumbnail || null,
          minPrice: safeMinPriceB,
          entityType: scoreB.product?.entity_type,
          currency: resolveListingPriceCurrency({
            master: scoreB.product,
            categorySlug: scoreB.categorySlug,
          }),
        }}
        locale={locale}
      />
    </>
  );
}
