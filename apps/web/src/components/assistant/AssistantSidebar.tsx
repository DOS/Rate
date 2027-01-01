'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type SyntheticEvent,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import {
  getCompareTray,
  isCanonicalTrayCategorySlug,
  sanitizeTraySlug,
  subscribeCompareTray,
  toggleCompareTrayItem,
  type CompareTrayItem,
} from '@/components/compare/compare-tray';
import { resolveCompareQuickToggleA11y } from '@/components/compare/CompareQuickToggle';
import {
  MIN_WATCHLIST_TARGET_PRICE,
  MIN_WATCHLIST_TARGET_PRICE_PCT,
  computeWatchlistTargetPrice,
  getWatchlist,
  removeWatchlistItem,
  sanitizeWatchlistBuyerRating,
  sanitizeWatchlistPrice,
  sanitizeWatchlistReviewCount,
  sanitizeWatchlistSlug,
  subscribeWatchlist,
  upsertWatchlistItem,
} from '@/components/watchlist/watchlist-store';
import { resolveWatchlistQuickToggleA11y } from '@/components/watchlist/WatchlistQuickToggle';
import { buildAiDealHuntBridgeHref } from '@/lib/ai-deal-hunt-bridge';
import {
  buildWatchlistComboHref,
  isValidComboSlugToken,
} from '@/lib/combo-cart-links';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import {
  isPointerOutsideDialog,
  safeCloseNativeModalDialog,
  supportsNativeDialogClosedBy,
} from '@/components/ui/dialog';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  versusHref,
} from '@/lib/item-compare';
import {
  isOfferCurrent,
  toOfferAvailability,
} from '@/lib/product-market-stats';
import { usePathname } from '@/lib/navigation';
import {
  MAX_VALID_VND_PRICE,
  isNonRetailCategoryOrEntity,
} from '@/lib/category-entity-slugs';
import { resolveListingPriceCurrency } from '@/lib/listing-price-currency';
import { hasActiveShoppingIntentCriteria } from '@/components/watchlist/shopping-intent-store';
import type {
  ShoppingIntentCriteria,
  ShoppingIntentSummaryChip,
} from '@/lib/shopping-intent-types';
import {
  ASSISTANT_INTENT_BUDGET_STEP_VND,
  ASSISTANT_INTENT_MIN_BUDGET_VND,
  MAX_ASSISTANT_INTENT_QUERY_LEN,
  adjustAssistantIntentBudget,
  buildActiveAssistantIntentHandoffHref,
  extractLatestAssistantShoppingQuery,
  getAssistantIntentCopy,
  normalizeAssistantIntentLocale,
  parseAssistantShoppingIntent,
  removeAssistantIntentChip,
  sanitizeAssistantIntentQuery,
  saveAssistantShoppingIntent,
  syncAssistantIntentPreviewChips,
  type AssistantIntentCallerTier,
  type AssistantIntentParseErrorKind,
  type AssistantIntentParseResult,
} from './assistant-intent-handoff';
import { parseVerifiedObservedAtIso } from './assistant-citation-freshness';
import {
  AssistantActionCard,
  AssistantUrlAuditPanel,
} from './AssistantActionCard';
import {
  ASSISTANT_BUY_OR_WAIT_TIMEOUT_MS,
  detectInspectableEcommerceUrl,
  extractAssistantActionCardData,
  extractRateRetailSlugFromCard,
  getCachedBuyOrWait,
  isRetailBuyOrWaitCategorySlug,
  parseBuyOrWaitEnvelope,
  parseInspectMiniAuditPayload,
  setCachedBuyOrWait,
  type AssistantBuyOrWaitData,
  type AssistantDealBadgeKind,
  type DetectedInspectableUrl,
  type InspectMiniAuditResult,
} from './assistant-action-cards';
import {
  areAssistantContextsEqual,
  extractAssistantPageContext,
  getAssistantContextLabel,
  getAssistantQuickPrompts,
  subscribeAssistantLocationChange,
  toAssistantRequestPageContext,
  type AssistantPageContext,
} from './assistant-context';
import {
  AssistantMarkdown,
  sanitizeAssistantLinkUrl,
} from './assistant-markdown';
import {
  ASSISTANT_DESKTOP_MIN_WIDTH_PX,
  ASSISTANT_DESKTOP_WIDTH_PX,
  ASSISTANT_SIDEBAR_ID,
  ASSISTANT_WIDTH_CSS_VAR,
  consumeAssistantPendingPrompt,
  subscribeAssistantPrompt,
} from './LazyAssistantHost';
import styles from './AssistantSidebar.module.css';

export const ASSISTANT_DESKTOP_PUSH_QUERY = `(min-width: ${ASSISTANT_DESKTOP_MIN_WIDTH_PX}px)`;

export type AssistantEscapeAction =
  'dismiss_intent_preview' | 'dismiss_custom_watch' | 'close_sidebar';

export function resolveAssistantEscapeAction(state: {
  readonly intentPreviewOpen: boolean;
  readonly hasCustomWatchDraft: boolean;
}): AssistantEscapeAction {
  if (state.intentPreviewOpen) return 'dismiss_intent_preview';
  if (state.hasCustomWatchDraft) return 'dismiss_custom_watch';
  return 'close_sidebar';
}

export function resolveAssistantLayoutMode(
  viewportWidthPx: number | null | undefined
): 'push' | 'overlay' {
  return typeof viewportWidthPx === 'number' &&
    Number.isFinite(viewportWidthPx) &&
    viewportWidthPx >= ASSISTANT_DESKTOP_MIN_WIDTH_PX
    ? 'push'
    : 'overlay';
}
const SESSION_STORAGE_KEY = 'rate_assistant_session_v1';
export const ASSISTANT_OPEN_DATA_ATTR = 'data-rate-assistant-open';
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{4,256}$/;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_USER_MESSAGE_LEN = 2_000;
const MAX_CHAT_MESSAGES = 40;
const PAGE_CONTEXT_OPEN_MARKER = '[PAGE_CONTEXT_JSON]';
const PAGE_CONTEXT_CLOSE_MARKER = '[/PAGE_CONTEXT_JSON]';

export interface AssistantCitationMeta {
  readonly slug?: string;
  readonly href?: string;
  readonly canonical_citation_url?: string;
  readonly variantKey?: string;
  readonly observed_at?: string | null;
  readonly price_observed_at?: string | null;
  readonly buyerRating?: number | null;
  readonly reviewCount?: number | null;
  readonly expertScore10?: number | null;
  readonly expertScoreOrigin?:
    'external_expert' | 'automated_benchmark' | 'mixed';
  readonly lowestPrice?: number | null;
  readonly currency?: 'VND' | 'PCT';
  readonly dealBadge?: AssistantDealBadgeKind | null;
}

export interface AssistantChatMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly citations?: readonly AssistantCitationMeta[];
}

export type AssistantNoticeKind =
  | 'guest_quota'
  | 'guest_global_quota'
  | 'user_quota'
  | 'global_quota'
  | 'quota_unavailable'
  | 'restarting'
  | 'generic';

export function isRetryableAssistantNotice(
  notice: AssistantNoticeKind | null,
  draft: string
): boolean {
  if (draft.trim().length === 0) return false;
  return (
    notice === 'quota_unavailable' ||
    notice === 'restarting' ||
    notice === 'generic'
  );
}

export interface AssistantSseEvent {
  readonly event: string;
  readonly data: unknown;
}

export const MAX_ASSISTANT_JSON_RESPONSE_BYTES = 262_144;
export const MAX_ASSISTANT_MESSAGE_JSON_RESPONSE_BYTES = 1_048_576;
export const MAX_ASSISTANT_HISTORY_RESPONSE_BYTES = 1_048_576;
export const MAX_ASSISTANT_PRODUCT_RESPONSE_BYTES = 4_194_304;
export const MAX_ASSISTANT_SSE_TOTAL_BYTES = 2_097_152;
export const MAX_ASSISTANT_SSE_BUFFER_CHARS = 262_144;
export const ASSISTANT_SESSION_FETCH_TIMEOUT_MS = 40_000;
export const ASSISTANT_MESSAGE_FETCH_TIMEOUT_MS = 135_000;
export const ASSISTANT_SSE_IDLE_TIMEOUT_MS = 70_000;
export const ASSISTANT_PRODUCT_FETCH_TIMEOUT_MS = 15_000;

const MAX_ASSISTANT_CONTENT_TYPE_LEN = 512;
const MAX_ASSISTANT_EMPTY_STREAM_CHUNKS = 64;
const MAX_ASSISTANT_STREAM_CHUNKS = 10_000;
const MAX_ASSISTANT_SSE_EMPTY_CHUNKS = 256;
const MAX_ASSISTANT_SSE_CHUNKS = 20_000;
const STRICT_ASSISTANT_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_ASSISTANT_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_ASSISTANT_READ = Symbol('aborted_assistant_read');

function noopAssistant(): void {}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function stripUnsafeJsonKeyReviver(key: string, value: unknown): unknown {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    return undefined;
  }
  return value;
}

function safeParseJson(raw: string, maxChars = 131_072): unknown {
  if (!raw || raw.length > maxChars) return null;
  try {
    return JSON.parse(raw, stripUnsafeJsonKeyReviver);
  } catch {
    return null;
  }
}

function resolvePositiveIntBound(
  value: number | undefined,
  fallback: number
): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return fallback;
}

function isAssistantSignalAborted(
  signal: AbortSignal | null | undefined
): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

interface LinkedTimeoutController {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly didTimeout: () => boolean;
  readonly reset: (nextTimeoutMs?: number) => void;
  readonly cleanup: () => void;
}

function createLinkedTimeoutController(
  parentSignal: AbortSignal | null | undefined,
  timeoutMs: number,
  fallbackMs: number
): LinkedTimeoutController {
  const controller = new AbortController();
  const baseTimeoutMs = resolvePositiveIntBound(timeoutMs, fallbackMs);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  let disposed = false;
  let onParentAbort: (() => void) | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const arm = (ms: number): void => {
    clearTimer();
    if (
      disposed ||
      timedOut ||
      isAssistantSignalAborted(parentSignal) ||
      isAssistantSignalAborted(controller.signal)
    ) {
      return;
    }
    const safeMs = resolvePositiveIntBound(ms, baseTimeoutMs);
    timer = setTimeout(() => {
      timer = null;
      if (disposed || isAssistantSignalAborted(parentSignal)) return;
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // Ignore abort errors on custom controllers.
      }
    }, safeMs);
  };

  if (isAssistantSignalAborted(parentSignal)) {
    try {
      controller.abort();
    } catch {
      // Ignore abort errors.
    }
  } else {
    if (parentSignal) {
      onParentAbort = () => {
        clearTimer();
        try {
          controller.abort();
        } catch {
          // Ignore abort errors.
        }
      };
      try {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      } catch {
        try {
          controller.abort();
        } catch {
          // Ignore abort errors.
        }
      }
    }
    arm(baseTimeoutMs);
  }

  return {
    controller,
    signal: controller.signal,
    didTimeout: () => timedOut,
    reset: (nextTimeoutMs?: number) => {
      arm(nextTimeoutMs ?? baseTimeoutMs);
    },
    cleanup: () => {
      disposed = true;
      clearTimer();
      if (parentSignal && onParentAbort) {
        try {
          parentSignal.removeEventListener('abort', onParentAbort);
        } catch {
          // Ignore listener teardown failures on custom signals.
        }
        onParentAbort = null;
      }
    },
  };
}

async function raceAssistantWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined
): Promise<
  | { readonly aborted: true; readonly lateValue?: T }
  | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  promise.then(noopAssistant, noopAssistant);
  if (isAssistantSignalAborted(signal)) {
    return { aborted: true };
  }
  let onAbort: (() => void) | null = null;
  let abortPromise: Promise<typeof ABORTED_ASSISTANT_READ>;
  try {
    abortPromise = new Promise<typeof ABORTED_ASSISTANT_READ>((resolve) => {
      if (isAssistantSignalAborted(signal)) {
        resolve(ABORTED_ASSISTANT_READ);
        return;
      }
      onAbort = () => resolve(ABORTED_ASSISTANT_READ);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  } catch {
    return { aborted: true };
  }
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === ABORTED_ASSISTANT_READ) {
      return { aborted: true };
    }
    if (isAssistantSignalAborted(signal)) {
      return { aborted: true, lateValue: raced };
    }
    return { aborted: false, value: raced };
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

async function fetchAssistantWithSignalRace(
  fetchCall: () => Promise<Response>,
  signal: AbortSignal
): Promise<
  | { readonly aborted: true }
  | { readonly aborted: false; readonly response: Response }
> {
  if (isAssistantSignalAborted(signal)) {
    return { aborted: true };
  }
  let settledAsAborted = false;
  let cancelledOnce = false;
  const cancelResponseOnce = (res: unknown): void => {
    if (cancelledOnce) return;
    cancelledOnce = true;
    cancelUnreadResponseBody(res as Response);
  };
  const fetchPromise = Promise.resolve(fetchCall());
  fetchPromise.then((lateRes) => {
    if (settledAsAborted || isAssistantSignalAborted(signal)) {
      cancelResponseOnce(lateRes);
    }
  }, noopAssistant);
  const raced = await raceAssistantWithSignal(fetchPromise, signal);
  if (raced.aborted) {
    settledAsAborted = true;
    if (raced.lateValue !== undefined) {
      cancelResponseOnce(raced.lateValue);
    }
    return { aborted: true };
  }
  return { aborted: false, response: raced.value };
}

function readAssistantHeaderChecked(
  headers: unknown,
  name: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  try {
    if (headers === null || headers === undefined) {
      return { ok: true, value: null };
    }
    if (typeof headers !== 'object') {
      return { ok: false };
    }
    const get = (headers as { get?: unknown }).get;
    if (typeof get !== 'function') {
      return { ok: false };
    }
    const val = (get as (this: unknown, headerName: string) => unknown).call(
      headers,
      name
    );
    if (val === null || val === undefined) {
      return { ok: true, value: null };
    }
    return typeof val === 'string' ? { ok: true, value: val } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function parseCheckedContentTypeMediaType(
  headers: unknown
):
  | { readonly ok: true; readonly mediaType: string | null }
  | { readonly ok: false } {
  const header = readAssistantHeaderChecked(headers, 'content-type');
  if (!header.ok) return { ok: false };
  if (header.value === null) return { ok: true, mediaType: null };
  const raw = header.value;
  if (
    raw.length > MAX_ASSISTANT_CONTENT_TYPE_LEN ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return { ok: false };
  }
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, mediaType: null };
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return { ok: true, mediaType: mediaType || null };
}

function hasInvalidAssistantJsonContentType(headers: unknown): boolean {
  const parsed = parseCheckedContentTypeMediaType(headers);
  if (!parsed.ok) return true;
  if (parsed.mediaType === null) return false;
  return !STRICT_ASSISTANT_JSON_MEDIA_TYPE_RE.test(parsed.mediaType);
}

function hasInvalidOrOversizedAssistantContentLength(
  headers: unknown,
  maxBytes: number
): boolean {
  const header = readAssistantHeaderChecked(headers, 'content-length');
  if (!header.ok) return true;
  if (header.value === null) return false;
  if (
    HAS_CONTROL_CHAR_RE.test(header.value) ||
    HAS_LONE_SURROGATE_RE.test(header.value)
  ) {
    return true;
  }
  const trimmed = header.value.trim();
  if (trimmed === '') return false;
  if (!STRICT_ASSISTANT_CONTENT_LENGTH_RE.test(trimmed)) return true;
  const declared = Number(trimmed);
  return !Number.isSafeInteger(declared) || declared > maxBytes;
}

export interface SafeAssistantResponseMeta {
  readonly valid: boolean;
  readonly ok: boolean;
  readonly status: number;
  readonly isNoContent: boolean;
  readonly headers: unknown;
}

export function readSafeAssistantResponseMeta(
  res: unknown
): SafeAssistantResponseMeta {
  const invalid: SafeAssistantResponseMeta = {
    valid: false,
    ok: false,
    status: 0,
    isNoContent: false,
    headers: null,
  };
  if (res === null || res === undefined || typeof res !== 'object') {
    return invalid;
  }
  let rawOk: unknown;
  let rawStatus: unknown;
  let rawType: unknown;
  let rawRedirected: unknown;
  let rawHeaders: unknown;
  try {
    rawOk = (res as { ok?: unknown }).ok;
    rawStatus = (res as { status?: unknown }).status;
    rawType = (res as { type?: unknown }).type;
    rawRedirected = (res as { redirected?: unknown }).redirected;
    rawHeaders = (res as { headers?: unknown }).headers;
  } catch {
    return invalid;
  }
  if (
    rawType !== undefined &&
    (typeof rawType !== 'string' ||
      (rawType !== 'basic' && rawType !== 'cors' && rawType !== 'default'))
  ) {
    return invalid;
  }
  if (rawRedirected !== undefined && rawRedirected !== false) {
    return invalid;
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isInteger(rawStatus) ||
    rawStatus < 200 ||
    rawStatus > 599 ||
    (rawStatus >= 300 && rawStatus < 400)
  ) {
    return invalid;
  }
  if (typeof rawOk !== 'boolean') {
    return invalid;
  }
  const statusIs2xx = rawStatus >= 200 && rawStatus < 300;
  if (rawOk !== statusIs2xx) {
    return invalid;
  }
  if (
    rawHeaders !== undefined &&
    rawHeaders !== null &&
    typeof rawHeaders !== 'object'
  ) {
    return invalid;
  }
  return {
    valid: true,
    ok: rawOk,
    status: rawStatus,
    isNoContent: rawStatus === 204 || rawStatus === 205,
    headers: rawHeaders ?? null,
  };
}

export type AssistantBoundedJsonReadResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly reason:
        | 'aborted'
        | 'invalid_response'
        | 'no_content'
        | 'invalid_content_type'
        | 'too_large'
        | 'stream_error'
        | 'invalid_json';
      readonly aborted: boolean;
    };

export async function readBoundedAssistantJsonResponse(
  res: unknown,
  maxBytes = MAX_ASSISTANT_JSON_RESPONSE_BYTES,
  signal?: AbortSignal,
  options?: { readonly allowErrorStatus?: boolean }
): Promise<AssistantBoundedJsonReadResult> {
  if (isAssistantSignalAborted(signal)) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'aborted', aborted: true };
  }
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 1
  ) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'too_large', aborted: false };
  }
  const safeMax = Math.floor(maxBytes);

  const meta = readSafeAssistantResponseMeta(res);
  if (!meta.valid) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'invalid_response', aborted: false };
  }
  if (meta.isNoContent) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'no_content', aborted: false };
  }
  if (!options?.allowErrorStatus && !meta.ok) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'invalid_response', aborted: false };
  }
  if (hasInvalidAssistantJsonContentType(meta.headers)) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'invalid_content_type', aborted: false };
  }
  if (hasInvalidOrOversizedAssistantContentLength(meta.headers, safeMax)) {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'too_large', aborted: false };
  }

  let streamBody: unknown;
  let getReaderFn: unknown;
  let isCancelOnlyMockBody = false;
  try {
    streamBody = (res as { body?: unknown }).body;
    if (streamBody !== null && streamBody !== undefined) {
      if (typeof streamBody !== 'object') {
        cancelUnreadResponseBody(res as Response);
        return { ok: false, reason: 'stream_error', aborted: false };
      }
      getReaderFn = (streamBody as { getReader?: unknown }).getReader;
      if (getReaderFn !== undefined && typeof getReaderFn !== 'function') {
        cancelUnreadResponseBody(res as Response);
        return { ok: false, reason: 'stream_error', aborted: false };
      }
      if (getReaderFn === undefined) {
        isCancelOnlyMockBody =
          typeof (streamBody as { cancel?: unknown }).cancel === 'function';
        if (!isCancelOnlyMockBody) {
          cancelUnreadResponseBody(res as Response);
          return { ok: false, reason: 'stream_error', aborted: false };
        }
      }
    }
  } catch {
    cancelUnreadResponseBody(res as Response);
    const aborted = isAssistantSignalAborted(signal);
    return {
      ok: false,
      reason: aborted ? 'aborted' : 'stream_error',
      aborted,
    };
  }

  if (typeof getReaderFn === 'function') {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      reader = (
        getReaderFn as (
          this: unknown
        ) => ReadableStreamDefaultReader<Uint8Array>
      ).call(streamBody);
      if (
        !reader ||
        typeof reader !== 'object' ||
        typeof reader.read !== 'function'
      ) {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(res as Response);
        return { ok: false, reason: 'stream_error', aborted: false };
      }
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(res as Response);
      const aborted = isAssistantSignalAborted(signal);
      return {
        ok: false,
        reason: aborted ? 'aborted' : 'stream_error',
        aborted,
      };
    }

    let cancelled = false;
    const cancelOnce = (): void => {
      if (cancelled) return;
      cancelled = true;
      cancelStreamReaderBestEffort(reader);
    };

    let onAbort: (() => void) | null = null;
    let abortPromise: Promise<typeof ABORTED_ASSISTANT_READ> | null = null;
    if (signal) {
      try {
        abortPromise = new Promise<typeof ABORTED_ASSISTANT_READ>((resolve) => {
          if (isAssistantSignalAborted(signal)) {
            cancelOnce();
            resolve(ABORTED_ASSISTANT_READ);
            return;
          }
          onAbort = () => {
            cancelOnce();
            resolve(ABORTED_ASSISTANT_READ);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        });
      } catch {
        cancelOnce();
        releaseStreamReaderLockBestEffort(reader);
        return { ok: false, reason: 'aborted', aborted: true };
      }
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let emptyChunkCount = 0;
    let chunkCount = 0;
    try {
      for (;;) {
        if (isAssistantSignalAborted(signal)) {
          cancelOnce();
          return { ok: false, reason: 'aborted', aborted: true };
        }
        const readPromise = Promise.resolve().then(() => reader!.read());
        if (abortPromise) {
          readPromise.then(noopAssistant, noopAssistant);
        }
        const raced = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (
          raced === ABORTED_ASSISTANT_READ ||
          isAssistantSignalAborted(signal)
        ) {
          cancelOnce();
          return { ok: false, reason: 'aborted', aborted: true };
        }
        if (typeof raced !== 'object' || raced === null) {
          cancelOnce();
          return { ok: false, reason: 'stream_error', aborted: false };
        }
        if (raced.done) break;
        const chunk = raced.value;
        if (!(chunk instanceof Uint8Array)) {
          cancelOnce();
          return { ok: false, reason: 'stream_error', aborted: false };
        }
        const chunkLen = chunk.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelOnce();
          return { ok: false, reason: 'stream_error', aborted: false };
        }
        if (totalBytes + chunkLen > safeMax) {
          cancelOnce();
          return { ok: false, reason: 'too_large', aborted: false };
        }
        if (chunkLen === 0) {
          emptyChunkCount += 1;
          if (emptyChunkCount > MAX_ASSISTANT_EMPTY_STREAM_CHUNKS) {
            cancelOnce();
            return { ok: false, reason: 'stream_error', aborted: false };
          }
          continue;
        }
        chunkCount += 1;
        if (chunkCount > MAX_ASSISTANT_STREAM_CHUNKS) {
          cancelOnce();
          return { ok: false, reason: 'too_large', aborted: false };
        }
        const copy = chunk.slice();
        if (copy.byteLength !== chunkLen) {
          cancelOnce();
          return { ok: false, reason: 'stream_error', aborted: false };
        }
        totalBytes += chunkLen;
        chunks.push(copy);
      }
    } catch {
      cancelOnce();
      const aborted = isAssistantSignalAborted(signal);
      return {
        ok: false,
        reason: aborted ? 'aborted' : 'stream_error',
        aborted,
      };
    } finally {
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore abort listener teardown failures.
        }
      }
      releaseStreamReaderLockBestEffort(reader);
    }

    if (isAssistantSignalAborted(signal)) {
      return { ok: false, reason: 'aborted', aborted: true };
    }
    if (totalBytes === 0) {
      return { ok: false, reason: 'invalid_json', aborted: false };
    }

    let decoded: string;
    try {
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]!;
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(combined);
    } catch {
      return { ok: false, reason: 'stream_error', aborted: false };
    }

    if (decoded.length === 0) {
      return { ok: false, reason: 'invalid_json', aborted: false };
    }
    try {
      return {
        ok: true,
        value: JSON.parse(decoded, stripUnsafeJsonKeyReviver) as unknown,
      };
    } catch {
      return { ok: false, reason: 'invalid_json', aborted: false };
    }
  }

  let textFn: unknown;
  try {
    textFn = (res as { text?: unknown }).text;
  } catch {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'stream_error', aborted: false };
  }
  if (textFn !== undefined && typeof textFn !== 'function') {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'stream_error', aborted: false };
  }
  if (typeof textFn === 'function') {
    try {
      const textPromise = Promise.resolve().then(() =>
        (textFn as (this: unknown) => Promise<unknown>).call(res)
      );
      const raced = await raceAssistantWithSignal(textPromise, signal);
      if (raced.aborted) {
        cancelUnreadResponseBody(res as Response);
        return { ok: false, reason: 'aborted', aborted: true };
      }
      const rawText = raced.value;
      if (typeof rawText !== 'string' || rawText.length === 0) {
        return { ok: false, reason: 'invalid_json', aborted: false };
      }
      if (rawText.length > safeMax || utf8ByteLength(rawText) > safeMax) {
        return { ok: false, reason: 'too_large', aborted: false };
      }
      try {
        return {
          ok: true,
          value: JSON.parse(rawText, stripUnsafeJsonKeyReviver) as unknown,
        };
      } catch {
        return { ok: false, reason: 'invalid_json', aborted: false };
      }
    } catch {
      cancelUnreadResponseBody(res as Response);
      const aborted = isAssistantSignalAborted(signal);
      return {
        ok: false,
        reason: aborted ? 'aborted' : 'stream_error',
        aborted,
      };
    }
  }

  let jsonFn: unknown;
  try {
    jsonFn = (res as { json?: unknown }).json;
  } catch {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'stream_error', aborted: false };
  }
  if (jsonFn !== undefined && typeof jsonFn !== 'function') {
    cancelUnreadResponseBody(res as Response);
    return { ok: false, reason: 'stream_error', aborted: false };
  }
  if (typeof jsonFn === 'function') {
    try {
      const jsonPromise = Promise.resolve().then(() =>
        (jsonFn as (this: unknown) => Promise<unknown>).call(res)
      );
      const raced = await raceAssistantWithSignal(jsonPromise, signal);
      if (raced.aborted) {
        cancelUnreadResponseBody(res as Response);
        return { ok: false, reason: 'aborted', aborted: true };
      }
      const serialized = JSON.stringify(raced.value);
      if (typeof serialized !== 'string' || serialized.length === 0) {
        return { ok: false, reason: 'invalid_json', aborted: false };
      }
      if (serialized.length > safeMax || utf8ByteLength(serialized) > safeMax) {
        return { ok: false, reason: 'too_large', aborted: false };
      }
      return {
        ok: true,
        value: JSON.parse(serialized, stripUnsafeJsonKeyReviver) as unknown,
      };
    } catch {
      cancelUnreadResponseBody(res as Response);
      const aborted = isAssistantSignalAborted(signal);
      return {
        ok: false,
        reason: aborted ? 'aborted' : 'invalid_json',
        aborted,
      };
    }
  }

  cancelUnreadResponseBody(res as Response);
  return { ok: false, reason: 'stream_error', aborted: false };
}

export function extractAssistantSessionId(payload: unknown): string | null {
  if (!isPlainRecord(payload)) return null;
  const candidates: unknown[] = [
    readSafeOwnProp(payload, 'sessionId'),
    readSafeOwnProp(payload, 'session_id'),
    readSafeOwnProp(payload, 'id'),
  ];
  const nestedSession = readSafeOwnProp(payload, 'session');
  if (isPlainRecord(nestedSession)) {
    candidates.push(
      readSafeOwnProp(nestedSession, 'sessionId'),
      readSafeOwnProp(nestedSession, 'id')
    );
  }
  const nestedData = readSafeOwnProp(payload, 'data');
  if (isPlainRecord(nestedData)) {
    candidates.push(
      readSafeOwnProp(nestedData, 'sessionId'),
      readSafeOwnProp(nestedData, 'session_id'),
      readSafeOwnProp(nestedData, 'id')
    );
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (SAFE_SESSION_ID_RE.test(trimmed)) {
        return trimmed;
      }
    }
  }
  return null;
}

export function extractAssistantCallerTier(
  payload: unknown
): 'guest' | 'user' | null {
  if (!isPlainRecord(payload)) return null;
  const nestedData = readSafeOwnProp(payload, 'data');
  const candidates: unknown[] = [
    isPlainRecord(nestedData) ? readSafeOwnProp(nestedData, 'tier') : undefined,
    readSafeOwnProp(payload, 'tier'),
  ];
  for (const candidate of candidates) {
    if (candidate === 'guest' || candidate === 'user') {
      return candidate;
    }
  }
  return null;
}

function readErrorMeta(
  errObj: Record<string, unknown> | null,
  rootObj: Record<string, unknown> | null,
  key: string
): unknown {
  if (errObj) {
    const val = readSafeOwnProp(errObj, key);
    if (val !== undefined) return val;
  }
  if (rootObj && rootObj !== errObj) {
    return readSafeOwnProp(rootObj, key);
  }
  return undefined;
}

export function classifyAssistantHttpError(
  status: number,
  body: unknown,
  fallbackTier?: 'guest' | 'user' | null
): AssistantNoticeKind {
  const rec = isPlainRecord(body) ? body : null;
  const nestedErr = rec ? readSafeOwnProp(rec, 'error') : null;
  const errObj = isPlainRecord(nestedErr) ? nestedErr : null;
  if (status === 503) {
    const code = readErrorMeta(errObj, rec, 'code');
    if (code === 'QUOTA_STORE_UNAVAILABLE') {
      return 'quota_unavailable';
    }
    return 'restarting';
  }
  if (status === 429) {
    const code = readErrorMeta(errObj, rec, 'code');
    const quotaScope = readErrorMeta(errObj, rec, 'quotaScope');
    if (code === 'GLOBAL_QUOTA_EXCEEDED' || quotaScope === 'global_daily') {
      return 'global_quota';
    }
    if (
      code === 'GUEST_GLOBAL_QUOTA_EXCEEDED' ||
      quotaScope === 'guest_global_daily'
    ) {
      return 'guest_global_quota';
    }
    const authenticated = readErrorMeta(errObj, rec, 'authenticated');
    const canSignIn = readErrorMeta(errObj, rec, 'canSignIn');
    const loginUnlocks = readErrorMeta(errObj, rec, 'loginUnlocksHigherQuota');
    const isGuest = readErrorMeta(errObj, rec, 'isGuest');
    const tier = readErrorMeta(errObj, rec, 'tier') ?? fallbackTier;
    const limit = readErrorMeta(errObj, rec, 'limit');
    if (
      authenticated === true ||
      canSignIn === false ||
      loginUnlocks === false ||
      isGuest === false ||
      tier === 'user' ||
      tier === 'authenticated' ||
      tier === 'member' ||
      limit === 50
    ) {
      return 'user_quota';
    }
    return 'guest_quota';
  }
  return 'generic';
}

export function parseAssistantSseChunk(buffer: string): {
  readonly events: AssistantSseEvent[];
  readonly rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const frames = normalized.split('\n\n');
  const rest = frames.pop() ?? '';
  const events: AssistantSseEvent[] = [];

  for (const frame of frames) {
    if (!frame.trim()) continue;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const rawLine of frame.split('\n')) {
      if (!rawLine || rawLine.startsWith(':')) continue;
      const colonIdx = rawLine.indexOf(':');
      if (colonIdx === -1) continue;
      const field = rawLine.slice(0, colonIdx).trim();
      let value = rawLine.slice(colonIdx + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event' && value.trim()) {
        eventName = value.trim();
      } else if (field === 'data') {
        dataLines.push(value);
      }
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join('\n');
    if (joined === '[DONE]') {
      events.push({ event: 'session.status_idle', data: null });
      continue;
    }
    const parsed = safeParseJson(joined);
    const resolvedEvent =
      isPlainRecord(parsed) &&
      typeof readSafeOwnProp(parsed, 'type') === 'string'
        ? String(readSafeOwnProp(parsed, 'type'))
        : eventName;
    events.push({
      event: resolvedEvent,
      data: parsed ?? joined,
    });
  }

  return { events, rest };
}

function extractContentBlockText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (safeIsArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (!isPlainRecord(item)) continue;
      const blockType = readSafeOwnProp(item, 'type');
      if (blockType !== undefined && blockType !== 'text') continue;
      const text = readSafeOwnProp(item, 'text');
      if (typeof text === 'string' && text.length > 0) {
        parts.push(text);
      }
    }
    return parts.join('');
  }
  return '';
}

function readEventText(data: unknown): string {
  const direct = extractContentBlockText(data);
  if (direct) return direct;
  if (!isPlainRecord(data)) return '';
  for (const key of ['delta', 'text', 'content', 'message']) {
    const val = readSafeOwnProp(data, key);
    const extracted = extractContentBlockText(val);
    if (extracted) return extracted;
    if (isPlainRecord(val)) {
      const nestedContent = extractContentBlockText(
        readSafeOwnProp(val, 'content') ?? readSafeOwnProp(val, 'text')
      );
      if (nestedContent) return nestedContent;
    }
  }
  for (const containerKey of ['payload', 'data']) {
    const nested = readSafeOwnProp(data, containerKey);
    if (isPlainRecord(nested)) {
      for (const key of ['delta', 'text', 'content', 'message']) {
        const val = readSafeOwnProp(nested, key);
        const extracted = extractContentBlockText(val);
        if (extracted) return extracted;
      }
    }
  }
  return '';
}

function readEventRunId(data: unknown): string | null {
  if (!isPlainRecord(data)) return null;
  const candidates: unknown[] = [
    readSafeOwnProp(data, 'run_id'),
    readSafeOwnProp(data, 'runId'),
  ];
  const nestedPayload = readSafeOwnProp(data, 'payload');
  if (isPlainRecord(nestedPayload)) {
    candidates.push(
      readSafeOwnProp(nestedPayload, 'run_id'),
      readSafeOwnProp(nestedPayload, 'runId')
    );
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (SAFE_RUN_ID_RE.test(trimmed) && !trimmed.includes('..')) {
        return trimmed;
      }
    }
  }
  return null;
}

function stripLeadingPageContextFrame(raw: string): string {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith(PAGE_CONTEXT_OPEN_MARKER)) {
    return raw;
  }
  const closeIdx = trimmed.indexOf(
    PAGE_CONTEXT_CLOSE_MARKER,
    PAGE_CONTEXT_OPEN_MARKER.length
  );
  if (closeIdx === -1) {
    return raw;
  }
  return trimmed
    .slice(closeIdx + PAGE_CONTEXT_CLOSE_MARKER.length)
    .replace(/^\s+/, '');
}

export function parseAssistantHistoryEvents(
  payload: unknown
): AssistantChatMessage[] {
  let rawList: unknown = null;
  if (safeIsArray(payload)) {
    rawList = payload;
  } else if (isPlainRecord(payload)) {
    const dataProp = readSafeOwnProp(payload, 'data');
    if (safeIsArray(dataProp)) {
      rawList = dataProp;
    } else if (isPlainRecord(dataProp)) {
      rawList =
        readSafeOwnProp(dataProp, 'events') ??
        readSafeOwnProp(dataProp, 'data');
    } else {
      rawList = readSafeOwnProp(payload, 'events');
    }
  }
  if (!safeIsArray(rawList)) return [];

  const messages: AssistantChatMessage[] = [];
  let pendingTurnCitations: AssistantCitationMeta[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const entry = rawList[i];
    if (!isPlainRecord(entry)) continue;
    const type = readSafeOwnProp(entry, 'type');
    if (
      type === 'tool.result' ||
      type === 'tool_result' ||
      type === 'citations' ||
      type === 'agent.citations'
    ) {
      const extracted = extractAssistantCitationMetadata(entry);
      if (extracted.length > 0) {
        pendingTurnCitations = mergeAssistantCitationMetaLists(
          pendingTurnCitations,
          extracted
        );
      }
      continue;
    }
    let role: 'user' | 'assistant' | null = null;
    if (type === 'user.message') {
      role = 'user';
      pendingTurnCitations = [];
    } else if (type === 'agent.message') {
      role = 'assistant';
    }
    if (!role) continue;

    const rawText = stripLoneSurrogates(readEventText(entry));
    const displayText =
      role === 'user' ? stripLeadingPageContextFrame(rawText) : rawText;
    const cleaned = displayText.trim();
    if (!cleaned) continue;

    const rawId = readSafeOwnProp(entry, 'id');
    const id =
      typeof rawId === 'string' && rawId.trim().length > 0
        ? `hist_${rawId.trim().slice(0, 64)}`
        : `hist_${role}_${i}`;
    if (role === 'assistant') {
      const messageCitations = mergeAssistantCitationMetaLists(
        pendingTurnCitations,
        extractAssistantCitationMetadata(entry)
      );
      pendingTurnCitations = [];
      messages.push(
        messageCitations.length > 0
          ? { id, role, content: cleaned, citations: messageCitations }
          : { id, role, content: cleaned }
      );
    } else {
      messages.push({ id, role, content: cleaned });
    }
  }

  return messages.slice(-MAX_CHAT_MESSAGES);
}

export interface AssistantStreamReducerState {
  readonly content: string;
  readonly running: boolean;
  readonly errorKind: AssistantNoticeKind | null;
  readonly runId?: string | null;
  readonly tier?: 'guest' | 'user' | null;
  readonly citations?: readonly AssistantCitationMeta[];
}

export function reduceAssistantSseEvent(
  state: AssistantStreamReducerState,
  ev: AssistantSseEvent
): AssistantStreamReducerState {
  const eventRunId = readEventRunId(ev.data);
  const nextRunId = eventRunId ?? state.runId;

  switch (ev.event) {
    case 'agent.message_delta': {
      const delta = readEventText(ev.data);
      return {
        ...state,
        content: state.content + delta,
        running: true,
        ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
      };
    }
    case 'agent.message_snapshot':
    case 'agent.message': {
      const fullText = readEventText(ev.data);
      const extractedCitations = extractAssistantCitationMetadata(ev.data);
      const nextCitations =
        extractedCitations.length > 0
          ? mergeAssistantCitationMetaLists(state.citations, extractedCitations)
          : state.citations;
      return {
        ...state,
        content: fullText || state.content,
        running: ev.event === 'agent.message_snapshot' ? state.running : false,
        ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
        ...(nextCitations && nextCitations.length > 0
          ? { citations: nextCitations }
          : {}),
      };
    }
    case 'citations':
    case 'agent.citations':
    case 'tool.result':
    case 'tool_result': {
      const extractedCitations = extractAssistantCitationMetadata(ev.data);
      if (extractedCitations.length === 0) {
        return nextRunId !== undefined ? { ...state, runId: nextRunId } : state;
      }
      const nextCitations = mergeAssistantCitationMetaLists(
        state.citations,
        extractedCitations
      );
      return {
        ...state,
        ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
        citations: nextCitations,
      };
    }
    case 'session.status_running':
      return {
        ...state,
        running: true,
        ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
      };
    case 'session.status_idle':
      return { ...state, running: false, runId: null };
    case 'session.error': {
      const rec = isPlainRecord(ev.data) ? ev.data : null;
      const nestedErr = rec ? readSafeOwnProp(rec, 'error') : undefined;
      const errObj = isPlainRecord(nestedErr) ? nestedErr : null;
      const code =
        (rec ? readSafeOwnProp(rec, 'code') : undefined) ??
        (errObj ? readSafeOwnProp(errObj, 'code') : undefined) ??
        (errObj ? readSafeOwnProp(errObj, 'type') : undefined);
      const status =
        (rec ? readSafeOwnProp(rec, 'status') : undefined) ??
        (errObj ? readSafeOwnProp(errObj, 'status') : undefined);
      if (code === 'QUOTA_STORE_UNAVAILABLE') {
        return {
          ...state,
          running: false,
          runId: null,
          errorKind: 'quota_unavailable',
        };
      }
      if (
        status === 503 ||
        code === 'agent_starting' ||
        code === 'AGENT_STARTING' ||
        code === 'ASSISTANT_UNAVAILABLE'
      ) {
        return {
          ...state,
          running: false,
          runId: null,
          errorKind: classifyAssistantHttpError(503, ev.data, state.tier),
        };
      }
      if (
        status === 429 ||
        code === 'RATE_LIMITED' ||
        code === 'GLOBAL_QUOTA_EXCEEDED' ||
        code === 'GUEST_GLOBAL_QUOTA_EXCEEDED' ||
        code === 'UPSTREAM_RATE_LIMITED' ||
        code === 'rate_limit_error'
      ) {
        return {
          ...state,
          running: false,
          runId: null,
          errorKind: classifyAssistantHttpError(429, ev.data, state.tier),
        };
      }
      return { ...state, running: false, runId: null, errorKind: 'generic' };
    }
    default:
      return state;
  }
}

export function applyAssistantViewportOffset(
  isDesktop: boolean,
  root?: HTMLElement | null
): void {
  const target =
    root !== undefined
      ? root
      : typeof document !== 'undefined'
        ? document.documentElement
        : null;
  if (!target?.style) return;
  try {
    target.style.setProperty(
      ASSISTANT_WIDTH_CSS_VAR,
      isDesktop ? `${ASSISTANT_DESKTOP_WIDTH_PX}px` : '0px'
    );
    if (isDesktop) {
      if (typeof target.setAttribute === 'function') {
        target.setAttribute(ASSISTANT_OPEN_DATA_ATTR, 'true');
      }
    } else if (typeof target.removeAttribute === 'function') {
      target.removeAttribute(ASSISTANT_OPEN_DATA_ATTR);
    }
  } catch {
    // Ignore style errors in restricted DOM environments.
  }
}

function createClientId(prefix: string): string {
  try {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return `${prefix}_${crypto.randomUUID()}`;
    }
  } catch {
    // Fall back to timestamp + random suffix.
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeUserMessage(raw: string): string {
  return stripLoneSurrogates(sliceUtf16Safe(raw, MAX_USER_MESSAGE_LEN))
    .replace(/\r\n?/g, '\n')
    .replace(/[^\n\P{Cc}]/gu, '')
    .trim();
}

function isFocusableVisible(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el.closest('[inert]')) return false;
  return el.offsetParent !== null;
}

function restoreTriggerFocus(previousFocus: HTMLElement | null): void {
  if (typeof document === 'undefined') return;
  try {
    if (isFocusableVisible(previousFocus)) {
      previousFocus.focus({ preventScroll: true });
      return;
    }
    const triggers = document.querySelectorAll<HTMLButtonElement>(
      '[data-testid="assistant-trigger-btn"]'
    );
    for (const btn of Array.from(triggers)) {
      if (isFocusableVisible(btn)) {
        btn.focus({ preventScroll: true });
        return;
      }
    }
    const navToggle = document.querySelector<HTMLElement>('.nav-toggle');
    if (isFocusableVisible(navToggle)) {
      navToggle.focus({ preventScroll: true });
      return;
    }
    triggers[0]?.focus({ preventScroll: true });
  } catch {
    // Ignore focus restoration errors.
  }
}

export interface AssistantIntentPreviewFixture {
  readonly query: string;
  readonly draftQuery?: string;
  readonly criteria: ShoppingIntentCriteria;
  readonly summaryChips: readonly ShoppingIntentSummaryChip[];
  readonly criteriaEdited?: boolean;
}

export interface AssistantSidebarProps {
  readonly onClose: () => void;
  readonly initialContext?: AssistantPageContext;
  readonly initialMessages?: readonly AssistantChatMessage[];
  readonly initialCustomWatchDraft?: AssistantWatchlistDraftMeta | null;
  readonly initialCallerTier?: AssistantIntentCallerTier;
  readonly initialIntentPreviewOpen?: boolean;
  readonly initialIntentPreview?: AssistantIntentPreviewFixture | null;
  readonly initialIntentSaved?: {
    readonly handoffHref: string;
    readonly duplicate?: boolean;
  } | null;
  readonly initialBuyOrWaitBySlug?: Readonly<
    Record<string, AssistantBuyOrWaitData>
  >;
  readonly initialNotice?: AssistantNoticeKind | null;
  readonly initialDraft?: string;
  readonly nowMs?: number;
}

export type CanonicalCitedCategorySlug = NonNullable<
  CompareTrayItem['categorySlug']
>;

export interface AssistantCitedCatalogItem {
  readonly slug: string;
  readonly name: string;
  readonly categorySlug: CanonicalCitedCategorySlug;
  readonly categoryPath: string;
  readonly href: string;
  readonly variantKey?: string;
  readonly observed_at?: string;
}

export interface AssistantWatchlistDraftMeta {
  readonly slug: string;
  readonly citationKey?: string;
  readonly name: string;
  readonly brand: string;
  readonly categoryPath: string;
  readonly thumbnail: string | null;
  readonly currency: 'VND' | 'PCT';
  readonly buyerRating?: number;
  readonly reviewCount?: number;
  readonly expertScoreOrigin?:
    'external_expert' | 'automated_benchmark' | 'mixed';
}

export interface ToggleAssistantWatchlistOptions {
  readonly fetchImpl?: typeof fetch;
  readonly locale?: string;
  readonly signal?: AbortSignal;
  readonly knownResolvedSlug?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface ToggleAssistantWatchlistResult {
  readonly watched: boolean;
  readonly resolvedSlug?: string;
  readonly needsCustomTarget?: boolean;
  readonly draft?: AssistantWatchlistDraftMeta;
}

export interface AssistantCitedVersusTarget {
  readonly href: string;
  readonly categorySlug: CanonicalCitedCategorySlug;
  readonly slugA: string;
  readonly slugB: string;
  readonly nameA: string;
  readonly nameB: string;
}

const MAX_CITATION_SCAN_CHARS = 24_000;
const DEFAULT_MAX_CITED_ITEMS = 6;
const HARD_MAX_CITED_ITEMS = 12;
const MAX_CITATION_META_ITEMS = 32;
const MAX_CITATION_META_DEPTH = 5;
const UNIFIED_CITATION_TOKEN_RE =
  /\[([^\]\r\n]{1,240})\]\(([^)\s\r\n]{1,360})\)|(https?:\/\/(?:www\.)?rate\.vn\/[^\s<>()"'[\]`]{1,320})/gi;

const SPECIAL_SLUG_WORDS: Readonly<Record<string, string>> = {
  iphone: 'iPhone',
  ipad: 'iPad',
  imac: 'iMac',
  macbook: 'MacBook',
  airpods: 'AirPods',
  watchos: 'watchOS',
  ios: 'iOS',
  tv: 'TV',
  oled: 'OLED',
  qled: 'QLED',
  miniled: 'MiniLED',
  anc: 'ANC',
  tws: 'TWS',
  usb: 'USB',
  ssd: 'SSD',
  hdd: 'HDD',
  nvme: 'NVMe',
  wifi: 'WiFi',
  '5g': '5G',
  '4g': '4G',
  lte: 'LTE',
  vna: 'VN/A',
  ai: 'AI',
  pc: 'PC',
  vps: 'VPS',
};

function humanizeCitedCatalogSlug(slug: string): string {
  const baseSlug = (slug.split('@', 1)[0] ?? slug).trim();
  const tokens = baseSlug.split(/[-_]+/).filter(Boolean);
  if (tokens.length === 0) return slug;
  const formatted = tokens.map((token) => {
    const lower = token.toLowerCase();
    if (Object.hasOwn(SPECIAL_SLUG_WORDS, lower)) {
      return SPECIAL_SLUG_WORDS[lower]!;
    }
    if (/^\d+(?:gb|tb|mb|mah|hz|khz|w|kw|mm|cm|inch)$/i.test(token)) {
      return token.toUpperCase();
    }
    if (/^[a-z]\d+[a-z0-9]*$/i.test(token)) {
      return token.toUpperCase();
    }
    return `${token.charAt(0).toUpperCase()}${token.slice(1)}`;
  });
  return sanitizeInlineText(formatted.join(' '), 140, true) || slug;
}

function cleanCitationLinkLabel(rawLabel: string): string | null {
  const stripped = rawLabel
    .replace(/[*_`~]+/g, ' ')
    .replace(/[\u2013\u2014]+/g, ' - ');
  const cleaned = sanitizeInlineText(stripped, 140, true);
  if (!cleaned || cleaned.length < 2) return null;
  if (
    /^https?:\/\//i.test(cleaned) ||
    /^(?:www\.)?rate\.vn(?:\/|$)/i.test(cleaned) ||
    cleaned.startsWith('/')
  ) {
    return null;
  }
  return cleaned;
}

const SAFE_CITED_VARIANT_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const COMPARE_PIN_VARIANT_KEY_RE = /^[a-z0-9][a-z0-9-]{0,40}$/i;
const MAX_COMPARE_TRAY_SLUG_LEN = 160;
const MAX_WATCHLIST_QUERY_TARGET_PCT = 100;

function parseCitedCatalogPath(rawTarget: string): {
  slug: string;
  categorySlug: CanonicalCitedCategorySlug;
  categoryPath: string;
  href: string;
  variantKey?: string;
} | null {
  const trimmedTarget = rawTarget
    .trim()
    .replace(/^<+|>+$/g, '')
    .replace(/[.,;:!?]+$/, '');
  const sanitized = sanitizeAssistantLinkUrl(trimmedTarget);
  if (!sanitized || sanitized.external) return null;
  const pathOnly = sanitized.href.split(/[?#]/, 1)[0] ?? '';
  const rawSegments = pathOnly.split('/').filter(Boolean);
  const segments =
    rawSegments.length === 3 &&
    (rawSegments[0] === 'vi' ||
      rawSegments[0] === 'en' ||
      rawSegments[0] === 'cs')
      ? rawSegments.slice(1)
      : rawSegments;
  if (segments.length !== 2) return null;

  const rawCategory = segments[0]!.toLowerCase();
  if (!isCanonicalTrayCategorySlug(rawCategory)) return null;

  const rawItemSegment = segments[1]!;
  let decodedSegment = rawItemSegment;
  try {
    decodedSegment = decodeURIComponent(rawItemSegment);
  } catch {
    return null;
  }
  const lowerSegment = decodedSegment.trim().toLowerCase();
  const traySlug = sanitizeTraySlug(lowerSegment);
  const watchSlug = sanitizeWatchlistSlug(lowerSegment);
  if (!traySlug || !watchSlug || traySlug !== lowerSegment) {
    return null;
  }

  let variantKey: string | undefined;
  if (sanitized.href.includes('?')) {
    try {
      const parsedUrl = new URL(sanitized.href, 'https://rate.vn');
      const rawVariant = (parsedUrl.searchParams.get('v') ?? '').trim();
      if (rawVariant && SAFE_CITED_VARIANT_KEY_RE.test(rawVariant)) {
        variantKey = rawVariant.toLowerCase();
      }
    } catch {
      variantKey = undefined;
    }
  }

  return {
    slug: traySlug,
    categorySlug: rawCategory,
    categoryPath: `/${rawCategory}`,
    href: variantKey
      ? `/${rawCategory}/${traySlug}?v=${encodeURIComponent(variantKey)}`
      : `/${rawCategory}/${traySlug}`,
    ...(variantKey ? { variantKey } : {}),
  };
}

function stripMarkdownCodeRegions(raw: string): string {
  return raw.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\r\n]*`/g, ' ');
}

function pickFresherObservedAtIso(
  existingIso: string | undefined,
  candidateIso: string | null | undefined
): string | undefined {
  const validCandidate = parseVerifiedObservedAtIso(candidateIso);
  if (!validCandidate) return existingIso;
  if (!existingIso) return validCandidate;
  const existingMs = Date.parse(existingIso);
  const candidateMs = Date.parse(validCandidate);
  if (!Number.isFinite(existingMs)) return validCandidate;
  return candidateMs >= existingMs ? validCandidate : existingIso;
}

function readObservedAtFromRecord(rec: Record<string, unknown>): string | null {
  const directCandidates: unknown[] = [
    readSafeOwnProp(rec, 'observed_at'),
    readSafeOwnProp(rec, 'price_observed_at'),
    readSafeOwnProp(rec, 'observedAt'),
    readSafeOwnProp(rec, 'priceObservedAt'),
  ];
  for (const candidate of directCandidates) {
    const valid = parseVerifiedObservedAtIso(candidate);
    if (valid) return valid;
  }
  for (const nestedKey of [
    'best_offer',
    'bestOffer',
    'price_freshness',
    'priceFreshness',
    'freshness',
  ]) {
    const nested = readSafeOwnProp(rec, nestedKey);
    if (!isPlainRecord(nested)) continue;
    const nestedObserved =
      parseVerifiedObservedAtIso(readSafeOwnProp(nested, 'observed_at')) ??
      parseVerifiedObservedAtIso(
        readSafeOwnProp(nested, 'price_observed_at')
      ) ??
      parseVerifiedObservedAtIso(readSafeOwnProp(nested, 'observedAt'));
    if (nestedObserved) return nestedObserved;
  }
  return null;
}

function resolveCitationMetaLookupKey(meta: AssistantCitationMeta): {
  readonly exactKey: string;
  readonly baseSlug: string;
} | null {
  const rawExplicitVariant =
    typeof meta.variantKey === 'string'
      ? meta.variantKey.trim().toLowerCase()
      : '';
  const explicitVariant =
    rawExplicitVariant && SAFE_CITED_VARIANT_KEY_RE.test(rawExplicitVariant)
      ? rawExplicitVariant
      : undefined;
  const urlCandidate = meta.canonical_citation_url ?? meta.href ?? undefined;
  if (typeof urlCandidate === 'string' && urlCandidate.trim()) {
    const parsed = parseCitedCatalogPath(urlCandidate);
    if (parsed) {
      const resolvedVariant = parsed.variantKey ?? explicitVariant;
      const exactKey = resolvedVariant
        ? `${parsed.slug}?v=${resolvedVariant}`
        : parsed.slug;
      return { exactKey, baseSlug: parsed.slug };
    }
  }
  const rawSlug =
    typeof meta.slug === 'string' ? meta.slug.trim().toLowerCase() : '';
  const slug = sanitizeTraySlug(rawSlug);
  if (!slug) return null;
  return {
    exactKey: explicitVariant ? `${slug}?v=${explicitVariant}` : slug,
    baseSlug: slug,
  };
}

function mergeAssistantCitationMetaLists(
  prev: readonly AssistantCitationMeta[] | undefined,
  incoming: readonly AssistantCitationMeta[] | undefined
): AssistantCitationMeta[] {
  const byKey = new Map<string, AssistantCitationMeta>();
  const addList = (list: readonly AssistantCitationMeta[] | undefined) => {
    if (!safeIsArray(list)) return;
    for (let i = 0; i < list.length; i += 1) {
      const entry = list[i];
      if (!isPlainRecord(entry)) continue;
      const meta = entry as AssistantCitationMeta;
      const observedAt =
        parseVerifiedObservedAtIso(readSafeOwnProp(entry, 'observed_at')) ??
        parseVerifiedObservedAtIso(readSafeOwnProp(entry, 'price_observed_at'));
      const buyerRating = parseSafeDecimalNumber(
        readSafeOwnProp(entry, 'bayesian_rating_5') ??
          readSafeOwnProp(entry, 'buyerRating') ??
          readSafeOwnProp(entry, 'buyer_rating') ??
          readSafeOwnProp(entry, 'avg_rating')
      );
      const validBuyerRating =
        buyerRating !== null && buyerRating > 0 && buyerRating <= 5
          ? buyerRating
          : undefined;
      const reviewCountRaw = parseSafeDecimalNumber(
        readSafeOwnProp(entry, 'authentic_review_count') ??
          readSafeOwnProp(entry, 'reviewCount') ??
          readSafeOwnProp(entry, 'review_count')
      );
      const validReviewCount =
        reviewCountRaw !== null &&
        reviewCountRaw >= 0 &&
        reviewCountRaw <= 10_000_000
          ? Math.round(reviewCountRaw)
          : undefined;
      const expertScoreRaw = parseSafeDecimalNumber(
        readSafeOwnProp(entry, 'expertScore10') ??
          readSafeOwnProp(entry, 'expert_score_10') ??
          readSafeOwnProp(entry, 'expert_rating_10')
      );
      const validExpertScore =
        expertScoreRaw !== null && expertScoreRaw > 0 && expertScoreRaw <= 10
          ? expertScoreRaw
          : undefined;
      const rawOrigin =
        readSafeOwnProp(entry, 'expertScoreOrigin') ??
        readSafeOwnProp(entry, 'expert_score_origin');
      const validOrigin =
        rawOrigin === 'external_expert' ||
        rawOrigin === 'automated_benchmark' ||
        rawOrigin === 'mixed'
          ? rawOrigin
          : undefined;
      const rawCurrency = readSafeOwnProp(entry, 'currency');
      const validCurrency =
        typeof rawCurrency === 'string' &&
        rawCurrency.trim().toUpperCase() === 'PCT'
          ? 'PCT'
          : rawCurrency === 'VND'
            ? 'VND'
            : undefined;
      const isBaitPrice = readSafeOwnProp(entry, 'is_bait_price') === true;
      const rawPrice = isBaitPrice
        ? null
        : parseSafeDecimalNumber(
            readSafeOwnProp(entry, 'verified_min_price_vnd') ??
              readSafeOwnProp(entry, 'lowestPrice') ??
              readSafeOwnProp(entry, 'lowest_price') ??
              readSafeOwnProp(entry, 'min_price') ??
              readSafeOwnProp(entry, 'price_current')
          );
      const maxPrice = validCurrency === 'PCT' ? 100 : MAX_VALID_VND_PRICE;
      const validPrice =
        rawPrice !== null && rawPrice > 0 && rawPrice <= maxPrice
          ? validCurrency === 'PCT'
            ? Math.round(rawPrice * 100) / 100
            : Math.round(rawPrice)
          : undefined;
      const rawDealBadge =
        readSafeOwnProp(entry, 'dealBadge') ??
        readSafeOwnProp(entry, 'deal_badge');
      const validDealBadge: AssistantDealBadgeKind | undefined =
        rawDealBadge === 'genuine_all_time_low' ||
        rawDealBadge === 'best_market_deal' ||
        rawDealBadge === 'inflated_fake_sale'
          ? rawDealBadge
          : undefined;
      const hasCardData =
        validBuyerRating !== undefined ||
        validExpertScore !== undefined ||
        validPrice !== undefined ||
        validDealBadge !== undefined;
      if (!observedAt && !hasCardData) continue;
      const resolved = resolveCitationMetaLookupKey(meta);
      if (!resolved) continue;
      const existing = byKey.get(resolved.exactKey);
      const bestIso = observedAt
        ? pickFresherObservedAtIso(
            existing?.observed_at ?? undefined,
            observedAt
          )
        : (existing?.observed_at ?? undefined);
      // Pair price & deal badge strictly with the winning freshness timestamp so
      // a stale citation never overwrites a fresher price/deal state.
      const existingMs = existing?.observed_at
        ? Date.parse(existing.observed_at)
        : Number.NaN;
      const incomingMs = observedAt ? Date.parse(observedAt) : Number.NaN;
      const incomingWinsFreshness =
        !existing ||
        !Number.isFinite(existingMs) ||
        (Number.isFinite(incomingMs) && incomingMs >= existingMs);
      if (!existing && byKey.size >= MAX_CITATION_META_ITEMS) continue;
      const rawVariant =
        typeof meta.variantKey === 'string' &&
        SAFE_CITED_VARIANT_KEY_RE.test(meta.variantKey.trim())
          ? meta.variantKey.trim().toLowerCase()
          : resolved.exactKey.includes('?v=')
            ? resolved.exactKey.split('?v=', 2)[1]
            : undefined;
      const mergedHref =
        typeof meta.href === 'string' && meta.href.trim()
          ? meta.href.trim()
          : existing?.href;
      const mergedCanonicalUrl =
        typeof meta.canonical_citation_url === 'string' &&
        meta.canonical_citation_url.trim()
          ? meta.canonical_citation_url.trim()
          : existing?.canonical_citation_url;
      const nextPrice =
        incomingWinsFreshness && validPrice !== undefined
          ? validPrice
          : existing?.lowestPrice;
      const nextCurrency =
        incomingWinsFreshness && validPrice !== undefined
          ? (validCurrency ?? existing?.currency)
          : (existing?.currency ?? validCurrency);
      const nextDealBadge =
        incomingWinsFreshness && validDealBadge !== undefined
          ? validDealBadge
          : existing?.dealBadge;
      byKey.set(resolved.exactKey, {
        slug: resolved.baseSlug,
        ...(mergedHref ? { href: mergedHref } : {}),
        ...(mergedCanonicalUrl
          ? { canonical_citation_url: mergedCanonicalUrl }
          : {}),
        ...(rawVariant ? { variantKey: rawVariant } : {}),
        ...(bestIso ? { observed_at: bestIso } : {}),
        ...(validBuyerRating !== undefined
          ? { buyerRating: validBuyerRating }
          : existing?.buyerRating !== undefined
            ? { buyerRating: existing.buyerRating }
            : {}),
        ...(validReviewCount !== undefined
          ? { reviewCount: validReviewCount }
          : existing?.reviewCount !== undefined
            ? { reviewCount: existing.reviewCount }
            : {}),
        ...(validExpertScore !== undefined
          ? { expertScore10: validExpertScore }
          : existing?.expertScore10 !== undefined
            ? { expertScore10: existing.expertScore10 }
            : {}),
        ...(validOrigin !== undefined
          ? { expertScoreOrigin: validOrigin }
          : existing?.expertScoreOrigin !== undefined
            ? { expertScoreOrigin: existing.expertScoreOrigin }
            : {}),
        ...(nextPrice !== undefined ? { lowestPrice: nextPrice } : {}),
        ...(nextCurrency !== undefined ? { currency: nextCurrency } : {}),
        ...(nextDealBadge !== undefined ? { dealBadge: nextDealBadge } : {}),
      });
    }
  };
  addList(prev);
  addList(incoming);
  return Array.from(byKey.values());
}

/**
 * Extracts bounded, validated citation freshness metadata (`observed_at`) from
 * structured upstream assistant responses, SSE frames, or MCP tool results.
 * Never fabricates timestamps when `observed_at` is missing, `'unknown'`, or invalid.
 */
export function extractAssistantCitationMetadata(
  payload: unknown
): AssistantCitationMeta[] {
  const collected: AssistantCitationMeta[] = [];
  const seen = new Set<object>();

  const visit = (node: unknown, depth: number) => {
    if (
      depth > MAX_CITATION_META_DEPTH ||
      collected.length >= MAX_CITATION_META_ITEMS ||
      node === null ||
      node === undefined
    ) {
      return;
    }
    if (typeof node === 'string') {
      const trimmed = node.trim();
      if (
        depth < MAX_CITATION_META_DEPTH &&
        (trimmed.startsWith('{') || trimmed.startsWith('[')) &&
        trimmed.length <= 65_536
      ) {
        const parsed = safeParseJson(trimmed, 65_536);
        if (parsed !== null) {
          visit(parsed, depth + 1);
        }
      }
      return;
    }
    if (typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (safeIsArray(node)) {
      const limit = Math.min(node.length, MAX_CITATION_META_ITEMS);
      for (let i = 0; i < limit; i += 1) {
        visit(node[i], depth + 1);
      }
      return;
    }

    if (!isPlainRecord(node)) return;

    const observedAt = readObservedAtFromRecord(node);
    const rawUrl =
      readSafeOwnProp(node, 'canonical_citation_url') ??
      readSafeOwnProp(node, 'href') ??
      readSafeOwnProp(node, 'url') ??
      readSafeOwnProp(node, 'product_href') ??
      readSafeOwnProp(node, 'productHref');
    const rawSlug =
      readSafeOwnProp(node, 'slug') ??
      readSafeOwnProp(node, 'product_slug') ??
      readSafeOwnProp(node, 'productSlug');
    const rawVariant =
      readSafeOwnProp(node, 'variant_key') ??
      readSafeOwnProp(node, 'variantKey');
    const parsedUrl =
      typeof rawUrl === 'string' ? parseCitedCatalogPath(rawUrl) : null;
    // Parse variant-pinned `slug@variant` BEFORE running the action-card probe
    // so the probe receives the real normalized slug, category, and variant.
    let rawBaseSlug = '';
    let pinVariant: string | undefined;
    if (typeof rawSlug === 'string') {
      const trimmedSlug = rawSlug.trim().toLowerCase();
      const atIdx = trimmedSlug.indexOf('@');
      if (atIdx > 0) {
        rawBaseSlug = trimmedSlug.slice(0, atIdx);
        const maybePin = trimmedSlug.slice(atIdx + 1);
        if (SAFE_CITED_VARIANT_KEY_RE.test(maybePin)) {
          pinVariant = maybePin;
        }
      } else {
        rawBaseSlug = trimmedSlug;
      }
    }
    const safeSlug =
      parsedUrl?.slug ?? (rawBaseSlug ? sanitizeTraySlug(rawBaseSlug) : null);
    const safeVariant =
      parsedUrl?.variantKey ??
      pinVariant ??
      (typeof rawVariant === 'string' &&
      SAFE_CITED_VARIANT_KEY_RE.test(rawVariant.trim())
        ? rawVariant.trim().toLowerCase()
        : undefined);
    const metaCategory =
      parsedUrl?.categorySlug ??
      readSafeOwnProp(node, 'category_slug') ??
      readSafeOwnProp(node, 'categorySlug') ??
      'smartphones';

    const metaCardProbe = extractAssistantActionCardData(
      {
        slug: safeSlug ?? 'probe',
        categorySlug: metaCategory,
        ...(safeVariant ? { variantKey: safeVariant } : {}),
        is_bait_price: readSafeOwnProp(node, 'is_bait_price'),
        buyerRating:
          readSafeOwnProp(node, 'bayesian_rating_5') ??
          readSafeOwnProp(node, 'buyerRating') ??
          readSafeOwnProp(node, 'buyer_rating') ??
          readSafeOwnProp(node, 'rating_score') ??
          readSafeOwnProp(node, 'user_rating_weighted'),
        average_rating:
          readSafeOwnProp(node, 'average_rating') ??
          readSafeOwnProp(node, 'avg_rating'),
        total_reviews: readSafeOwnProp(node, 'total_reviews'),
        authentic_review_count: readSafeOwnProp(node, 'authentic_review_count'),
        reviewCount:
          readSafeOwnProp(node, 'authentic_review_count') ??
          readSafeOwnProp(node, 'reviewCount') ??
          readSafeOwnProp(node, 'review_count') ??
          readSafeOwnProp(node, 'total_reviews'),
        expertScore10:
          readSafeOwnProp(node, 'expertScore10') ??
          readSafeOwnProp(node, 'expert_score_10') ??
          readSafeOwnProp(node, 'expert_rating_10'),
        expert_rating: readSafeOwnProp(node, 'expert_rating'),
        expertScoreOrigin:
          readSafeOwnProp(node, 'expertScoreOrigin') ??
          readSafeOwnProp(node, 'expert_score_origin'),
        lowestPrice:
          readSafeOwnProp(node, 'verified_min_price_vnd') ??
          readSafeOwnProp(node, 'lowestPrice') ??
          readSafeOwnProp(node, 'lowest_price') ??
          readSafeOwnProp(node, 'min_price') ??
          readSafeOwnProp(node, 'price_current'),
        currency: readSafeOwnProp(node, 'currency'),
        dealBadge:
          readSafeOwnProp(node, 'dealBadge') ??
          readSafeOwnProp(node, 'deal_badge') ??
          readSafeOwnProp(node, 'price_verdict') ??
          readSafeOwnProp(node, 'verdict'),
      },
      null
    );
    const hasCardSignals =
      metaCardProbe !== null &&
      (metaCardProbe.buyerRating5 !== null ||
        metaCardProbe.expertScore10 !== null ||
        metaCardProbe.lowestPriceVnd !== null ||
        metaCardProbe.dealBadge !== null);
    if ((observedAt || hasCardSignals) && safeSlug) {
      collected.push({
        slug: safeSlug,
        ...(parsedUrl ? { href: parsedUrl.href } : {}),
        ...(typeof rawUrl === 'string' && rawUrl.trim()
          ? { canonical_citation_url: rawUrl.trim() }
          : {}),
        ...(safeVariant ? { variantKey: safeVariant } : {}),
        ...(observedAt ? { observed_at: observedAt } : {}),
        ...(metaCardProbe && metaCardProbe.buyerRating5 !== null
          ? { buyerRating: metaCardProbe.buyerRating5 }
          : {}),
        ...(metaCardProbe && metaCardProbe.reviewCount !== null
          ? { reviewCount: metaCardProbe.reviewCount }
          : {}),
        ...(metaCardProbe && metaCardProbe.expertScore10 !== null
          ? { expertScore10: metaCardProbe.expertScore10 }
          : {}),
        ...(metaCardProbe && metaCardProbe.isAutomatedBenchmark
          ? { expertScoreOrigin: 'automated_benchmark' as const }
          : {}),
        ...(metaCardProbe && metaCardProbe.lowestPriceVnd !== null
          ? {
              lowestPrice: metaCardProbe.lowestPriceVnd,
              currency: metaCardProbe.currency,
            }
          : {}),
        ...(metaCardProbe && metaCardProbe.dealBadge !== null
          ? { dealBadge: metaCardProbe.dealBadge }
          : {}),
      });
    }

    for (const containerKey of [
      'citations',
      'sources',
      'items',
      'products',
      'deals',
      'offers',
      'results',
      'payload',
      'data',
      'message',
      'metadata',
      'output',
      'tool_result',
      'result',
    ]) {
      const child = readSafeOwnProp(node, containerKey);
      if (child !== undefined && child !== null) {
        visit(child, depth + 1);
      }
    }
  };

  visit(payload, 0);
  return mergeAssistantCitationMetaLists(undefined, collected);
}

/**
 * Merges validated `observed_at` timestamps from structured message citations
 * onto extracted catalog citation cards (exact `slug?v=variant` takes priority
 * over base `slug`, and structured timestamps take priority over inline Markdown
 * timestamps). Never fabricates timestamps.
 */
export function mergeAssistantCitationFreshness(
  items: readonly AssistantCitedCatalogItem[],
  citations?: readonly AssistantCitationMeta[] | null
): AssistantCitedCatalogItem[] {
  if (!safeIsArray(items) || items.length === 0) return [];
  const exactMap = new Map<string, string>();
  const baseMap = new Map<string, string>();

  if (safeIsArray(citations)) {
    for (let i = 0; i < citations.length; i += 1) {
      const entry = citations[i];
      if (!isPlainRecord(entry)) continue;
      const meta = entry as AssistantCitationMeta;
      const observedAt =
        parseVerifiedObservedAtIso(readSafeOwnProp(entry, 'observed_at')) ??
        parseVerifiedObservedAtIso(readSafeOwnProp(entry, 'price_observed_at'));
      if (!observedAt) continue;
      const resolved = resolveCitationMetaLookupKey(meta);
      if (!resolved) continue;
      const nextExact = pickFresherObservedAtIso(
        exactMap.get(resolved.exactKey),
        observedAt
      );
      if (nextExact) exactMap.set(resolved.exactKey, nextExact);
      if (resolved.exactKey === resolved.baseSlug) {
        const nextBase = pickFresherObservedAtIso(
          baseMap.get(resolved.baseSlug),
          observedAt
        );
        if (nextBase) baseMap.set(resolved.baseSlug, nextBase);
      }
    }
  }

  return items.map((item) => {
    const exactKey = item.variantKey
      ? `${item.slug}?v=${item.variantKey}`
      : item.slug;
    const resolvedIso = item.variantKey
      ? (exactMap.get(exactKey) ?? parseVerifiedObservedAtIso(item.observed_at))
      : (exactMap.get(exactKey) ??
        baseMap.get(item.slug) ??
        parseVerifiedObservedAtIso(item.observed_at));
    if (!resolvedIso) {
      if (item.observed_at === undefined) return item;
      const { observed_at: _drop, ...rest } = item;
      return rest;
    }
    if (item.observed_at === resolvedIso) return item;
    return { ...item, observed_at: resolvedIso };
  });
}

/**
 * Extracts deduplicated canonical Rate catalog item citations (`/{category}/{slug}`)
 * from an assistant Markdown reply while ignoring code blocks, external domains,
 * non-catalog routes (`/compare`, `/deals`, `/merchants`, `/businesses`), and unsafe slugs.
 * Verified `observed_at` timestamps are merged exclusively from structured citation
 * metadata via `mergeAssistantCitationFreshness` (never inferred from model prose).
 */
export function extractAssistantCitedCatalogItems(
  markdown: unknown,
  maxItems = DEFAULT_MAX_CITED_ITEMS
): AssistantCitedCatalogItem[] {
  if (typeof markdown !== 'string' || markdown.length === 0) return [];
  const cap = Number.isFinite(maxItems)
    ? Math.min(Math.max(Math.trunc(maxItems), 1), HARD_MAX_CITED_ITEMS)
    : DEFAULT_MAX_CITED_ITEMS;
  const bounded = sliceUtf16Safe(
    stripLoneSurrogates(markdown),
    MAX_CITATION_SCAN_CHARS
  );
  const scrubbed = stripMarkdownCodeRegions(bounded);

  const byCitationKey = new Map<
    string,
    { item: AssistantCitedCatalogItem; hasExplicitLabel: boolean }
  >();

  for (const match of scrubbed.matchAll(UNIFIED_CITATION_TOKEN_RE)) {
    const matchIdx = match.index ?? 0;
    const mdTarget = match[2];
    let parsed: ReturnType<typeof parseCitedCatalogPath> = null;
    let explicitLabel: string | null = null;

    if (typeof mdTarget === 'string' && mdTarget.length > 0) {
      if (matchIdx > 0 && scrubbed.charAt(matchIdx - 1) === '!') {
        continue;
      }
      parsed = parseCitedCatalogPath(mdTarget);
      if (!parsed) continue;
      explicitLabel = cleanCitationLinkLabel(match[1] ?? '');
    } else {
      const bareUrl = match[3];
      if (typeof bareUrl !== 'string' || bareUrl.length === 0) continue;
      const cleanedBare = bareUrl.replace(/[).,;:!?]+$/, '');
      parsed = parseCitedCatalogPath(cleanedBare);
      if (!parsed) continue;
    }

    const citationKey = parsed.variantKey
      ? `${parsed.slug}?v=${parsed.variantKey}`
      : parsed.slug;

    const existing = byCitationKey.get(citationKey);
    if (existing) {
      if (!existing.hasExplicitLabel && explicitLabel) {
        byCitationKey.set(citationKey, {
          item: { ...existing.item, name: explicitLabel },
          hasExplicitLabel: true,
        });
      }
      continue;
    }

    if (byCitationKey.size >= cap) continue;
    byCitationKey.set(citationKey, {
      item: {
        ...parsed,
        name: explicitLabel ?? humanizeCitedCatalogSlug(parsed.slug),
      },
      hasExplicitLabel: explicitLabel !== null,
    });
  }

  return Array.from(byCitationKey.values(), (entry) => entry.item);
}

/**
 * Computes the compare-tray / `/compare?slugs=...` token for a cited catalog item,
 * preserving `?v=<variantKey>` pins as `slug@variantKey` whenever the pin matches
 * `PIN_REGEX` in `@/lib/item-compare` and fits within the 160-char tray slug cap.
 */
export function getAssistantCitationCompareSlug(
  item: AssistantCitedCatalogItem
): string {
  if (!isPlainRecord(item)) return '';
  const slug = sanitizeTraySlug(readSafeOwnProp(item, 'slug'));
  if (!slug) return '';
  const rawVariantKey = readSafeOwnProp(item, 'variantKey');
  if (typeof rawVariantKey === 'string') {
    const trimmedVariant = rawVariantKey.trim().toLowerCase();
    if (
      COMPARE_PIN_VARIANT_KEY_RE.test(trimmedVariant) &&
      slug.length + 1 + trimmedVariant.length <= MAX_COMPARE_TRAY_SLUG_LEN
    ) {
      const pinned = sanitizeTraySlug(`${slug}@${trimmedVariant}`);
      if (pinned) return pinned;
    }
  }
  return slug;
}

/**
 * Resolves a 1-tap `Compare 1v1` destination when an assistant reply cites at least
 * two distinct items in the same canonical category. Falls back to `/compare?cat=...&slugs=...`
 * whenever either item carries a `?v=` variant pin (`slug@variantKey`), contains `-vs-`,
 * or cannot round-trip through `/compare/{a}-vs-{b}`.
 */
export function resolveAssistantCitedVersusHref(
  items: readonly AssistantCitedCatalogItem[]
): AssistantCitedVersusTarget | null {
  if (!safeIsArray(items) || items.length < 2) return null;
  const firstByCategory = new Map<
    CanonicalCitedCategorySlug,
    AssistantCitedCatalogItem
  >();
  for (const entry of items) {
    if (!isPlainRecord(entry)) continue;
    const slug = sanitizeTraySlug(readSafeOwnProp(entry, 'slug'));
    const rawCat = readSafeOwnProp(entry, 'categorySlug');
    if (
      !slug ||
      typeof rawCat !== 'string' ||
      !isCanonicalTrayCategorySlug(rawCat)
    ) {
      continue;
    }
    const rawVariantKey = readSafeOwnProp(entry, 'variantKey');
    const safeVariantKey =
      typeof rawVariantKey === 'string' &&
      SAFE_CITED_VARIANT_KEY_RE.test(rawVariantKey.trim())
        ? rawVariantKey.trim().toLowerCase()
        : undefined;
    const name =
      sanitizeInlineText(readSafeOwnProp(entry, 'name'), 140, true) ||
      humanizeCitedCatalogSlug(slug);
    const normalized: AssistantCitedCatalogItem = {
      slug,
      name,
      categorySlug: rawCat,
      categoryPath: `/${rawCat}`,
      href: safeVariantKey
        ? `/${rawCat}/${slug}?v=${encodeURIComponent(safeVariantKey)}`
        : `/${rawCat}/${slug}`,
      ...(safeVariantKey ? { variantKey: safeVariantKey } : {}),
    };
    const previous = firstByCategory.get(rawCat);
    if (!previous) {
      firstByCategory.set(rawCat, normalized);
      continue;
    }
    if (previous.slug === normalized.slug) {
      continue;
    }
    const tokenA = getAssistantCitationCompareSlug(previous);
    const tokenB = getAssistantCitationCompareSlug(normalized);
    const hasVariantPin = tokenA.includes('@') || tokenB.includes('@');
    const [firstSlug, secondSlug] = canonicalVersusOrder(
      previous.slug,
      normalized.slug
    );
    const canUseVersusRoute =
      !hasVariantPin &&
      !firstSlug.toLowerCase().includes('-vs-') &&
      !secondSlug.toLowerCase().includes('-vs-') &&
      isParseableVersusPair(firstSlug, secondSlug);
    const href = canUseVersusRoute
      ? versusHref(previous.slug, normalized.slug)
      : `/compare?cat=${encodeURIComponent(rawCat)}&slugs=${encodeURIComponent(`${tokenA},${tokenB}`)}`;
    return {
      href,
      categorySlug: rawCat,
      slugA: tokenA,
      slugB: tokenB,
      nameA: previous.name,
      nameB: normalized.name,
    };
  }
  return null;
}

/**
 * Resolves a 1-tap `/watchlist?items=...` combo-cart handoff URL when an assistant
 * reply cites 2 to 5 distinct eligible VND retail products (excluding place,
 * organization, `bank-savings`, and `credit-cards` categories, deduplicating
 * variants of the same base slug, and validating tokens before capping at 5).
 */
export function resolveAssistantCitedComboCartHref(
  items: readonly AssistantCitedCatalogItem[]
): string | null {
  if (!safeIsArray(items) || items.length < 2) return null;
  const eligibleSlugs: string[] = [];
  const seenLower = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    if (!Object.hasOwn(items, i)) continue;
    const entry = items[i];
    if (!isPlainRecord(entry)) continue;
    if (
      !isAssistantWatchPriceEligible(
        entry as unknown as AssistantCitedCatalogItem
      ) ||
      !isRetailBuyOrWaitCategorySlug(readSafeOwnProp(entry, 'categorySlug'))
    ) {
      continue;
    }
    const rawSlug = sanitizeWatchlistSlug(readSafeOwnProp(entry, 'slug'));
    if (!rawSlug) continue;
    const baseSlug = rawSlug.split('@', 1)[0] ?? rawSlug;
    if (!isValidComboSlugToken(baseSlug)) continue;
    const lowerBase = baseSlug.toLowerCase();
    if (Set.prototype.has.call(seenLower, lowerBase)) continue;
    Set.prototype.add.call(seenLower, lowerBase);
    eligibleSlugs.push(baseSlug);
    if (eligibleSlugs.length >= 5) break;
  }
  return buildWatchlistComboHref(eligibleSlugs, { minItems: 2, maxItems: 5 });
}

export function toggleAssistantCitedCompareItem(
  item: AssistantCitedCatalogItem
): { added: boolean; limitReached: boolean } {
  if (!isPlainRecord(item)) {
    return { added: false, limitReached: false };
  }
  const baseSlug = sanitizeTraySlug(readSafeOwnProp(item, 'slug'));
  const compareSlug = getAssistantCitationCompareSlug(item);
  const rawCat = readSafeOwnProp(item, 'categorySlug');
  if (
    !baseSlug ||
    !compareSlug ||
    typeof rawCat !== 'string' ||
    !isCanonicalTrayCategorySlug(rawCat)
  ) {
    return { added: false, limitReached: false };
  }
  const name =
    sanitizeInlineText(readSafeOwnProp(item, 'name'), 140, true) ||
    humanizeCitedCatalogSlug(baseSlug);
  try {
    const res = toggleCompareTrayItem({
      slug: compareSlug,
      name,
      brand: '',
      thumbnail: null,
      min_price: 0,
      categorySlug: rawCat,
      categoryPath: `/${rawCat}`,
    });
    return {
      added: Boolean(res.added),
      limitReached: Boolean(res.limitReached),
    };
  } catch {
    return { added: false, limitReached: false };
  }
}

export function isAssistantWatchPriceEligible(
  item: AssistantCitedCatalogItem
): boolean {
  if (!isPlainRecord(item)) return false;
  const slug = sanitizeWatchlistSlug(readSafeOwnProp(item, 'slug'));
  const rawCat = readSafeOwnProp(item, 'categorySlug');
  if (
    !slug ||
    typeof rawCat !== 'string' ||
    !isCanonicalTrayCategorySlug(rawCat)
  ) {
    return false;
  }
  return !isNonRetailCategoryOrEntity(rawCat);
}

function resolveLowestCurrentOfferPrice(
  rawOffers: unknown,
  currency: 'VND' | 'PCT',
  nowMs: number = Date.now()
): number {
  if (!safeIsArray(rawOffers)) return 0;
  let lowest = 0;
  for (const entry of rawOffers) {
    if (!isPlainRecord(entry)) continue;
    if (readSafeOwnProp(entry, 'is_bait_price') === true) {
      continue;
    }
    const merchant = readSafeOwnProp(entry, 'merchant');
    const rawPlatform =
      readSafeOwnProp(entry, 'platform') ??
      (isPlainRecord(merchant)
        ? readSafeOwnProp(merchant, 'platform')
        : undefined);
    const rawObserved =
      readSafeOwnProp(entry, 'observed_at') ??
      readSafeOwnProp(entry, 'price_observed_at') ??
      readSafeOwnProp(entry, 'last_crawled_at');
    if (
      !isOfferCurrent(
        {
          availability: toOfferAvailability(
            readSafeOwnProp(entry, 'availability')
          ),
          platform: typeof rawPlatform === 'string' ? rawPlatform : null,
          observed_at: typeof rawObserved === 'string' ? rawObserved : null,
        },
        nowMs
      )
    ) {
      continue;
    }
    const rawOfferPrice =
      readSafeOwnProp(entry, 'price_current') ??
      readSafeOwnProp(entry, 'price');
    const candidate = sanitizeWatchlistPrice(rawOfferPrice, currency);
    if (candidate > 0 && (lowest === 0 || candidate < lowest)) {
      lowest = candidate;
    }
  }
  return lowest;
}

export function getAssistantCitationWatchKey(
  item: AssistantCitedCatalogItem
): string {
  if (!isPlainRecord(item)) return '';
  const slug = sanitizeWatchlistSlug(readSafeOwnProp(item, 'slug')) ?? '';
  if (!slug) return '';
  const rawVariantKey = readSafeOwnProp(item, 'variantKey');
  const safeVariantKey =
    typeof rawVariantKey === 'string' &&
    SAFE_CITED_VARIANT_KEY_RE.test(rawVariantKey.trim())
      ? rawVariantKey.trim().toLowerCase()
      : '';
  return safeVariantKey ? `${slug}?v=${safeVariantKey}` : slug;
}

function resolveCitationWatchedSlug(
  item: AssistantCitedCatalogItem,
  watchedSlugs: ReadonlySet<string>,
  resolvedByKey?: ReadonlyMap<string, string>
): string | null {
  const watchKey = getAssistantCitationWatchKey(item);
  if (!watchKey) return null;
  const mappedSlug = resolvedByKey?.get(watchKey);
  if (mappedSlug && watchedSlugs.has(mappedSlug)) {
    return mappedSlug;
  }
  const rawVariantKey = readSafeOwnProp(item, 'variantKey');
  const safeVariantKey =
    typeof rawVariantKey === 'string' &&
    SAFE_CITED_VARIANT_KEY_RE.test(rawVariantKey.trim())
      ? rawVariantKey.trim().toLowerCase()
      : '';
  if (!safeVariantKey) {
    return watchedSlugs.has(item.slug) ? item.slug : null;
  }
  const inferredVariantSlug = sanitizeWatchlistSlug(
    `${item.slug}-${safeVariantKey}`
  );
  if (inferredVariantSlug && watchedSlugs.has(inferredVariantSlug)) {
    return inferredVariantSlug;
  }
  return null;
}

function matchesRequestedVariantResponse(
  safeVariantKey: string,
  data: Record<string, unknown>,
  product: Record<string, unknown>,
  apiProductSlug: string | null
): boolean {
  if (!safeVariantKey) return true;
  if (Object.hasOwn(data, 'selected_variant')) {
    const rawSelectedVariant = readSafeOwnProp(data, 'selected_variant');
    if (typeof rawSelectedVariant !== 'string') return false;
    const normalized = rawSelectedVariant.trim().toLowerCase();
    return (
      SAFE_CITED_VARIANT_KEY_RE.test(normalized) &&
      normalized === safeVariantKey
    );
  }
  if (Object.hasOwn(product, 'variant_key')) {
    const rawProductVariantKey = readSafeOwnProp(product, 'variant_key');
    if (typeof rawProductVariantKey !== 'string') return false;
    const normalized = rawProductVariantKey.trim().toLowerCase();
    return (
      SAFE_CITED_VARIANT_KEY_RE.test(normalized) &&
      normalized === safeVariantKey
    );
  }
  if (
    apiProductSlug &&
    (apiProductSlug === safeVariantKey ||
      apiProductSlug.endsWith(`-${safeVariantKey}`))
  ) {
    return true;
  }
  return false;
}

export async function toggleAssistantCitedWatchlistItem(
  item: AssistantCitedCatalogItem,
  options?: ToggleAssistantWatchlistOptions
): Promise<ToggleAssistantWatchlistResult> {
  if (!isPlainRecord(item)) {
    return { watched: false };
  }
  const slug = sanitizeWatchlistSlug(readSafeOwnProp(item, 'slug'));
  const rawCat = readSafeOwnProp(item, 'categorySlug');
  if (
    !slug ||
    typeof rawCat !== 'string' ||
    !isCanonicalTrayCategorySlug(rawCat)
  ) {
    return { watched: false };
  }
  const fallbackName =
    sanitizeInlineText(readSafeOwnProp(item, 'name'), 140, true) ||
    humanizeCitedCatalogSlug(slug);

  const rawVariantKey = readSafeOwnProp(item, 'variantKey');
  const safeVariantKey =
    typeof rawVariantKey === 'string' &&
    SAFE_CITED_VARIANT_KEY_RE.test(rawVariantKey.trim())
      ? rawVariantKey.trim().toLowerCase()
      : '';
  const citationKey = safeVariantKey ? `${slug}?v=${safeVariantKey}` : slug;
  const knownResolvedSlug = sanitizeWatchlistSlug(options?.knownResolvedSlug);
  const inferredVariantSlug = safeVariantKey
    ? sanitizeWatchlistSlug(`${slug}-${safeVariantKey}`)
    : null;

  try {
    const current = getWatchlist();
    if (safeIsArray(current)) {
      const candidateImmediateSlugs = [
        knownResolvedSlug,
        !safeVariantKey ? slug : inferredVariantSlug,
      ].filter((s): s is string => typeof s === 'string' && s.length > 0);
      for (const candidateSlug of candidateImmediateSlugs) {
        if (
          current.some(
            (entry) => readSafeOwnProp(entry, 'slug') === candidateSlug
          )
        ) {
          removeWatchlistItem(candidateSlug);
          return { watched: false, resolvedSlug: candidateSlug };
        }
      }
    }
  } catch {
    return { watched: false };
  }

  if (isNonRetailCategoryOrEntity(rawCat)) {
    return { watched: false };
  }

  const rawLocale = options?.locale;
  const safeLocale =
    rawLocale === 'en' || rawLocale === 'vi' ? rawLocale : 'vi';
  const fetchFn =
    options?.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  const signal = options?.signal;

  let resolvedSlug = knownResolvedSlug || inferredVariantSlug || slug;
  let currency: 'VND' | 'PCT' = resolveListingPriceCurrency({
    categorySlug: rawCat,
  });
  let resolvedName = fallbackName;
  let resolvedBrand = '';
  let resolvedThumbnail: string | null = null;
  let buyerRating: number | undefined;
  let reviewCount: number | undefined;
  let expertScoreOrigin:
    'external_expert' | 'automated_benchmark' | 'mixed' | undefined;
  let basePrice = 0;
  let verifiedRequestedVariant = !safeVariantKey;

  if (typeof fetchFn === 'function') {
    const variantQuery = safeVariantKey
      ? `&v=${encodeURIComponent(safeVariantKey)}`
      : '';
    const productTimeout = createLinkedTimeoutController(
      signal,
      options?.timeoutMs ?? ASSISTANT_PRODUCT_FETCH_TIMEOUT_MS,
      ASSISTANT_PRODUCT_FETCH_TIMEOUT_MS
    );
    const maxProductBytes = resolvePositiveIntBound(
      options?.maxResponseBytes,
      MAX_ASSISTANT_PRODUCT_RESPONSE_BYTES
    );
    try {
      const fetchResult = await fetchAssistantWithSignalRace(
        () =>
          fetchFn(
            `/api/v1/rate/products/${encodeURIComponent(slug)}?locale=${encodeURIComponent(safeLocale)}${variantQuery}`,
            {
              method: 'GET',
              credentials: 'same-origin',
              redirect: 'error',
              headers: { Accept: 'application/json' },
              signal: productTimeout.signal,
            }
          ),
        productTimeout.signal
      );
      if (fetchResult.aborted) {
        if (isAssistantSignalAborted(signal)) {
          return { watched: false };
        }
      } else {
        const res = fetchResult.response;
        if (isAssistantSignalAborted(signal)) {
          cancelUnreadResponseBody(res as Response);
          return { watched: false };
        }
        const meta = readSafeAssistantResponseMeta(res);
        if (!meta.valid || !meta.ok || meta.isNoContent) {
          cancelUnreadResponseBody(res as Response);
        } else {
          const jsonResult = await readBoundedAssistantJsonResponse(
            res,
            maxProductBytes,
            productTimeout.signal
          );
          if (isAssistantSignalAborted(signal)) {
            return { watched: false };
          }
          const payload = jsonResult.ok ? jsonResult.value : null;
          const data =
            isPlainRecord(payload) && readSafeOwnProp(payload, 'ok') === true
              ? readSafeOwnProp(payload, 'data')
              : null;
          const product = isPlainRecord(data)
            ? readSafeOwnProp(data, 'product')
            : null;
          if (isPlainRecord(data) && isPlainRecord(product)) {
            const entityType = readSafeOwnProp(product, 'entity_type');
            if (isNonRetailCategoryOrEntity(rawCat, entityType)) {
              return { watched: false };
            }
            const apiProductSlug = sanitizeWatchlistSlug(
              readSafeOwnProp(product, 'slug')
            );
            if (
              safeVariantKey &&
              !matchesRequestedVariantResponse(
                safeVariantKey,
                data,
                product,
                apiProductSlug
              )
            ) {
              return { watched: false };
            }
            verifiedRequestedVariant = true;
            if (apiProductSlug) {
              resolvedSlug = apiProductSlug;
            }
            const metadata = readSafeOwnProp(product, 'metadata');
            currency = resolveListingPriceCurrency({
              categorySlug: rawCat,
              metadata,
              master: {
                slug: resolvedSlug,
                name:
                  typeof readSafeOwnProp(product, 'name') === 'string'
                    ? (readSafeOwnProp(product, 'name') as string)
                    : undefined,
                metadata,
              },
            });
            const apiName = sanitizeInlineText(
              readSafeOwnProp(product, 'display_name') ??
                readSafeOwnProp(product, 'name'),
              140,
              true
            );
            if (apiName) {
              resolvedName = apiName;
            }
            resolvedBrand = sanitizeInlineText(
              readSafeOwnProp(product, 'brand'),
              128,
              true
            );
            const rawThumb = readSafeOwnProp(product, 'thumbnail');
            const rawImages = readSafeOwnProp(product, 'images');
            const candidateThumb =
              typeof rawThumb === 'string' && rawThumb.trim()
                ? rawThumb
                : safeIsArray(rawImages) && typeof rawImages[0] === 'string'
                  ? rawImages[0]
                  : null;
            resolvedThumbnail =
              typeof candidateThumb === 'string'
                ? sanitizeInlineText(candidateThumb, 2_048, false) || null
                : null;

            buyerRating = sanitizeWatchlistBuyerRating(
              readSafeOwnProp(product, 'rating_score_5') ??
                readSafeOwnProp(product, 'rating_score')
            );
            reviewCount = sanitizeWatchlistReviewCount(
              readSafeOwnProp(product, 'positive_review_count') ??
                readSafeOwnProp(product, 'total_reviews')
            );
            const rawOrigin =
              (isPlainRecord(data)
                ? readSafeOwnProp(data, 'expert_score_origin')
                : undefined) ?? readSafeOwnProp(product, 'expert_score_origin');
            if (
              rawOrigin === 'external_expert' ||
              rawOrigin === 'automated_benchmark' ||
              rawOrigin === 'mixed'
            ) {
              expertScoreOrigin = rawOrigin;
            }

            const productMin = sanitizeWatchlistPrice(
              readSafeOwnProp(product, 'min_price'),
              currency
            );
            const priceHistory = isPlainRecord(data)
              ? readSafeOwnProp(data, 'priceHistory')
              : null;
            const hasAuthoritativeHistoryMin =
              isPlainRecord(priceHistory) &&
              Object.hasOwn(priceHistory, 'currentMinPrice');
            const rawOffers = isPlainRecord(data)
              ? readSafeOwnProp(data, 'offers')
              : undefined;
            const hasOffersArray = safeIsArray(rawOffers);
            const historyMin = hasAuthoritativeHistoryMin
              ? sanitizeWatchlistPrice(
                  readSafeOwnProp(priceHistory, 'currentMinPrice'),
                  currency
                )
              : 0;
            const offerMin = hasOffersArray
              ? resolveLowestCurrentOfferPrice(rawOffers, currency)
              : 0;
            // Prefer freshness-validated `priceHistory.currentMinPrice` and current
            // offers over stored `product.min_price` so stale listings never inflate
            // or fabricate automatic watchlist targets (DOS/Rate#2531).
            basePrice = hasAuthoritativeHistoryMin
              ? historyMin > 0
                ? historyMin
                : hasOffersArray
                  ? offerMin
                  : 0
              : hasOffersArray
                ? offerMin
                : productMin;
          }
        }
      }
    } catch {
      if (isAssistantSignalAborted(signal)) {
        return { watched: false };
      }
    } finally {
      productTimeout.cleanup();
    }
  }

  if (!verifiedRequestedVariant) {
    return { watched: false };
  }

  try {
    const latestList = getWatchlist();
    if (
      safeIsArray(latestList) &&
      latestList.some(
        (entry) => readSafeOwnProp(entry, 'slug') === resolvedSlug
      )
    ) {
      return { watched: true, resolvedSlug };
    }
  } catch {
    return { watched: false };
  }

  const draft: AssistantWatchlistDraftMeta = {
    slug: resolvedSlug,
    citationKey,
    name: resolvedName,
    brand: resolvedBrand,
    categoryPath: `/${rawCat}`,
    thumbnail: resolvedThumbnail,
    currency,
    ...(buyerRating !== undefined ? { buyerRating } : {}),
    ...(reviewCount !== undefined ? { reviewCount } : {}),
    ...(expertScoreOrigin !== undefined ? { expertScoreOrigin } : {}),
  };

  if (basePrice <= 0) {
    // Never write a bogus priceWhenAdded: 0 / 10,000,000 VND fallback when no live price exists;
    // prompt the user with the inline target-price editor instead.
    return {
      watched: false,
      resolvedSlug,
      needsCustomTarget: true,
      draft,
    };
  }

  try {
    const targetPrice = computeWatchlistTargetPrice(basePrice, 5, currency);
    upsertWatchlistItem({
      slug: draft.slug,
      name: draft.name,
      brand: draft.brand,
      categoryPath: draft.categoryPath,
      currency: draft.currency,
      thumbnail: draft.thumbnail,
      priceWhenAdded: basePrice,
      targetPrice,
      addedAt: new Date().toISOString(),
      ...(draft.buyerRating !== undefined
        ? { buyerRating: draft.buyerRating }
        : {}),
      ...(draft.reviewCount !== undefined
        ? { reviewCount: draft.reviewCount }
        : {}),
      ...(draft.expertScoreOrigin !== undefined
        ? { expertScoreOrigin: draft.expertScoreOrigin }
        : {}),
    });
    return { watched: true, resolvedSlug };
  } catch {
    return { watched: false };
  }
}

export function saveAssistantCustomWatchlistTarget(
  draft: AssistantWatchlistDraftMeta,
  rawTargetInput: unknown
): boolean {
  if (!isPlainRecord(draft)) return false;
  const slug = sanitizeWatchlistSlug(readSafeOwnProp(draft, 'slug'));
  const rawName = sanitizeInlineText(readSafeOwnProp(draft, 'name'), 140, true);
  const rawCategoryPath = sanitizeInlineText(
    readSafeOwnProp(draft, 'categoryPath'),
    128,
    false
  );
  const rawCat = rawCategoryPath.replace(/^\/+/, '').split('/')[0] ?? '';
  if (
    !slug ||
    !rawName ||
    !isCanonicalTrayCategorySlug(rawCat) ||
    isNonRetailCategoryOrEntity(rawCat)
  ) {
    return false;
  }
  const currency: 'VND' | 'PCT' =
    readSafeOwnProp(draft, 'currency') === 'PCT' || rawCat === 'bank-savings'
      ? 'PCT'
      : 'VND';

  const parsed = parseSafeDecimalNumber(rawTargetInput);
  if (parsed === null || !Number.isFinite(parsed) || parsed <= 0) {
    return false;
  }

  let cleanTarget: number;
  if (currency === 'PCT') {
    const rounded = Math.round(parsed * 100) / 100;
    if (
      rounded < MIN_WATCHLIST_TARGET_PRICE_PCT ||
      rounded > MAX_WATCHLIST_QUERY_TARGET_PCT
    ) {
      return false;
    }
    cleanTarget = rounded;
  } else {
    const rounded = Math.round(parsed);
    if (
      !Number.isSafeInteger(rounded) ||
      rounded < MIN_WATCHLIST_TARGET_PRICE ||
      rounded > MAX_VALID_VND_PRICE
    ) {
      return false;
    }
    cleanTarget = rounded;
  }

  const rawOrigin = readSafeOwnProp(draft, 'expertScoreOrigin');
  const safeOrigin =
    rawOrigin === 'external_expert' ||
    rawOrigin === 'automated_benchmark' ||
    rawOrigin === 'mixed'
      ? rawOrigin
      : undefined;
  const rawThumb = readSafeOwnProp(draft, 'thumbnail');

  try {
    upsertWatchlistItem({
      slug,
      name: rawName,
      brand: sanitizeInlineText(readSafeOwnProp(draft, 'brand'), 128, true),
      categoryPath: `/${rawCat}`,
      currency,
      thumbnail:
        typeof rawThumb === 'string'
          ? sanitizeInlineText(rawThumb, 2_048, false) || null
          : null,
      priceWhenAdded: 0,
      targetPrice: cleanTarget,
      addedAt: new Date().toISOString(),
      ...(typeof draft.buyerRating === 'number'
        ? { buyerRating: draft.buyerRating }
        : {}),
      ...(typeof draft.reviewCount === 'number'
        ? { reviewCount: draft.reviewCount }
        : {}),
      ...(safeOrigin ? { expertScoreOrigin: safeOrigin } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

function readCompareTrayItems(): readonly CompareTrayItem[] {
  try {
    const tray = getCompareTray();
    if (!safeIsArray(tray)) return [];
    return tray.filter((entry): entry is CompareTrayItem =>
      isPlainRecord(entry)
    );
  } catch {
    return [];
  }
}

function readCompareTraySlugSetFromItems(
  tray: readonly CompareTrayItem[]
): Set<string> {
  const out = new Set<string>();
  for (const entry of tray) {
    const slug = sanitizeTraySlug(readSafeOwnProp(entry, 'slug'));
    if (slug) out.add(slug);
  }
  return out;
}

function readCompareTraySlugSet(): Set<string> {
  return readCompareTraySlugSetFromItems(readCompareTrayItems());
}

export interface AssistantCompareWithTrayAction {
  readonly href: string;
  readonly label: string;
  readonly count: number;
  readonly slugs: readonly string[];
}

function resolveCompareTrayItemCategory(item: unknown): string | null {
  const rawCat = readSafeOwnProp(item, 'categorySlug');
  if (typeof rawCat === 'string' && isCanonicalTrayCategorySlug(rawCat)) {
    return rawCat.toLowerCase();
  }
  const rawPath = readSafeOwnProp(item, 'categoryPath');
  if (typeof rawPath === 'string') {
    const stripped = rawPath
      .trim()
      .replace(/^\/+|\/+$/g, '')
      .toLowerCase();
    if (stripped && isCanonicalTrayCategorySlug(stripped)) {
      return stripped;
    }
  }
  return null;
}

const SAFE_TRAY_BASE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,159}$/i;
const SAFE_TRAY_PIN_KEY_RE = /^[a-z0-9][a-z0-9-]{0,40}$/i;
const UNSAFE_TRAY_SLUGS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function sanitizeStrictCompareTraySlug(raw: unknown): string | null {
  const cleaned = sanitizeTraySlug(raw);
  if (
    !cleaned ||
    cleaned.length > 160 ||
    HAS_CONTROL_CHAR_RE.test(cleaned) ||
    HAS_LONE_SURROGATE_RE.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.includes('/') ||
    cleaned.includes('\\') ||
    cleaned.includes(':') ||
    /\s/.test(cleaned)
  ) {
    return null;
  }
  const atParts = cleaned.split('@');
  if (atParts.length > 2) return null;
  const base = atParts[0]!;
  if (
    !base ||
    base.endsWith('.') ||
    !SAFE_TRAY_BASE_SLUG_RE.test(base) ||
    UNSAFE_TRAY_SLUGS.has(base.toLowerCase())
  ) {
    return null;
  }
  if (atParts.length === 2) {
    const pin = atParts[1]!;
    if (!pin || !SAFE_TRAY_PIN_KEY_RE.test(pin)) return null;
  }
  return cleaned;
}

/**
 * Builds a safe `/compare/<a-vs-b>` (1 other item) or `/compare?cat=...&slugs=...`
 * (2-3 other items or variant-pinned/`-vs-` slugs) action link when the user's
 * Compare Tray holds 1-3 distinct valid same-category slugs excluding the card's
 * own slug.
 */
export function buildCompareWithTrayAction(params: {
  readonly cardSlug: unknown;
  readonly categorySlug: unknown;
  readonly trayItems: unknown;
  readonly locale: unknown;
}): AssistantCompareWithTrayAction | null {
  const rawCardSlug = sanitizeStrictCompareTraySlug(params.cardSlug);
  if (!rawCardSlug) return null;
  const rawCategory =
    typeof params.categorySlug === 'string'
      ? params.categorySlug.trim().toLowerCase()
      : '';
  if (!rawCategory || !isCanonicalTrayCategorySlug(rawCategory)) return null;
  if (!safeIsArray(params.trayItems)) return null;

  const cardBaseSlug = (
    rawCardSlug.split('@', 1)[0] ?? rawCardSlug
  ).toLowerCase();
  const seenBase = new Set<string>([cardBaseSlug]);
  const seenExact = new Set<string>([rawCardSlug.toLowerCase()]);
  const otherSlugs: string[] = [];

  for (let i = 0; i < params.trayItems.length; i += 1) {
    if (!Object.hasOwn(params.trayItems, i)) continue;
    const entry = params.trayItems[i];
    if (!isPlainRecord(entry)) continue;
    if (resolveCompareTrayItemCategory(entry) !== rawCategory) continue;
    const slug = sanitizeStrictCompareTraySlug(readSafeOwnProp(entry, 'slug'));
    if (!slug) continue;
    const lowerExact = slug.toLowerCase();
    const baseSlug = lowerExact.split('@', 1)[0] ?? lowerExact;
    if (seenExact.has(lowerExact) || seenBase.has(baseSlug)) continue;
    seenExact.add(lowerExact);
    seenBase.add(baseSlug);
    otherSlugs.push(slug);
    if (otherSlugs.length > 3) {
      return null;
    }
  }

  if (otherSlugs.length < 1 || otherSlugs.length > 3) {
    return null;
  }

  let href: string;
  if (otherSlugs.length === 1) {
    const otherSlug = otherSlugs[0]!;
    const hasVariantPin = rawCardSlug.includes('@') || otherSlug.includes('@');
    const [firstSlug, secondSlug] = canonicalVersusOrder(
      rawCardSlug,
      otherSlug
    );
    const canUseVersusRoute =
      !hasVariantPin &&
      !firstSlug.toLowerCase().includes('-vs-') &&
      !secondSlug.toLowerCase().includes('-vs-') &&
      isParseableVersusPair(firstSlug, secondSlug);
    href = canUseVersusRoute
      ? versusHref(rawCardSlug, otherSlug)
      : `/compare?cat=${encodeURIComponent(rawCategory)}&slugs=${encodeURIComponent(rawCardSlug)},${encodeURIComponent(otherSlug)}`;
  } else {
    const allSlugs = [rawCardSlug, ...otherSlugs];
    href = `/compare?cat=${encodeURIComponent(rawCategory)}&slugs=${allSlugs
      .map((s) => encodeURIComponent(s))
      .join(',')}`;
  }

  const isEn =
    typeof params.locale === 'string' &&
    params.locale.trim().toLowerCase().startsWith('en');
  const label = isEn
    ? `Compare with Tray (${otherSlugs.length})`
    : `So sánh với khay (${otherSlugs.length})`;

  return {
    href,
    label,
    count: otherSlugs.length,
    slugs: [rawCardSlug, ...otherSlugs],
  };
}

function readWatchlistSlugSet(): Set<string> {
  const out = new Set<string>();
  try {
    const list = getWatchlist();
    if (!safeIsArray(list)) return out;
    for (const entry of list) {
      const slug = sanitizeWatchlistSlug(readSafeOwnProp(entry, 'slug'));
      if (slug) out.add(slug);
    }
  } catch {
    // Ignore storage read errors.
  }
  return out;
}

function readWatchlistTargetMap(): Map<string, number> {
  const out = new Map<string, number>();
  try {
    const list = getWatchlist();
    if (!safeIsArray(list)) return out;
    for (const entry of list) {
      const slug = sanitizeWatchlistSlug(readSafeOwnProp(entry, 'slug'));
      const rawTarget = readSafeOwnProp(entry, 'targetPrice');
      if (
        slug &&
        typeof rawTarget === 'number' &&
        Number.isFinite(rawTarget) &&
        rawTarget > 0
      ) {
        out.set(slug, Math.round(rawTarget));
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  return out;
}

export async function resolveBuyOrWaitMasterSlug(params: {
  readonly slug: string;
  readonly categorySlug: string;
  readonly variantKey?: string;
  readonly locale: 'vi' | 'en';
  readonly knownResolvedSlug?: string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<string | null> {
  const safeSlug = sanitizeWatchlistSlug(params.slug);
  if (!safeSlug) return null;
  const rawVariant =
    typeof params.variantKey === 'string'
      ? params.variantKey.trim().toLowerCase()
      : '';
  const safeVariant =
    rawVariant && SAFE_CITED_VARIANT_KEY_RE.test(rawVariant) ? rawVariant : '';
  const known = sanitizeWatchlistSlug(params.knownResolvedSlug);
  if (known) {
    return known;
  }
  const fetchFn =
    params.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (typeof fetchFn !== 'function') {
    return null;
  }
  const variantQuery = safeVariant
    ? `&v=${encodeURIComponent(safeVariant)}`
    : '';
  const endpoint = `/api/v1/rate/products/${encodeURIComponent(safeSlug)}?locale=${encodeURIComponent(params.locale)}${variantQuery}`;
  const res = await fetchFn(endpoint, {
    method: 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal: params.signal,
  });
  const readRes = await readBoundedAssistantJsonResponse(
    res,
    MAX_ASSISTANT_PRODUCT_RESPONSE_BYTES,
    params.signal
  );
  if (!readRes.ok) {
    return null;
  }
  const payload = readRes.value;
  const data =
    isPlainRecord(payload) && readSafeOwnProp(payload, 'ok') === true
      ? readSafeOwnProp(payload, 'data')
      : null;
  const product = isPlainRecord(data) ? readSafeOwnProp(data, 'product') : null;
  if (!isPlainRecord(data) || !isPlainRecord(product)) {
    return null;
  }
  if (
    isNonRetailCategoryOrEntity(
      params.categorySlug,
      readSafeOwnProp(product, 'entity_type')
    )
  ) {
    return null;
  }
  const apiProductSlug = sanitizeWatchlistSlug(
    readSafeOwnProp(product, 'slug')
  );
  if (
    !apiProductSlug ||
    !matchesRequestedVariantResponse(safeVariant, data, product, apiProductSlug)
  ) {
    return null;
  }
  return apiProductSlug;
}

export function isBuyOrWaitTargetWatched(
  bowData: AssistantBuyOrWaitData | null | undefined,
  watchedTargetsBySlug: ReadonlyMap<string, number>
): boolean {
  if (
    !bowData ||
    bowData.insufficientData ||
    bowData.currency !== 'VND' ||
    bowData.suggestedTargetPriceVnd === null ||
    bowData.suggestedTargetPriceVnd < MIN_WATCHLIST_TARGET_PRICE
  ) {
    return false;
  }
  const targetPrice = Math.min(
    MAX_VALID_VND_PRICE,
    Math.round(bowData.suggestedTargetPriceVnd)
  );
  return watchedTargetsBySlug.get(bowData.slug) === targetPrice;
}

export function applyBuyOrWaitWatchTarget(
  cardData: {
    readonly name: string;
    readonly categorySlug: string;
    readonly lowestPriceVnd: number | null;
    readonly buyerRating5: number | null;
    readonly reviewCount: number | null;
    readonly expertScore10: number | null;
    readonly isAutomatedBenchmark: boolean;
  },
  bowData: AssistantBuyOrWaitData
): { readonly ok: boolean; readonly targetPrice: number | null } {
  if (
    bowData.insufficientData ||
    bowData.currency !== 'VND' ||
    bowData.suggestedTargetPriceVnd === null ||
    bowData.suggestedTargetPriceVnd < MIN_WATCHLIST_TARGET_PRICE
  ) {
    return { ok: false, targetPrice: null };
  }
  const targetPrice = Math.min(
    MAX_VALID_VND_PRICE,
    Math.round(bowData.suggestedTargetPriceVnd)
  );
  const existing = getWatchlist().find((entry) => entry.slug === bowData.slug);
  upsertWatchlistItem(
    existing
      ? {
          ...existing,
          targetPrice,
        }
      : {
          slug: bowData.slug,
          name: cardData.name,
          brand: '',
          categoryPath: `/${cardData.categorySlug}`,
          thumbnail: null,
          priceWhenAdded:
            bowData.lowestInStockPriceVnd ?? cardData.lowestPriceVnd ?? 0,
          targetPrice,
          currency: 'VND',
          addedAt: new Date().toISOString(),
          ...(cardData.buyerRating5 !== null
            ? { buyerRating: cardData.buyerRating5 }
            : {}),
          ...(cardData.reviewCount !== null
            ? { reviewCount: cardData.reviewCount }
            : {}),
          ...(cardData.expertScore10 !== null
            ? { expertScore10: cardData.expertScore10 }
            : {}),
          ...(cardData.isAutomatedBenchmark
            ? { expertScoreOrigin: 'automated_benchmark' as const }
            : {}),
        }
  );
  const confirmed = getWatchlist().some(
    (entry) => entry.slug === bowData.slug && entry.targetPrice === targetPrice
  );
  return { ok: confirmed, targetPrice };
}

export interface AssistantStreamRefs {
  readonly abortRef: { current: AbortController | null };
  readonly sessionIdRef: { current: string | null };
  readonly activeRunIdRef: { current: string | null };
}

function sendBestEffortAssistantInterrupt(
  sessionIdRef: { current: string | null },
  activeRunIdRef: { current: string | null },
  fetchImpl: typeof fetch | undefined
): boolean {
  const sid = sessionIdRef.current;
  const runId = activeRunIdRef.current;
  activeRunIdRef.current = null;
  if (
    sid &&
    runId &&
    SAFE_SESSION_ID_RE.test(sid) &&
    SAFE_RUN_ID_RE.test(runId) &&
    !runId.includes('..') &&
    typeof fetchImpl === 'function'
  ) {
    try {
      void Promise.resolve(
        fetchImpl('/api/v1/rate/assistant/interrupt', {
          method: 'POST',
          credentials: 'same-origin',
          redirect: 'error',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: sid, runId }),
        })
      )
        .then((res) => {
          cancelUnreadResponseBody(res as Response);
        })
        .catch(() => {
          // Best-effort interrupt notification.
        });
      return true;
    } catch {
      // Ignore synchronous fetch errors during teardown.
    }
  }
  return false;
}

export function abortAssistantStreamAndInterrupt(
  refs: AssistantStreamRefs,
  fetchImpl: typeof fetch | undefined = typeof fetch === 'function'
    ? fetch
    : undefined
): boolean {
  const controller = refs.abortRef.current;
  refs.abortRef.current = null;
  try {
    controller?.abort();
  } catch {
    // Ignore abort errors on custom controllers.
  }
  return sendBestEffortAssistantInterrupt(
    refs.sessionIdRef,
    refs.activeRunIdRef,
    fetchImpl
  );
}

export interface RestoreAssistantSessionHistoryOptions {
  readonly savedSessionId: string;
  readonly signal: AbortSignal;
  readonly sessionIdRef: { current: string | null };
  readonly callerTierRef: { current: 'guest' | 'user' | null };
  readonly setCallerTier: (tier: AssistantIntentCallerTier) => void;
  readonly setMessages: (
    updater: (prev: AssistantChatMessage[]) => AssistantChatMessage[]
  ) => void;
  readonly clearPersistedSession?: () => void;
  readonly isMounted?: () => boolean;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export async function restoreAssistantSessionHistory(
  options: RestoreAssistantSessionHistoryOptions
): Promise<void> {
  const {
    savedSessionId,
    signal,
    sessionIdRef,
    callerTierRef,
    setCallerTier,
    setMessages,
    clearPersistedSession,
    isMounted,
    fetchImpl = typeof fetch === 'function' ? fetch : undefined,
    timeoutMs,
    maxResponseBytes,
  } = options;

  if (
    !savedSessionId ||
    !SAFE_SESSION_ID_RE.test(savedSessionId) ||
    typeof fetchImpl !== 'function'
  ) {
    return;
  }

  const isStale = () =>
    (typeof isMounted === 'function' && !isMounted()) ||
    isAssistantSignalAborted(signal) ||
    sessionIdRef.current !== savedSessionId;

  if (isStale()) return;

  const historyTimeout = createLinkedTimeoutController(
    signal,
    timeoutMs ?? ASSISTANT_SESSION_FETCH_TIMEOUT_MS,
    ASSISTANT_SESSION_FETCH_TIMEOUT_MS
  );
  const maxBytes = resolvePositiveIntBound(
    maxResponseBytes,
    MAX_ASSISTANT_HISTORY_RESPONSE_BYTES
  );

  try {
    const fetchResult = await fetchAssistantWithSignalRace(
      () =>
        fetchImpl(
          `/api/v1/rate/assistant/sessions?sessionId=${encodeURIComponent(savedSessionId)}`,
          {
            method: 'GET',
            credentials: 'same-origin',
            redirect: 'error',
            headers: { Accept: 'application/json' },
            signal: historyTimeout.signal,
          }
        ),
      historyTimeout.signal
    );
    if (fetchResult.aborted) {
      return;
    }
    const res = fetchResult.response;
    if (isStale() || historyTimeout.didTimeout()) {
      cancelUnreadResponseBody(res as Response);
      return;
    }
    const meta = readSafeAssistantResponseMeta(res);
    if (!meta.valid) {
      cancelUnreadResponseBody(res as Response);
      return;
    }
    if (meta.status === 400 || meta.status === 403 || meta.status === 404) {
      cancelUnreadResponseBody(res as Response);
      if (!isStale()) {
        sessionIdRef.current = null;
        callerTierRef.current = null;
        setCallerTier(null);
        clearPersistedSession?.();
      }
      return;
    }
    if (!meta.ok || meta.isNoContent) {
      cancelUnreadResponseBody(res as Response);
      return;
    }
    const jsonResult = await readBoundedAssistantJsonResponse(
      res,
      maxBytes,
      historyTimeout.signal
    );
    if (!jsonResult.ok || isStale()) return;
    const payload: unknown = jsonResult.value;
    const restoredTier = extractAssistantCallerTier(payload);
    if (restoredTier && !isStale()) {
      callerTierRef.current = restoredTier;
      setCallerTier(restoredTier);
    }
    const restored = parseAssistantHistoryEvents(payload);
    if (restored.length > 0 && !isStale()) {
      setMessages((prev) => (prev.length === 0 ? restored : prev));
    }
  } catch {
    // Ignore transient history fetch errors; user can still send new messages.
  } finally {
    historyTimeout.cleanup();
  }
}

export interface SendAssistantChatMessageOptions {
  readonly rawText: string;
  readonly freshContext: AssistantPageContext;
  readonly abortRef: { current: AbortController | null };
  readonly sessionIdRef: { current: string | null };
  readonly activeRunIdRef: { current: string | null };
  readonly callerTierRef: { current: 'guest' | 'user' | null };
  readonly persistSessionId: (sid: string | null) => void;
  readonly setContext: (ctx: AssistantPageContext) => void;
  readonly setNotice: (notice: AssistantNoticeKind | null) => void;
  readonly setDraft: (updater: string | ((prev: string) => string)) => void;
  readonly setStreaming: (streaming: boolean) => void;
  readonly setMessages: (
    updater:
      | AssistantChatMessage[]
      | ((prev: AssistantChatMessage[]) => AssistantChatMessage[])
  ) => void;
  readonly setCallerTier?: (tier: AssistantIntentCallerTier) => void;
  readonly fetchImpl?: typeof fetch;
  readonly isMounted?: () => boolean;
  readonly sessionTimeoutMs?: number;
  readonly messageTimeoutMs?: number;
  readonly sseIdleTimeoutMs?: number;
  readonly maxJsonBytes?: number;
  readonly maxSseBytes?: number;
  readonly maxSseBufferChars?: number;
}

export async function sendAssistantChatMessage(
  options: SendAssistantChatMessageOptions
): Promise<void> {
  const {
    rawText,
    freshContext,
    abortRef,
    sessionIdRef,
    activeRunIdRef,
    callerTierRef,
    persistSessionId,
    setContext,
    setNotice,
    setDraft,
    setStreaming,
    setMessages,
    setCallerTier,
    fetchImpl = fetch,
    isMounted,
    sessionTimeoutMs,
    messageTimeoutMs,
    sseIdleTimeoutMs,
    maxJsonBytes,
    maxSseBytes,
    maxSseBufferChars,
  } = options;

  const cleaned = sanitizeUserMessage(rawText);
  if (
    !cleaned ||
    abortRef.current !== null ||
    (typeof isMounted === 'function' && !isMounted())
  ) {
    return;
  }

  const safeSessionTimeoutMs = resolvePositiveIntBound(
    sessionTimeoutMs,
    ASSISTANT_SESSION_FETCH_TIMEOUT_MS
  );
  const safeMessageTimeoutMs = resolvePositiveIntBound(
    messageTimeoutMs,
    ASSISTANT_MESSAGE_FETCH_TIMEOUT_MS
  );
  const safeSseIdleTimeoutMs = resolvePositiveIntBound(
    sseIdleTimeoutMs,
    ASSISTANT_SSE_IDLE_TIMEOUT_MS
  );
  const safeMaxJsonBytes = resolvePositiveIntBound(
    maxJsonBytes,
    MAX_ASSISTANT_JSON_RESPONSE_BYTES
  );
  const safeMaxMessageJsonBytes = resolvePositiveIntBound(
    maxJsonBytes,
    MAX_ASSISTANT_MESSAGE_JSON_RESPONSE_BYTES
  );
  const safeMaxSseBytes = resolvePositiveIntBound(
    maxSseBytes,
    MAX_ASSISTANT_SSE_TOTAL_BYTES
  );
  const safeMaxSseBufferChars = resolvePositiveIntBound(
    maxSseBufferChars,
    MAX_ASSISTANT_SSE_BUFFER_CHARS
  );

  const controller = new AbortController();
  abortRef.current = controller;
  activeRunIdRef.current = null;
  let timedOutAny = false;
  const isStale = () =>
    (typeof isMounted === 'function' && !isMounted()) ||
    isAssistantSignalAborted(controller.signal) ||
    abortRef.current !== controller;

  const safeSetNotice = (next: AssistantNoticeKind | null) => {
    if (isStale()) return;
    setNotice(next);
  };

  setContext(freshContext);
  setNotice(null);
  setDraft('');
  setStreaming(true);

  const userMsgId = createClientId('u');
  const assistantMsgId = createClientId('a');
  setMessages((prev) =>
    [
      ...prev,
      { id: userMsgId, role: 'user' as const, content: cleaned },
      { id: assistantMsgId, role: 'assistant' as const, content: '' },
    ].slice(-MAX_CHAT_MESSAGES)
  );

  let streamedChars = 0;

  const updateAssistantMessage = (
    nextText: string,
    nextCitations?: readonly AssistantCitationMeta[]
  ) => {
    if (isStale()) return;
    streamedChars = nextText.length;
    setMessages((prev) =>
      prev.map((m) =>
        m.id === assistantMsgId
          ? {
              ...m,
              content: nextText,
              ...(nextCitations && nextCitations.length > 0
                ? { citations: nextCitations }
                : {}),
            }
          : m
      )
    );
  };

  const rollbackZeroOutputSend = () => {
    if (isStale() || streamedChars > 0) return;
    setMessages((prev) =>
      prev.filter((m) => m.id !== assistantMsgId && m.id !== userMsgId)
    );
    setDraft((prev) => (prev.trim().length > 0 ? prev : cleaned));
  };

  const createFreshSession = async (): Promise<string | null> => {
    const sessionTimeout = createLinkedTimeoutController(
      controller.signal,
      safeSessionTimeoutMs,
      ASSISTANT_SESSION_FETCH_TIMEOUT_MS
    );
    try {
      const fetchResult = await fetchAssistantWithSignalRace(
        () =>
          fetchImpl('/api/v1/rate/assistant/sessions', {
            method: 'POST',
            credentials: 'same-origin',
            redirect: 'error',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              pageContext: toAssistantRequestPageContext(freshContext),
            }),
            signal: sessionTimeout.signal,
          }),
        sessionTimeout.signal
      );
      if (fetchResult.aborted) {
        if (sessionTimeout.didTimeout() && !isStale()) {
          timedOutAny = true;
          rollbackZeroOutputSend();
          safeSetNotice('generic');
        }
        return null;
      }
      const sessionRes = fetchResult.response;
      if (isStale()) {
        cancelUnreadResponseBody(sessionRes);
        return null;
      }
      if (sessionTimeout.didTimeout()) {
        cancelUnreadResponseBody(sessionRes);
        timedOutAny = true;
        rollbackZeroOutputSend();
        safeSetNotice('generic');
        return null;
      }
      const sessionMeta = readSafeAssistantResponseMeta(sessionRes);
      if (!sessionMeta.valid || sessionMeta.isNoContent) {
        cancelUnreadResponseBody(sessionRes);
        rollbackZeroOutputSend();
        safeSetNotice('generic');
        return null;
      }
      if (!sessionMeta.ok) {
        const errRead = await readBoundedAssistantJsonResponse(
          sessionRes,
          safeMaxJsonBytes,
          sessionTimeout.signal,
          { allowErrorStatus: true }
        );
        const errBody = errRead.ok ? errRead.value : null;
        if (isStale()) return null;
        rollbackZeroOutputSend();
        try {
          safeSetNotice(
            classifyAssistantHttpError(
              sessionRes.status,
              errBody,
              callerTierRef.current
            )
          );
        } catch {
          safeSetNotice('generic');
        }
        return null;
      }
      const sessionRead = await readBoundedAssistantJsonResponse(
        sessionRes,
        safeMaxJsonBytes,
        sessionTimeout.signal
      );
      if (isStale()) return null;
      if (!sessionRead.ok) {
        if (sessionTimeout.didTimeout()) {
          timedOutAny = true;
        }
        rollbackZeroOutputSend();
        safeSetNotice('generic');
        return null;
      }
      const sessionBody: unknown = sessionRead.value;
      const createdTier = extractAssistantCallerTier(sessionBody);
      if (createdTier) {
        callerTierRef.current = createdTier;
        setCallerTier?.(createdTier);
      }
      const nextSid = extractAssistantSessionId(sessionBody);
      if (!nextSid) {
        rollbackZeroOutputSend();
        safeSetNotice('generic');
        return null;
      }
      persistSessionId(nextSid);
      return nextSid;
    } catch (err: unknown) {
      if (sessionTimeout.didTimeout()) {
        timedOutAny = true;
      }
      throw err;
    } finally {
      sessionTimeout.cleanup();
    }
  };

  const postAssistantMessage = (targetSid: string, signal: AbortSignal) =>
    fetchImpl('/api/v1/rate/assistant/messages', {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Idempotency-Key': createClientId('idem'),
      },
      body: JSON.stringify({
        sessionId: targetSid,
        message: cleaned,
        pageContext: toAssistantRequestPageContext(freshContext),
      }),
      signal,
    });

  let activeMsgTimeout: LinkedTimeoutController | null = null;
  try {
    let sid = sessionIdRef.current;
    const usedCachedSession = Boolean(sid);
    if (!sid) {
      sid = await createFreshSession();
      if (!sid || isStale()) return;
    }

    activeMsgTimeout = createLinkedTimeoutController(
      controller.signal,
      safeMessageTimeoutMs,
      ASSISTANT_MESSAGE_FETCH_TIMEOUT_MS
    );
    const initialFetch = await fetchAssistantWithSignalRace(
      () => postAssistantMessage(sid!, activeMsgTimeout!.signal),
      activeMsgTimeout.signal
    );
    if (initialFetch.aborted) {
      if (activeMsgTimeout.didTimeout() && !isStale()) {
        timedOutAny = true;
        rollbackZeroOutputSend();
        safeSetNotice('generic');
      }
      return;
    }
    let msgRes = initialFetch.response;
    if (isStale()) {
      cancelUnreadResponseBody(msgRes);
      return;
    }
    if (activeMsgTimeout.didTimeout()) {
      cancelUnreadResponseBody(msgRes);
      timedOutAny = true;
      rollbackZeroOutputSend();
      safeSetNotice('generic');
      return;
    }
    let msgMeta = readSafeAssistantResponseMeta(msgRes);

    if (
      usedCachedSession &&
      msgMeta.valid &&
      (msgMeta.status === 403 || msgMeta.status === 404)
    ) {
      cancelUnreadResponseBody(msgRes);
      activeMsgTimeout.cleanup();
      activeMsgTimeout = null;
      if (isStale()) return;
      persistSessionId(null);
      callerTierRef.current = null;
      setCallerTier?.(null);
      sid = await createFreshSession();
      if (!sid || isStale()) return;
      activeMsgTimeout = createLinkedTimeoutController(
        controller.signal,
        safeMessageTimeoutMs,
        ASSISTANT_MESSAGE_FETCH_TIMEOUT_MS
      );
      const retryFetch = await fetchAssistantWithSignalRace(
        () => postAssistantMessage(sid!, activeMsgTimeout!.signal),
        activeMsgTimeout.signal
      );
      if (retryFetch.aborted) {
        if (activeMsgTimeout.didTimeout() && !isStale()) {
          timedOutAny = true;
          rollbackZeroOutputSend();
          safeSetNotice('generic');
        }
        return;
      }
      msgRes = retryFetch.response;
      if (isStale()) {
        cancelUnreadResponseBody(msgRes);
        return;
      }
      if (activeMsgTimeout.didTimeout()) {
        cancelUnreadResponseBody(msgRes);
        timedOutAny = true;
        rollbackZeroOutputSend();
        safeSetNotice('generic');
        return;
      }
      msgMeta = readSafeAssistantResponseMeta(msgRes);
    }

    if (!msgMeta.valid || msgMeta.isNoContent) {
      cancelUnreadResponseBody(msgRes);
      rollbackZeroOutputSend();
      safeSetNotice('generic');
      return;
    }

    if (!msgMeta.ok) {
      const errRead = await readBoundedAssistantJsonResponse(
        msgRes,
        safeMaxJsonBytes,
        activeMsgTimeout.signal,
        { allowErrorStatus: true }
      );
      const errBody = errRead.ok ? errRead.value : null;
      if (isStale()) return;
      if (msgMeta.status === 404 || msgMeta.status === 403) {
        persistSessionId(null);
        callerTierRef.current = null;
        setCallerTier?.(null);
      }
      rollbackZeroOutputSend();
      try {
        safeSetNotice(
          classifyAssistantHttpError(
            msgRes.status,
            errBody,
            callerTierRef.current
          )
        );
      } catch {
        safeSetNotice('generic');
      }
      return;
    }

    const parsedContentType = parseCheckedContentTypeMediaType(msgMeta.headers);
    if (!parsedContentType.ok) {
      cancelUnreadResponseBody(msgRes);
      rollbackZeroOutputSend();
      safeSetNotice('generic');
      return;
    }

    let msgBody: unknown;
    let hasReadableBody = false;
    try {
      msgBody = (msgRes as { body?: unknown }).body;
      hasReadableBody =
        msgBody !== null &&
        msgBody !== undefined &&
        typeof msgBody === 'object' &&
        typeof (msgBody as { getReader?: unknown }).getReader === 'function';
    } catch {
      cancelUnreadResponseBody(msgRes);
      rollbackZeroOutputSend();
      safeSetNotice('generic');
      return;
    }

    const mediaType = parsedContentType.mediaType;
    const isJsonContentType =
      mediaType !== null && STRICT_ASSISTANT_JSON_MEDIA_TYPE_RE.test(mediaType);
    const isSseContentType = mediaType === 'text/event-stream';

    if (isJsonContentType || (mediaType === null && !hasReadableBody)) {
      const jsonRead = await readBoundedAssistantJsonResponse(
        msgRes,
        safeMaxMessageJsonBytes,
        activeMsgTimeout.signal
      );
      if (isStale()) return;
      if (!jsonRead.ok) {
        if (activeMsgTimeout.didTimeout()) {
          timedOutAny = true;
        }
        rollbackZeroOutputSend();
        safeSetNotice('generic');
        return;
      }
      const jsonBody = jsonRead.value;
      const replyText = readEventText(jsonBody);
      const replyCitations = extractAssistantCitationMetadata({
        citations: readSafeOwnProp(jsonBody, 'citations'),
      });
      if (replyText) {
        updateAssistantMessage(replyText, replyCitations);
      } else {
        rollbackZeroOutputSend();
        safeSetNotice('generic');
      }
      return;
    }

    if (!isSseContentType || !hasReadableBody) {
      cancelUnreadResponseBody(msgRes);
      rollbackZeroOutputSend();
      safeSetNotice('generic');
      return;
    }

    if (
      hasInvalidOrOversizedAssistantContentLength(
        msgMeta.headers,
        safeMaxSseBytes
      )
    ) {
      cancelUnreadResponseBody(msgRes);
      rollbackZeroOutputSend();
      safeSetNotice('generic');
      return;
    }

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      reader = (
        msgBody as { getReader: () => ReadableStreamDefaultReader<Uint8Array> }
      ).getReader();
      if (
        !reader ||
        typeof reader !== 'object' ||
        typeof reader.read !== 'function'
      ) {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(msgRes);
        rollbackZeroOutputSend();
        safeSetNotice('generic');
        return;
      }
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(msgRes);
      rollbackZeroOutputSend();
      safeSetNotice('generic');
      return;
    }

    activeMsgTimeout.reset(safeSseIdleTimeoutMs);
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let totalSseBytes = 0;
    let emptySseChunkCount = 0;
    let sseChunkCount = 0;
    let reducerState: AssistantStreamReducerState = {
      content: '',
      running: true,
      errorKind: null,
      runId: null,
      tier: callerTierRef.current,
    };

    let readerCancelled = false;
    const cancelReaderOnce = (): void => {
      if (readerCancelled) return;
      readerCancelled = true;
      cancelStreamReaderBestEffort(reader);
    };

    const failStreamCleanly = (): void => {
      cancelReaderOnce();
      sendBestEffortAssistantInterrupt(sessionIdRef, activeRunIdRef, fetchImpl);
      if (isStale()) return;
      rollbackZeroOutputSend();
      safeSetNotice('generic');
    };

    try {
      while (true) {
        if (isStale()) {
          cancelReaderOnce();
          return;
        }
        const readRaced = await raceAssistantWithSignal(
          Promise.resolve().then(() => reader!.read()),
          activeMsgTimeout.signal
        );
        if (readRaced.aborted) {
          cancelReaderOnce();
          if (activeMsgTimeout.didTimeout() && !isStale()) {
            timedOutAny = true;
            sendBestEffortAssistantInterrupt(
              sessionIdRef,
              activeRunIdRef,
              fetchImpl
            );
            rollbackZeroOutputSend();
            safeSetNotice('generic');
          }
          return;
        }
        if (isStale()) {
          cancelReaderOnce();
          return;
        }
        const readResult = readRaced.value;
        if (typeof readResult !== 'object' || readResult === null) {
          failStreamCleanly();
          return;
        }
        if (readResult.done) break;
        const chunk = readResult.value;
        if (!(chunk instanceof Uint8Array)) {
          failStreamCleanly();
          return;
        }
        const chunkLen = chunk.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          failStreamCleanly();
          return;
        }
        if (totalSseBytes + chunkLen > safeMaxSseBytes) {
          failStreamCleanly();
          return;
        }
        if (chunkLen === 0) {
          emptySseChunkCount += 1;
          if (emptySseChunkCount > MAX_ASSISTANT_SSE_EMPTY_CHUNKS) {
            failStreamCleanly();
            return;
          }
          continue;
        }
        emptySseChunkCount = 0;
        sseChunkCount += 1;
        if (sseChunkCount > MAX_ASSISTANT_SSE_CHUNKS) {
          failStreamCleanly();
          return;
        }
        totalSseBytes += chunkLen;
        activeMsgTimeout.reset(safeSseIdleTimeoutMs);

        const decodedChunk = decoder.decode(chunk, { stream: true });
        sseBuffer += decodedChunk;
        const { events, rest } = parseAssistantSseChunk(sseBuffer);
        if (rest.length > safeMaxSseBufferChars) {
          failStreamCleanly();
          return;
        }
        sseBuffer = rest;
        for (const ev of events) {
          if (isStale()) {
            cancelReaderOnce();
            return;
          }
          reducerState = reduceAssistantSseEvent(
            {
              ...reducerState,
              tier: callerTierRef.current ?? reducerState.tier,
            },
            ev
          );
          if (reducerState.runId !== undefined) {
            activeRunIdRef.current = reducerState.runId;
          }
          if (reducerState.content) {
            updateAssistantMessage(
              reducerState.content,
              reducerState.citations
            );
          }
          if (reducerState.errorKind) {
            safeSetNotice(reducerState.errorKind);
          }
        }
      }
    } catch (readErr: unknown) {
      cancelReaderOnce();
      if (activeMsgTimeout.didTimeout()) {
        timedOutAny = true;
      }
      throw readErr;
    } finally {
      releaseStreamReaderLockBestEffort(reader);
    }

    const tail = decoder.decode();
    if (sseBuffer.length + tail.length > safeMaxSseBufferChars) {
      sendBestEffortAssistantInterrupt(sessionIdRef, activeRunIdRef, fetchImpl);
      if (!isStale()) {
        rollbackZeroOutputSend();
        safeSetNotice('generic');
      }
      return;
    }
    sseBuffer += tail;
    if (!isStale() && sseBuffer.trim()) {
      const { events } = parseAssistantSseChunk(`${sseBuffer}\n\n`);
      for (const ev of events) {
        if (isStale()) return;
        reducerState = reduceAssistantSseEvent(
          {
            ...reducerState,
            tier: callerTierRef.current ?? reducerState.tier,
          },
          ev
        );
        if (reducerState.runId !== undefined) {
          activeRunIdRef.current = reducerState.runId;
        }
        if (reducerState.content) {
          updateAssistantMessage(reducerState.content, reducerState.citations);
        }
        if (reducerState.errorKind) {
          safeSetNotice(reducerState.errorKind);
        }
      }
    }

    if (!isStale() && !reducerState.content) {
      rollbackZeroOutputSend();
      if (!reducerState.errorKind) {
        safeSetNotice('generic');
      }
    }
  } catch (err: unknown) {
    if (activeMsgTimeout?.didTimeout()) {
      timedOutAny = true;
    }
    const isUserAbort = isStale();
    const isAbortError =
      (err instanceof Error && err.name === 'AbortError') ||
      (isPlainRecord(err) && readSafeOwnProp(err, 'name') === 'AbortError');
    if (!isUserAbort && (timedOutAny || !isAbortError)) {
      rollbackZeroOutputSend();
      safeSetNotice('generic');
    }
  } finally {
    activeMsgTimeout?.cleanup();
    if (abortRef.current === controller) {
      abortRef.current = null;
      activeRunIdRef.current = null;
      if (typeof isMounted !== 'function' || isMounted()) {
        setStreaming(false);
      }
    }
  }
}

export default function AssistantSidebar({
  onClose,
  initialContext,
  initialMessages,
  initialCustomWatchDraft = null,
  initialCallerTier = null,
  initialIntentPreviewOpen = false,
  initialIntentPreview = null,
  initialIntentSaved = null,
  initialBuyOrWaitBySlug,
  initialNotice = null,
  initialDraft = '',
  nowMs,
}: AssistantSidebarProps) {
  const t = useTranslations('rate.assistant');
  const tCompare = useTranslations('compare');
  const tWatchlist = useTranslations('watchlist');
  const locale = useLocale();
  const pathname = usePathname();

  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return false;
    }
    try {
      return window.matchMedia(ASSISTANT_DESKTOP_PUSH_QUERY).matches;
    } catch {
      return false;
    }
  });
  const [context, setContext] = useState<AssistantPageContext>(
    () =>
      initialContext ??
      extractAssistantPageContext(
        typeof window === 'undefined' ? { pathname, locale } : undefined,
        locale
      )
  );
  const [messages, setMessages] = useState<AssistantChatMessage[]>(() =>
    safeIsArray(initialMessages) ? [...initialMessages] : []
  );
  const [draft, setDraft] = useState(initialDraft);
  const [lastSentAuditTarget, setLastSentAuditTarget] =
    useState<DetectedInspectableUrl | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState(false);
  const [auditResult, setAuditResult] = useState<InspectMiniAuditResult | null>(
    null
  );
  const [dismissedAuditUrl, setDismissedAuditUrl] = useState<string | null>(
    null
  );
  const [streaming, setStreaming] = useState(false);
  const [notice, setNotice] = useState<AssistantNoticeKind | null>(
    initialNotice
  );
  const [compareTrayItems, setCompareTrayItems] = useState<
    readonly CompareTrayItem[]
  >(() => readCompareTrayItems());
  const [selectedCompareSlugs, setSelectedCompareSlugs] = useState<Set<string>>(
    () => readCompareTraySlugSet()
  );
  const [watchedSlugs, setWatchedSlugs] = useState<Set<string>>(() =>
    readWatchlistSlugSet()
  );
  const [resolvedWatchSlugByKey, setResolvedWatchSlugByKey] = useState<
    Map<string, string>
  >(() => new Map());
  const [pendingWatchSlugs, setPendingWatchSlugs] = useState<Set<string>>(
    () => new Set()
  );
  const [customWatchDraft, setCustomWatchDraft] = useState<{
    readonly draft: AssistantWatchlistDraftMeta;
    readonly inputValue: string;
  } | null>(() =>
    initialCustomWatchDraft
      ? { draft: initialCustomWatchDraft, inputValue: '' }
      : null
  );
  const [limitAlertSlug, setLimitAlertSlug] = useState<string | null>(null);
  const [bowByKey, setBowByKey] = useState<Map<string, AssistantBuyOrWaitData>>(
    () => {
      const init = new Map<string, AssistantBuyOrWaitData>();
      if (initialBuyOrWaitBySlug && isPlainRecord(initialBuyOrWaitBySlug)) {
        for (const key of Object.keys(initialBuyOrWaitBySlug)) {
          const val = readSafeOwnProp(initialBuyOrWaitBySlug, key);
          if (val && isPlainRecord(val)) {
            const data = val as unknown as AssistantBuyOrWaitData;
            init.set(`${data.slug}:${data.locale}`, data);
          }
        }
      }
      return init;
    }
  );
  const [bowLoadingKeys, setBowLoadingKeys] = useState<Set<string>>(
    () => new Set()
  );
  const [bowErrorKeys, setBowErrorKeys] = useState<Set<string>>(
    () => new Set()
  );
  const [bowWatchErrorKeys, setBowWatchErrorKeys] = useState<Set<string>>(
    () => new Set()
  );
  const [watchedTargetsBySlug, setWatchedTargetsBySlug] = useState<
    Map<string, number>
  >(() => readWatchlistTargetMap());
  const [callerTier, setCallerTier] =
    useState<AssistantIntentCallerTier>(initialCallerTier);
  const [intentPreviewOpen, setIntentPreviewOpen] = useState<boolean>(
    initialIntentPreviewOpen
  );
  const [intentQueryDraft, setIntentQueryDraft] = useState<string>(
    initialIntentPreview?.draftQuery ?? initialIntentPreview?.query ?? ''
  );
  const [intentParsedQuery, setIntentParsedQuery] = useState<string>(
    initialIntentPreview?.query ?? ''
  );
  const [intentCriteria, setIntentCriteria] =
    useState<ShoppingIntentCriteria | null>(
      initialIntentPreview?.criteria ?? null
    );
  const [intentChips, setIntentChips] = useState<
    readonly ShoppingIntentSummaryChip[]
  >(initialIntentPreview?.summaryChips ?? []);
  const [intentCriteriaEdited, setIntentCriteriaEdited] = useState<boolean>(
    Boolean(initialIntentPreview?.criteriaEdited)
  );
  const [intentParsing, setIntentParsing] = useState<boolean>(false);
  const [intentSaving, setIntentSaving] = useState<boolean>(false);
  const [intentError, setIntentError] = useState<
    AssistantIntentParseErrorKind | 'storage' | null
  >(null);
  const [intentSaved, setIntentSaved] = useState<{
    readonly handoffHref: string;
    readonly duplicate: boolean;
  } | null>(() =>
    initialIntentSaved
      ? {
          handoffHref: initialIntentSaved.handoffHref,
          duplicate: Boolean(initialIntentSaved.duplicate),
        }
      : null
  );

  const [liveNowMs, setLiveNowMs] = useState<number | undefined>(nowMs);
  useEffect(() => {
    if (nowMs !== undefined) {
      setLiveNowMs(nowMs);
      return;
    }
    setLiveNowMs(Date.now());
    const timer = setInterval(() => {
      setLiveNowMs(Date.now());
    }, 60_000);
    return () => {
      clearInterval(timer);
    };
  }, [nowMs]);
  const effectiveNowMs = nowMs ?? liveNowMs;

  const panelRef = useRef<HTMLElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef<boolean>(true);
  const closingRef = useRef<boolean>(false);
  const pressedOutsideRef = useRef<boolean>(false);
  const abortRef = useRef<AbortController | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const callerTierRef = useRef<'guest' | 'user' | null>(initialCallerTier);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const limitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const watchAbortMapRef = useRef<Map<string, AbortController>>(new Map());
  const bowAbortMapRef = useRef<Map<string, AbortController>>(new Map());
  const intentParseAbortRef = useRef<AbortController | null>(null);
  const auditAbortRef = useRef<AbortController | null>(null);
  const intentSavingRef = useRef<boolean>(false);
  const intentTriggerBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Restore saved session id and history lazily after open (never touched on initial page load).
  useEffect(() => {
    let saved: string | null = null;
    try {
      const candidate = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (candidate && SAFE_SESSION_ID_RE.test(candidate)) {
        saved = candidate;
        sessionIdRef.current = candidate;
      }
    } catch {
      // Ignore storage access errors in private browsing contexts.
    }
    if (!saved || typeof fetch !== 'function') return;

    const controller = new AbortController();
    void restoreAssistantSessionHistory({
      savedSessionId: saved,
      signal: controller.signal,
      sessionIdRef,
      callerTierRef,
      setCallerTier,
      setMessages,
      clearPersistedSession: () => {
        try {
          window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
        } catch {
          // Ignore storage access errors.
        }
      },
      isMounted: () => mountedRef.current,
    });

    return () => {
      controller.abort();
    };
  }, []);

  // Track viewport width and coordinate --rate-assistant-width on <html>.
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }
    let query: MediaQueryList;
    try {
      query = window.matchMedia(ASSISTANT_DESKTOP_PUSH_QUERY);
    } catch {
      return;
    }
    const sync = () => {
      const desktop = Boolean(query.matches);
      setIsDesktop(desktop);
      applyAssistantViewportOffset(desktop);
    };
    sync();
    try {
      query.addEventListener('change', sync);
    } catch {
      return () => applyAssistantViewportOffset(false);
    }
    return () => {
      try {
        query.removeEventListener('change', sync);
      } catch {
        // Ignore cleanup errors.
      }
      applyAssistantViewportOffset(false);
    };
  }, []);

  // Refresh page context whenever navigation, URL query filters, or the compare tray change while open.
  useEffect(() => {
    if (initialContext) return;
    const refresh = () => {
      const next = extractAssistantPageContext(undefined, locale);
      setContext((prev) =>
        areAssistantContextsEqual(prev, next) ? prev : next
      );
    };
    refresh();
    const unsubTray = subscribeCompareTray(refresh);
    const unsubLocation = subscribeAssistantLocationChange(refresh);
    return () => {
      unsubTray();
      unsubLocation();
    };
  }, [pathname, locale, initialContext]);

  // Keep inline 1-tap Compare and Watch Price chip states synchronized with live stores.
  useEffect(() => {
    const syncCompare = () => {
      const nextItems = readCompareTrayItems();
      setCompareTrayItems(nextItems);
      setSelectedCompareSlugs(readCompareTraySlugSetFromItems(nextItems));
    };
    syncCompare();
    try {
      return subscribeCompareTray(syncCompare);
    } catch {
      return undefined;
    }
  }, []);

  useEffect(() => {
    const syncWatchlist = () => {
      setWatchedSlugs(readWatchlistSlugSet());
      setWatchedTargetsBySlug(readWatchlistTargetMap());
    };
    syncWatchlist();
    try {
      return subscribeWatchlist(syncWatchlist);
    } catch {
      return undefined;
    }
  }, []);

  useEffect(() => {
    const watchAbortMap = watchAbortMapRef.current;
    const bowAbortMap = bowAbortMapRef.current;
    return () => {
      if (limitTimerRef.current !== null) {
        clearTimeout(limitTimerRef.current);
        limitTimerRef.current = null;
      }
      for (const controller of watchAbortMap.values()) {
        controller.abort();
      }
      watchAbortMap.clear();
      for (const controller of bowAbortMap.values()) {
        controller.abort();
      }
      bowAbortMap.clear();
      intentParseAbortRef.current?.abort();
      intentParseAbortRef.current = null;
      auditAbortRef.current?.abort();
      auditAbortRef.current = null;
    };
  }, []);

  // Drain any queued prompt from `openAssistantWithPrompt()` into the composer
  // without auto-sending (works for both closed->open and already-open states).
  useEffect(() => {
    const drainPendingPrompt = () => {
      const pending = consumeAssistantPendingPrompt();
      if (!pending) return;
      setDraft(pending);
      try {
        inputRef.current?.focus({ preventScroll: true });
      } catch {
        // Ignore focus errors in headless environments.
      }
    };
    drainPendingPrompt();
    return subscribeAssistantPrompt(drainPendingPrompt);
  }, []);

  const abortActiveStreamAndInterrupt = useCallback(() => {
    abortAssistantStreamAndInterrupt({
      abortRef,
      sessionIdRef,
      activeRunIdRef,
    });
  }, []);

  const handleClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    safeCloseNativeModalDialog(dialogRef.current);
    abortActiveStreamAndInterrupt();
    onClose();
  }, [abortActiveStreamAndInterrupt, onClose]);

  const handleCloseRef = useRef(handleClose);
  handleCloseRef.current = handleClose;

  // Close inline overlays first, then the sidebar, cleanly on Escape or backdrop click.
  const handleDismissInlineOverlay = useCallback((): boolean => {
    const action = resolveAssistantEscapeAction({
      intentPreviewOpen,
      hasCustomWatchDraft: Boolean(customWatchDraft),
    });
    if (action === 'dismiss_intent_preview') {
      intentParseAbortRef.current?.abort();
      intentParseAbortRef.current = null;
      setIntentParsing(false);
      setIntentPreviewOpen(false);
      try {
        intentTriggerBtnRef.current?.focus({ preventScroll: true });
      } catch {
        // Ignore focus errors in headless environments.
      }
      return true;
    }
    if (action === 'dismiss_custom_watch') {
      setCustomWatchDraft(null);
      return true;
    }
    return false;
  }, [customWatchDraft, intentPreviewOpen]);

  const handleDismissInlineOverlayRef = useRef(handleDismissInlineOverlay);
  handleDismissInlineOverlayRef.current = handleDismissInlineOverlay;

  // Capture focus origin BEFORE showModal() moves focus inside the dialog, and
  // restore focus on unmount in both modes (covers Ctrl/Cmd+J direct unmount
  // and mobile menu triggers that hide on activation).
  useEffect(() => {
    try {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      inputRef.current?.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors in headless environments.
    }
    return () => {
      abortActiveStreamAndInterrupt();
      restoreTriggerFocus(previousFocusRef.current);
    };
  }, [abortActiveStreamAndInterrupt]);

  // Overlay drawer (< 1680px) uses native modal <dialog> (top layer, inert page,
  // focus containment, ::backdrop, Escape, and focus return). Attach the pointer
  // light-dismiss fallback only where `closedBy` is unsupported (Safari).
  useEffect(() => {
    const dialog = dialogRef.current;
    if (isDesktop || !dialog) return;

    if (
      dialog.isConnected &&
      !dialog.open &&
      typeof dialog.showModal === 'function'
    ) {
      try {
        dialog.showModal();
      } catch {
        // Ignore InvalidStateError / restricted WebView showModal() failures.
      }
    }

    try {
      inputRef.current?.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors in headless environments.
    }

    const onNativeClose = () => {
      if (dialog.open) return;
      pressedOutsideRef.current = false;
      try {
        dialog.returnValue = '';
      } catch {
        // Ignore read-only returnValue errors.
      }
      handleCloseRef.current();
    };

    dialog.addEventListener('close', onNativeClose);

    let cleanupFallback: (() => void) | undefined;
    if (!supportsNativeDialogClosedBy()) {
      const onPointerDown = (event: PointerEvent) => {
        pressedOutsideRef.current = isPointerOutsideDialog(event, dialog);
      };
      const onPointerUp = (event: PointerEvent) => {
        const shouldClose =
          pressedOutsideRef.current && isPointerOutsideDialog(event, dialog);
        pressedOutsideRef.current = false;
        if (shouldClose && !handleDismissInlineOverlayRef.current()) {
          safeCloseNativeModalDialog(dialog);
        }
      };
      const onPointerCancel = () => {
        pressedOutsideRef.current = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      dialog.addEventListener('pointercancel', onPointerCancel);
      cleanupFallback = () => {
        pressedOutsideRef.current = false;
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
        dialog.removeEventListener('pointercancel', onPointerCancel);
      };
    }

    return () => {
      pressedOutsideRef.current = false;
      dialog.removeEventListener('close', onNativeClose);
      cleanupFallback?.();
      safeCloseNativeModalDialog(dialog);
    };
  }, [isDesktop]);

  const handleDialogCancel = useCallback(
    (event: SyntheticEvent<HTMLDialogElement>) => {
      if (handleDismissInlineOverlay()) {
        event.preventDefault();
      }
    },
    [handleDismissInlineOverlay]
  );

  useEffect(() => {
    if (!isDesktop) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented) return;
      try {
        if (document.querySelector('dialog:modal')) return;
      } catch {
        // Ignore unsupported :modal selector errors in legacy engines.
      }
      event.preventDefault();
      if (!handleDismissInlineOverlay()) {
        handleClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [handleClose, handleDismissInlineOverlay, isDesktop]);

  // Keep latest streamed reply visible.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    try {
      el.scrollTop = el.scrollHeight;
    } catch {
      // Ignore scroll errors.
    }
  }, [messages, streaming, notice, isDesktop]);

  const persistSessionId = useCallback((sid: string | null) => {
    sessionIdRef.current = sid;
    try {
      if (sid) {
        window.sessionStorage.setItem(SESSION_STORAGE_KEY, sid);
      } else {
        window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
      }
    } catch {
      // Ignore storage access errors.
    }
  }, []);

  const handleStop = useCallback(() => {
    abortActiveStreamAndInterrupt();
    setStreaming(false);
    setMessages((prev) =>
      prev.filter((m) => !(m.role === 'assistant' && m.content.length === 0))
    );
  }, [abortActiveStreamAndInterrupt]);

  const handleNewChat = useCallback(() => {
    abortActiveStreamAndInterrupt();
    intentParseAbortRef.current?.abort();
    intentParseAbortRef.current = null;
    auditAbortRef.current?.abort();
    auditAbortRef.current = null;
    for (const controller of bowAbortMapRef.current.values()) {
      controller.abort();
    }
    bowAbortMapRef.current.clear();
    setBowByKey(new Map());
    setBowLoadingKeys(new Set());
    setBowErrorKeys(new Set());
    setBowWatchErrorKeys(new Set());
    setLastSentAuditTarget(null);
    setAuditLoading(false);
    setAuditError(false);
    setAuditResult(null);
    setDismissedAuditUrl(null);
    setStreaming(false);
    setMessages([]);
    setNotice(null);
    setIntentPreviewOpen(false);
    setIntentQueryDraft('');
    setIntentParsedQuery('');
    setIntentCriteria(null);
    setIntentChips([]);
    setIntentCriteriaEdited(false);
    setIntentParsing(false);
    setIntentError(null);
    setIntentSaved(null);
    persistSessionId(null);
    try {
      inputRef.current?.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors.
    }
  }, [abortActiveStreamAndInterrupt, persistSessionId]);

  const draftAuditTarget = draft.trim()
    ? detectInspectableEcommerceUrl(draft)
    : null;
  const activeAuditTarget = draftAuditTarget ?? lastSentAuditTarget;
  const activeAuditUrl = activeAuditTarget?.url ?? null;

  useEffect(() => {
    auditAbortRef.current?.abort();
    auditAbortRef.current = null;
    setAuditLoading(false);
    setAuditError(false);
    setAuditResult(null);
  }, [activeAuditUrl]);

  const handleRunUrlAudit = useCallback(async () => {
    if (!activeAuditTarget || typeof fetch !== 'function') return;
    const auditLocale = normalizeAssistantIntentLocale(locale);
    auditAbortRef.current?.abort();
    const controller = new AbortController();
    auditAbortRef.current = controller;
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, 12_000);
    setAuditLoading(true);
    setAuditError(false);
    setAuditResult(null);
    try {
      const endpoint = `/api/v1/rate/inspect?q=${encodeURIComponent(activeAuditTarget.url)}&locale=${encodeURIComponent(auditLocale)}`;
      const res = await fetch(endpoint, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: controller.signal,
      });
      const readRes = await readBoundedAssistantJsonResponse(
        res,
        MAX_ASSISTANT_JSON_RESPONSE_BYTES,
        controller.signal
      );
      if (
        !mountedRef.current ||
        auditAbortRef.current !== controller ||
        controller.signal.aborted
      ) {
        return;
      }
      if (!readRes.ok) {
        setAuditError(true);
        return;
      }
      const parsed = parseInspectMiniAuditPayload(
        readRes.value,
        activeAuditTarget.url,
        auditLocale
      );
      if (!parsed) {
        setAuditError(true);
        return;
      }
      setAuditResult(parsed);
    } catch {
      if (
        mountedRef.current &&
        auditAbortRef.current === controller &&
        !controller.signal.aborted
      ) {
        setAuditError(true);
      }
    } finally {
      clearTimeout(timeoutId);
      if (auditAbortRef.current === controller) {
        auditAbortRef.current = null;
        if (mountedRef.current) {
          setAuditLoading(false);
        }
      }
    }
  }, [activeAuditTarget, locale]);

  const handleDismissUrlAudit = useCallback(() => {
    auditAbortRef.current?.abort();
    auditAbortRef.current = null;
    setAuditLoading(false);
    setAuditError(false);
    setAuditResult(null);
    if (activeAuditUrl) {
      setDismissedAuditUrl(activeAuditUrl);
    }
    setLastSentAuditTarget(null);
  }, [activeAuditUrl]);

  const sendMessage = useCallback(
    async (rawText: string) => {
      const sentAudit = detectInspectableEcommerceUrl(rawText);
      if (sentAudit) {
        setLastSentAuditTarget(sentAudit);
        setDismissedAuditUrl((prev) => (prev === sentAudit.url ? null : prev));
      }
      const freshContext =
        initialContext ?? extractAssistantPageContext(undefined, locale);
      await sendAssistantChatMessage({
        rawText,
        freshContext,
        abortRef,
        sessionIdRef,
        activeRunIdRef,
        callerTierRef,
        persistSessionId,
        setContext,
        setNotice,
        setDraft,
        setStreaming,
        setMessages,
        setCallerTier,
        isMounted: () => mountedRef.current,
      });
    },
    [initialContext, locale, persistSessionId]
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void sendMessage(draft);
  };

  const handleRetryNotice = () => {
    if (streaming || abortRef.current !== null || draft.trim().length === 0) {
      return;
    }
    void sendMessage(draft);
    try {
      inputRef.current?.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors in headless environments.
    }
  };

  const handleComposerKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>
  ) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendMessage(draft);
    }
  };

  const handleCitationCompareClick = useCallback(
    (item: AssistantCitedCatalogItem) => {
      const compareSlug = getAssistantCitationCompareSlug(item) || item.slug;
      const res = toggleAssistantCitedCompareItem(item);
      const nextItems = readCompareTrayItems();
      setCompareTrayItems(nextItems);
      setSelectedCompareSlugs(readCompareTraySlugSetFromItems(nextItems));
      if (res.limitReached) {
        setLimitAlertSlug(compareSlug);
        if (limitTimerRef.current !== null) {
          clearTimeout(limitTimerRef.current);
        }
        limitTimerRef.current = setTimeout(() => {
          limitTimerRef.current = null;
          if (!mountedRef.current) return;
          setLimitAlertSlug((prev) => (prev === compareSlug ? null : prev));
        }, 2200);
      } else if (limitAlertSlug === compareSlug) {
        setLimitAlertSlug(null);
      }
    },
    [limitAlertSlug]
  );

  const handleCitationWatchClick = useCallback(
    (item: AssistantCitedCatalogItem) => {
      const watchKey = getAssistantCitationWatchKey(item);
      if (!watchKey) return;
      const existingWatchedSlug = resolveCitationWatchedSlug(
        item,
        watchedSlugs,
        resolvedWatchSlugByKey
      );
      if (existingWatchedSlug) {
        watchAbortMapRef.current.get(watchKey)?.abort();
        watchAbortMapRef.current.delete(watchKey);
        removeWatchlistItem(existingWatchedSlug);
        setWatchedSlugs(readWatchlistSlugSet());
        setCustomWatchDraft((prev) =>
          (prev?.draft.citationKey ?? prev?.draft.slug) === watchKey
            ? null
            : prev
        );
        return;
      }
      if (
        (customWatchDraft?.draft.citationKey ??
          customWatchDraft?.draft.slug) === watchKey
      ) {
        setCustomWatchDraft(null);
        return;
      }
      if (watchAbortMapRef.current.has(watchKey)) {
        return;
      }
      const controller = new AbortController();
      watchAbortMapRef.current.set(watchKey, controller);
      setPendingWatchSlugs((prev) => {
        const next = new Set(prev);
        next.add(watchKey);
        return next;
      });
      void toggleAssistantCitedWatchlistItem(item, {
        locale,
        signal: controller.signal,
        knownResolvedSlug: resolvedWatchSlugByKey.get(watchKey),
      })
        .then((res) => {
          if (!mountedRef.current || controller.signal.aborted) return;
          if (res.resolvedSlug) {
            const resolved = res.resolvedSlug;
            setResolvedWatchSlugByKey((prev) => {
              if (prev.get(watchKey) === resolved) return prev;
              const next = new Map(prev);
              next.set(watchKey, resolved);
              return next;
            });
          }
          setWatchedSlugs(readWatchlistSlugSet());
          if (res.needsCustomTarget && res.draft) {
            setCustomWatchDraft({
              draft: res.draft,
              inputValue: '',
            });
          } else if (res.watched) {
            setCustomWatchDraft((prev) =>
              (prev?.draft.citationKey ?? prev?.draft.slug) === watchKey
                ? null
                : prev
            );
          }
        })
        .finally(() => {
          if (watchAbortMapRef.current.get(watchKey) === controller) {
            watchAbortMapRef.current.delete(watchKey);
          }
          if (!mountedRef.current) return;
          setPendingWatchSlugs((prev) => {
            if (!prev.has(watchKey)) return prev;
            const next = new Set(prev);
            next.delete(watchKey);
            return next;
          });
        });
    },
    [customWatchDraft, locale, resolvedWatchSlugByKey, watchedSlugs]
  );

  const handleCustomWatchSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!customWatchDraft) return;
      const saved = saveAssistantCustomWatchlistTarget(
        customWatchDraft.draft,
        customWatchDraft.inputValue
      );
      if (saved) {
        const watchKey =
          customWatchDraft.draft.citationKey ?? customWatchDraft.draft.slug;
        const savedSlug = customWatchDraft.draft.slug;
        if (watchKey && savedSlug) {
          setResolvedWatchSlugByKey((prev) => {
            if (prev.get(watchKey) === savedSlug) return prev;
            const next = new Map(prev);
            next.set(watchKey, savedSlug);
            return next;
          });
        }
        setWatchedSlugs(readWatchlistSlugSet());
        setCustomWatchDraft(null);
      }
    },
    [customWatchDraft]
  );

  const normalizedLocale = normalizeAssistantIntentLocale(locale);

  const handleCheckBuyOrWait = useCallback(
    async (
      retailSlug: string,
      categorySlug: string,
      variantKey: string | undefined,
      watchKey: string,
      stateKey: string
    ) => {
      if (!retailSlug || typeof fetch !== 'function') return;
      const bowLocale = normalizedLocale;
      const knownResolved = resolvedWatchSlugByKey.get(watchKey);
      if (knownResolved) {
        const cached = getCachedBuyOrWait(knownResolved, bowLocale);
        if (cached) {
          setBowByKey((prev) => {
            const next = new Map(prev);
            next.set(stateKey, cached);
            return next;
          });
          setBowErrorKeys((prev) => {
            if (!prev.has(stateKey)) return prev;
            const next = new Set(prev);
            next.delete(stateKey);
            return next;
          });
          return;
        }
      }
      if (bowAbortMapRef.current.has(stateKey)) return;
      const controller = new AbortController();
      bowAbortMapRef.current.set(stateKey, controller);
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, ASSISTANT_BUY_OR_WAIT_TIMEOUT_MS);
      setBowLoadingKeys((prev) => {
        const next = new Set(prev);
        next.add(stateKey);
        return next;
      });
      setBowErrorKeys((prev) => {
        if (!prev.has(stateKey)) return prev;
        const next = new Set(prev);
        next.delete(stateKey);
        return next;
      });
      try {
        const resolvedSlug = await resolveBuyOrWaitMasterSlug({
          slug: retailSlug,
          categorySlug,
          variantKey,
          locale: bowLocale,
          knownResolvedSlug: knownResolved,
          signal: controller.signal,
        });
        if (
          !mountedRef.current ||
          bowAbortMapRef.current.get(stateKey) !== controller
        ) {
          return;
        }
        if (controller.signal.aborted) {
          if (timedOut) {
            setBowErrorKeys((prev) => {
              const next = new Set(prev);
              next.add(stateKey);
              return next;
            });
          }
          return;
        }
        if (!resolvedSlug) {
          setBowErrorKeys((prev) => {
            const next = new Set(prev);
            next.add(stateKey);
            return next;
          });
          return;
        }
        if (watchKey && resolvedSlug !== knownResolved) {
          setResolvedWatchSlugByKey((prev) => {
            if (prev.get(watchKey) === resolvedSlug) return prev;
            const next = new Map(prev);
            next.set(watchKey, resolvedSlug);
            return next;
          });
        }
        const cachedAfterResolve = getCachedBuyOrWait(resolvedSlug, bowLocale);
        if (cachedAfterResolve) {
          setBowByKey((prev) => {
            const next = new Map(prev);
            next.set(stateKey, cachedAfterResolve);
            return next;
          });
          return;
        }
        const endpoint = `/api/v1/rate/buy-or-wait?slug=${encodeURIComponent(resolvedSlug)}&locale=${encodeURIComponent(bowLocale)}`;
        const res = await fetch(endpoint, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          redirect: 'error',
          signal: controller.signal,
        });
        const readRes = await readBoundedAssistantJsonResponse(
          res,
          MAX_ASSISTANT_JSON_RESPONSE_BYTES,
          controller.signal
        );
        if (
          !mountedRef.current ||
          bowAbortMapRef.current.get(stateKey) !== controller
        ) {
          return;
        }
        if (controller.signal.aborted) {
          if (timedOut) {
            setBowErrorKeys((prev) => {
              const next = new Set(prev);
              next.add(stateKey);
              return next;
            });
          }
          return;
        }
        if (!readRes.ok) {
          setBowErrorKeys((prev) => {
            const next = new Set(prev);
            next.add(stateKey);
            return next;
          });
          return;
        }
        const parsed = parseBuyOrWaitEnvelope(
          readRes.value,
          resolvedSlug,
          bowLocale
        );
        if (!parsed) {
          setBowErrorKeys((prev) => {
            const next = new Set(prev);
            next.add(stateKey);
            return next;
          });
          return;
        }
        setCachedBuyOrWait(resolvedSlug, bowLocale, parsed);
        setBowByKey((prev) => {
          const next = new Map(prev);
          next.set(stateKey, parsed);
          return next;
        });
      } catch {
        if (
          mountedRef.current &&
          bowAbortMapRef.current.get(stateKey) === controller &&
          (timedOut || !controller.signal.aborted)
        ) {
          setBowErrorKeys((prev) => {
            const next = new Set(prev);
            next.add(stateKey);
            return next;
          });
        }
      } finally {
        clearTimeout(timeoutId);
        if (bowAbortMapRef.current.get(stateKey) === controller) {
          bowAbortMapRef.current.delete(stateKey);
        }
        if (mountedRef.current) {
          setBowLoadingKeys((prev) => {
            if (!prev.has(stateKey)) return prev;
            const next = new Set(prev);
            next.delete(stateKey);
            return next;
          });
        }
      }
    },
    [normalizedLocale, resolvedWatchSlugByKey]
  );

  const handleDismissBuyOrWait = useCallback((cacheKey: string) => {
    bowAbortMapRef.current.get(cacheKey)?.abort();
    bowAbortMapRef.current.delete(cacheKey);
    setBowByKey((prev) => {
      if (!prev.has(cacheKey)) return prev;
      const next = new Map(prev);
      next.delete(cacheKey);
      return next;
    });
    setBowErrorKeys((prev) => {
      if (!prev.has(cacheKey)) return prev;
      const next = new Set(prev);
      next.delete(cacheKey);
      return next;
    });
    setBowWatchErrorKeys((prev) => {
      if (!prev.has(cacheKey)) return prev;
      const next = new Set(prev);
      next.delete(cacheKey);
      return next;
    });
  }, []);

  const handleBuyOrWaitWatch = useCallback(
    (
      cardData: {
        readonly name: string;
        readonly categorySlug: string;
        readonly lowestPriceVnd: number | null;
        readonly buyerRating5: number | null;
        readonly reviewCount: number | null;
        readonly expertScore10: number | null;
        readonly isAutomatedBenchmark: boolean;
      },
      bowData: AssistantBuyOrWaitData,
      cacheKey: string
    ) => {
      if (
        bowData.insufficientData ||
        bowData.currency !== 'VND' ||
        bowData.suggestedTargetPriceVnd === null ||
        bowData.suggestedTargetPriceVnd < MIN_WATCHLIST_TARGET_PRICE
      ) {
        return;
      }
      setBowWatchErrorKeys((prev) => {
        if (!prev.has(cacheKey)) return prev;
        const next = new Set(prev);
        next.delete(cacheKey);
        return next;
      });
      try {
        const res = applyBuyOrWaitWatchTarget(cardData, bowData);
        setWatchedSlugs(readWatchlistSlugSet());
        setWatchedTargetsBySlug(readWatchlistTargetMap());
        if (!res.ok) {
          setBowWatchErrorKeys((prev) => {
            const next = new Set(prev);
            next.add(cacheKey);
            return next;
          });
        }
      } catch {
        setBowWatchErrorKeys((prev) => {
          const next = new Set(prev);
          next.add(cacheKey);
          return next;
        });
      }
    },
    []
  );
  const intentCopy = getAssistantIntentCopy(normalizedLocale);
  const latestShoppingQuery = extractLatestAssistantShoppingQuery(messages);
  const activeIntentQuery =
    sanitizeAssistantIntentQuery(intentQueryDraft) || latestShoppingQuery || '';
  const intentHandoffHref = buildActiveAssistantIntentHandoffHref({
    activeQuery: activeIntentQuery,
    parsedQuery: intentParsedQuery,
    criteria: intentCriteria,
    criteriaEdited: intentCriteriaEdited,
  });
  const isGuestTier = callerTier === 'guest';
  const hasValidIntentCriteria =
    intentCriteria !== null && hasActiveShoppingIntentCriteria(intentCriteria);

  const runIntentParse = useCallback(
    async (rawQuery: string): Promise<AssistantIntentParseResult> => {
      intentParseAbortRef.current?.abort();
      const controller = new AbortController();
      intentParseAbortRef.current = controller;
      setIntentParsing(true);
      setIntentError(null);
      setIntentSaved(null);

      try {
        const res = await parseAssistantShoppingIntent({
          query: rawQuery,
          locale: normalizedLocale,
          signal: controller.signal,
        });
        if (
          !mountedRef.current ||
          intentParseAbortRef.current !== controller ||
          controller.signal.aborted
        ) {
          return { ok: false, aborted: true, errorKind: 'generic' };
        }
        if (res.ok) {
          setIntentParsedQuery(res.query);
          setIntentCriteria(res.criteria);
          setIntentChips(res.summaryChips);
          setIntentCriteriaEdited(false);
          setIntentError(null);
        } else if (!res.aborted) {
          setIntentCriteria(null);
          setIntentChips([]);
          setIntentError(res.errorKind);
        }
        return res;
      } finally {
        if (intentParseAbortRef.current === controller) {
          intentParseAbortRef.current = null;
          if (mountedRef.current) {
            setIntentParsing(false);
          }
        }
      }
    },
    [normalizedLocale]
  );

  const handleToggleIntentPreview = useCallback(() => {
    if (intentPreviewOpen) {
      intentParseAbortRef.current?.abort();
      intentParseAbortRef.current = null;
      setIntentParsing(false);
      setIntentPreviewOpen(false);
      return;
    }
    if (!latestShoppingQuery) return;
    setIntentPreviewOpen(true);
    setIntentError(null);
    setIntentSaved(null);
    setIntentQueryDraft(latestShoppingQuery);
    if (
      intentCriteria &&
      hasActiveShoppingIntentCriteria(intentCriteria) &&
      intentParsedQuery === latestShoppingQuery
    ) {
      return;
    }
    void runIntentParse(latestShoppingQuery);
  }, [
    intentCriteria,
    intentParsedQuery,
    intentPreviewOpen,
    latestShoppingQuery,
    runIntentParse,
  ]);

  const handleIntentPreviewParseSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const nextQuery = sanitizeAssistantIntentQuery(intentQueryDraft);
      if (!nextQuery) {
        setIntentError('invalid');
        return;
      }
      void runIntentParse(nextQuery);
    },
    [intentQueryDraft, runIntentParse]
  );

  const applyInlineIntentCriteriaEdit = useCallback(
    (updater: (prev: ShoppingIntentCriteria) => ShoppingIntentCriteria) => {
      if (!intentCriteria) return;
      const next = updater(intentCriteria);
      setIntentCriteria(next);
      setIntentChips((prevChips) =>
        syncAssistantIntentPreviewChips(next, prevChips, normalizedLocale)
      );
      setIntentCriteriaEdited(true);
      setIntentSaved(null);
      setIntentError(null);
    },
    [intentCriteria, normalizedLocale]
  );

  const handleSaveIntentWatch = useCallback(async () => {
    if (intentSavingRef.current) return;
    intentSavingRef.current = true;
    setIntentSaving(true);
    setIntentError(null);

    try {
      const cleanDraft =
        sanitizeAssistantIntentQuery(intentQueryDraft) ||
        latestShoppingQuery ||
        '';
      if (!cleanDraft) {
        setIntentError('invalid');
        return;
      }

      let targetQuery = intentParsedQuery || cleanDraft;
      let targetCriteria = intentCriteria;
      let targetChips = intentChips;
      let targetEdited = intentCriteriaEdited;

      if (cleanDraft !== intentParsedQuery || !targetCriteria) {
        const parsed = await runIntentParse(cleanDraft);
        if (!mountedRef.current || !parsed.ok) {
          return;
        }
        targetQuery = parsed.query;
        targetCriteria = parsed.criteria;
        targetChips = parsed.summaryChips;
        targetEdited = false;
      }

      if (!mountedRef.current) return;

      if (!targetCriteria || !hasActiveShoppingIntentCriteria(targetCriteria)) {
        setIntentError('invalid');
        return;
      }

      const saveRes = saveAssistantShoppingIntent({
        query: targetQuery,
        criteria: targetCriteria,
        criteriaEdited: targetEdited,
        summaryChips: targetChips,
      });

      if (!mountedRef.current) return;

      if (!saveRes.ok) {
        setIntentError(
          saveRes.reason === 'storage_unavailable' ? 'storage' : 'invalid'
        );
        return;
      }

      setIntentSaved({
        handoffHref: saveRes.handoffHref,
        duplicate: saveRes.duplicate,
      });
    } finally {
      intentSavingRef.current = false;
      if (mountedRef.current) {
        setIntentSaving(false);
      }
    }
  }, [
    intentChips,
    intentCriteria,
    intentCriteriaEdited,
    intentParsedQuery,
    intentQueryDraft,
    latestShoppingQuery,
    runIntentParse,
  ]);

  const closeSidebarOnMobileNav = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>) => {
      if (
        !isDesktop &&
        !event.defaultPrevented &&
        event.button === 0 &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey
      ) {
        handleClose();
      }
    },
    [handleClose, isDesktop]
  );

  const contextLabel = getAssistantContextLabel(context);
  const quickPrompts = getAssistantQuickPrompts(context);
  const trayCount = context.traySlugs?.length ?? 0;
  const loginHref = `/login?callbackUrl=${encodeURIComponent(context.pathname || '/')}`;
  const showRetryButton = isRetryableAssistantNotice(notice, draft);
  const retryButton = showRetryButton ? (
    <button
      type="button"
      data-testid="assistant-retry-btn"
      className={`${styles.noticeCta} cursor-pointer border-0 font-[inherit] aria-disabled:cursor-not-allowed aria-disabled:opacity-60`}
      aria-disabled={streaming}
      onClick={handleRetryNotice}
    >
      {t('retry')}
    </button>
  ) : null;

  const sidebarContent = (
    <>
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <span className={styles.titleIcon} aria-hidden="true">
            <SpriteIcon name="starFill" aria-hidden="true" />
          </span>
          <h2 className={styles.title}>{t('title')}</h2>
        </div>
        <div className={styles.headerActions}>
          {messages.length > 0 ? (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t('newChatAria')}
              onClick={handleNewChat}
            >
              {t('newChat')}
            </button>
          ) : null}
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t('closeAria')}
            data-testid="assistant-close-btn"
            onClick={handleClose}
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      </div>

      <div className={styles.contextBar} data-testid="assistant-context-bar">
        <span className={styles.contextPill} title={contextLabel}>
          <span className={styles.contextPillPrefix}>{t('contextPrefix')}</span>
          <span className={styles.contextPillText}>{contextLabel}</span>
        </span>
        {trayCount > 0 ? (
          <span className={styles.trayBadge}>
            {t('trayCount', { count: trayCount })}
          </span>
        ) : null}
      </div>

      <div
        ref={bodyRef}
        className={styles.body}
        role="log"
        aria-live="polite"
        aria-relevant="additions text"
        aria-busy={streaming ? 'true' : undefined}
      >
        {messages.length === 0 ? (
          <div className={styles.emptyState}>
            <p className={styles.emptyHint}>{t('emptyHint')}</p>
            <div
              className={styles.quickPrompts}
              role="group"
              aria-label={t('emptyHint')}
              data-testid="assistant-quick-prompts"
            >
              {quickPrompts.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className={styles.promptChip}
                  disabled={streaming}
                  onClick={() => void sendMessage(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg, msgIndex) => {
            const isActivelyStreamingReply =
              msg.role === 'assistant' &&
              streaming &&
              msgIndex === messages.length - 1;
            const citedItems =
              msg.role === 'assistant' &&
              msg.content &&
              !isActivelyStreamingReply
                ? mergeAssistantCitationFreshness(
                    extractAssistantCitedCatalogItems(msg.content),
                    msg.citations
                  )
                : [];
            const versusTarget =
              citedItems.length >= 2
                ? resolveAssistantCitedVersusHref(citedItems)
                : null;
            const versusLabel = tCompare('quickToggleVersus1v1');
            const comboCartHref =
              citedItems.length >= 2
                ? resolveAssistantCitedComboCartHref(citedItems)
                : null;
            const comboCartCount = comboCartHref
              ? comboCartHref
                  .slice('/watchlist?items='.length)
                  .split(',')
                  .filter(Boolean).length
              : 0;
            const comboCartLabel =
              comboCartCount >= 2
                ? normalizedLocale === 'en'
                  ? `Optimize Combo Cart (${comboCartCount})`
                  : `Tối ưu giỏ combo (${comboCartCount})`
                : '';

            return (
              <div
                key={msg.id}
                className={`${styles.messageRow} ${
                  msg.role === 'user'
                    ? styles.messageRowUser
                    : styles.messageRowAssistant
                }`}
              >
                {msg.role === 'user' ? (
                  <div className={styles.bubbleUser}>{msg.content}</div>
                ) : (
                  <div className={styles.bubbleAssistant}>
                    {msg.content ? (
                      <>
                        <AssistantMarkdown
                          content={msg.content}
                          className={styles.markdown}
                          linkClassName={styles.markdownLink}
                          onNavigate={closeSidebarOnMobileNav}
                        />
                        {citedItems.length > 0 ? (
                          <div
                            className={styles.citationActions}
                            data-testid="assistant-citation-actions"
                          >
                            {citedItems.map((item) => {
                              const watchKey =
                                getAssistantCitationWatchKey(item);
                              const compareSlug =
                                getAssistantCitationCompareSlug(item) ||
                                item.slug;
                              const isSelected =
                                selectedCompareSlugs.has(compareSlug);
                              const isLimitAlert =
                                limitAlertSlug === compareSlug;
                              const activeWatchedSlug =
                                resolveCitationWatchedSlug(
                                  item,
                                  watchedSlugs,
                                  resolvedWatchSlugByKey
                                );
                              const isWatched = activeWatchedSlug !== null;
                              const canWatchPrice =
                                isAssistantWatchPriceEligible(item);
                              const isWatchPending =
                                pendingWatchSlugs.has(watchKey);
                              const activeCustomDraftKey = customWatchDraft
                                ? (customWatchDraft.draft.citationKey ??
                                  customWatchDraft.draft.slug)
                                : null;
                              const activeCustomDraft =
                                !isWatched && activeCustomDraftKey === watchKey
                                  ? customWatchDraft
                                  : null;
                              const targetInputId = `assistant-watch-target-${msgIndex}-${watchKey.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
                              const compareA11y = resolveCompareQuickToggleA11y(
                                tCompare,
                                {
                                  compact: false,
                                  selected: isSelected,
                                  limitAlert: isLimitAlert,
                                  itemName: item.name,
                                }
                              );
                              const compareTitle = isLimitAlert
                                ? tCompare('quickToggleLimitTitle')
                                : isSelected
                                  ? tCompare('quickToggleRemoveTitle')
                                  : tCompare('quickToggleAddTitle');
                              const watchA11y = resolveWatchlistQuickToggleA11y(
                                tWatchlist,
                                {
                                  compact: false,
                                  watched: isWatched,
                                  itemName: item.name,
                                }
                              );
                              const watchTitle = isWatched
                                ? tWatchlist('quickToggleTitleWatched')
                                : tWatchlist('quickToggleTitleUnwatched');

                              const cardData = extractAssistantActionCardData(
                                item,
                                msg.citations
                              );
                              if (!cardData) return null;
                              const bowRetailSlug =
                                extractRateRetailSlugFromCard(cardData);
                              const bowCacheKey = bowRetailSlug
                                ? `${
                                    cardData.variantKey
                                      ? `${bowRetailSlug}?v=${cardData.variantKey}`
                                      : bowRetailSlug
                                  }:${normalizedLocale}`
                                : null;
                              const bowData = bowCacheKey
                                ? (bowByKey.get(bowCacheKey) ?? null)
                                : null;
                              const bowLoading = bowCacheKey
                                ? bowLoadingKeys.has(bowCacheKey)
                                : false;
                              const bowError = bowCacheKey
                                ? bowErrorKeys.has(bowCacheKey)
                                : false;
                              const bowWatchError = bowCacheKey
                                ? bowWatchErrorKeys.has(bowCacheKey)
                                : false;
                              const bowDealHuntHref =
                                bowData &&
                                !bowData.insufficientData &&
                                (bowData.verdict === 'wait_for_drop' ||
                                  bowData.verdict === 'avoid_inflated')
                                  ? buildAiDealHuntBridgeHref({
                                      productName: cardData.name,
                                      categorySlug: cardData.categorySlug,
                                      currency: bowData.currency,
                                      maxPriceVnd:
                                        bowData.suggestedTargetPriceVnd ??
                                        undefined,
                                      lowestVerifiedPrice:
                                        bowData.lowestInStockPriceVnd ??
                                        cardData.lowestPriceVnd ??
                                        undefined,
                                      locale: normalizedLocale,
                                    })
                                  : null;
                              const compareWithTray =
                                buildCompareWithTrayAction({
                                  cardSlug: compareSlug,
                                  categorySlug: cardData.categorySlug,
                                  trayItems: compareTrayItems,
                                  locale: normalizedLocale,
                                });

                              return (
                                <AssistantActionCard
                                  key={watchKey || item.slug}
                                  data={cardData}
                                  locale={normalizedLocale}
                                  nowMs={effectiveNowMs}
                                  compareSelected={isSelected}
                                  compareLimitAlert={isLimitAlert}
                                  compareAriaLabel={compareA11y.ariaLabel}
                                  compareTitle={compareTitle}
                                  compareVisibleLabel={compareA11y.visibleLabel}
                                  onCompareClick={() =>
                                    handleCitationCompareClick(item)
                                  }
                                  canWatchPrice={canWatchPrice}
                                  watched={isWatched}
                                  watchPending={isWatchPending}
                                  watchExpanded={
                                    activeCustomDraft ? true : undefined
                                  }
                                  watchAriaLabel={watchA11y.ariaLabel}
                                  watchTitle={watchTitle}
                                  watchVisibleLabel={watchA11y.visibleLabel}
                                  onWatchClick={() =>
                                    handleCitationWatchClick(item)
                                  }
                                  onNavigate={closeSidebarOnMobileNav}
                                  canCheckBuyOrWait={bowRetailSlug !== null}
                                  buyOrWaitLoading={bowLoading}
                                  buyOrWaitError={bowError}
                                  buyOrWaitData={bowData}
                                  buyOrWaitWatched={isBuyOrWaitTargetWatched(
                                    bowData,
                                    watchedTargetsBySlug
                                  )}
                                  buyOrWaitWatchError={bowWatchError}
                                  dealHuntHref={bowDealHuntHref}
                                  compareWithTrayHref={
                                    compareWithTray?.href ?? null
                                  }
                                  compareWithTrayLabel={
                                    compareWithTray?.label ?? null
                                  }
                                  onCheckBuyOrWait={
                                    bowRetailSlug && bowCacheKey
                                      ? () =>
                                          void handleCheckBuyOrWait(
                                            bowRetailSlug,
                                            cardData.categorySlug,
                                            cardData.variantKey,
                                            watchKey,
                                            bowCacheKey
                                          )
                                      : undefined
                                  }
                                  onDismissBuyOrWait={
                                    bowCacheKey
                                      ? () =>
                                          handleDismissBuyOrWait(bowCacheKey)
                                      : undefined
                                  }
                                  onBuyOrWaitWatch={
                                    bowCacheKey
                                      ? (data) =>
                                          handleBuyOrWaitWatch(
                                            cardData,
                                            data,
                                            bowCacheKey
                                          )
                                      : undefined
                                  }
                                >
                                  {activeCustomDraft ? (
                                    <form
                                      className={styles.citationTargetPopover}
                                      data-testid="assistant-citation-target-popover"
                                      onSubmit={handleCustomWatchSubmit}
                                    >
                                      <label
                                        htmlFor={targetInputId}
                                        className={styles.citationTargetLabel}
                                      >
                                        {tWatchlist('quickToggleTargetLabel')}
                                      </label>
                                      <input
                                        id={targetInputId}
                                        type="number"
                                        inputMode="decimal"
                                        min={
                                          activeCustomDraft.draft.currency ===
                                          'PCT'
                                            ? MIN_WATCHLIST_TARGET_PRICE_PCT
                                            : MIN_WATCHLIST_TARGET_PRICE
                                        }
                                        max={
                                          activeCustomDraft.draft.currency ===
                                          'PCT'
                                            ? MAX_WATCHLIST_QUERY_TARGET_PCT
                                            : MAX_VALID_VND_PRICE
                                        }
                                        step={
                                          activeCustomDraft.draft.currency ===
                                          'PCT'
                                            ? 0.01
                                            : 1
                                        }
                                        value={activeCustomDraft.inputValue}
                                        onChange={(e) =>
                                          setCustomWatchDraft((prev) =>
                                            prev &&
                                            (prev.draft.citationKey ??
                                              prev.draft.slug) === watchKey
                                              ? {
                                                  ...prev,
                                                  inputValue: e.target.value,
                                                }
                                              : prev
                                          )
                                        }
                                        onKeyDown={(e) => {
                                          if (e.key === 'Escape') {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            setCustomWatchDraft(null);
                                          }
                                        }}
                                        className={styles.citationTargetInput}
                                      />
                                      <button
                                        type="submit"
                                        disabled={
                                          !activeCustomDraft.inputValue.trim()
                                        }
                                        className={styles.citationTargetSaveBtn}
                                      >
                                        {tWatchlist('quickToggleSaveTarget')}
                                      </button>
                                      <button
                                        type="button"
                                        aria-label={t('closeAria')}
                                        className={
                                          styles.citationTargetCloseBtn
                                        }
                                        onClick={() =>
                                          setCustomWatchDraft(null)
                                        }
                                      >
                                        <span aria-hidden="true">✕</span>
                                      </button>
                                    </form>
                                  ) : null}
                                </AssistantActionCard>
                              );
                            })}
                            {versusTarget ? (
                              <div className={styles.citationVersusRow}>
                                <IntentLink
                                  href={versusTarget.href}
                                  data-slot="link"
                                  data-testid="assistant-citation-versus-link"
                                  className={styles.citationVersusLink}
                                  aria-label={`${versusLabel}: ${versusTarget.nameA} vs ${versusTarget.nameB}`}
                                  onClick={(event) => {
                                    if (
                                      !isDesktop &&
                                      event.button === 0 &&
                                      !event.metaKey &&
                                      !event.ctrlKey &&
                                      !event.shiftKey &&
                                      !event.altKey
                                    ) {
                                      handleClose();
                                    }
                                  }}
                                >
                                  {versusLabel}
                                </IntentLink>
                              </div>
                            ) : null}
                            {comboCartHref ? (
                              <div className={styles.citationVersusRow}>
                                <IntentLink
                                  href={comboCartHref}
                                  data-slot="link"
                                  data-testid="assistant-citation-combo-cart-link"
                                  className={styles.citationVersusLink}
                                  aria-label={comboCartLabel}
                                  onClick={closeSidebarOnMobileNav}
                                >
                                  {comboCartLabel}
                                </IntentLink>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <span className={styles.statusRow}>{t('thinking')}</span>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}

        {streaming &&
        messages.length > 0 &&
        messages[messages.length - 1]?.content ? (
          <div className={styles.statusRow}>{t('thinking')}</div>
        ) : null}

        {notice === 'guest_quota' ? (
          <div
            className={styles.noticeBanner}
            role="alert"
            data-testid="assistant-guest-quota"
          >
            <span>{t('guestQuota')}</span>
            <IntentLink
              href={loginHref}
              data-slot="link"
              className={styles.noticeCta}
              onClick={closeSidebarOnMobileNav}
            >
              {t('signInCta')}
            </IntentLink>
          </div>
        ) : null}

        {notice === 'guest_global_quota' ? (
          <div
            className={styles.noticeBanner}
            role="alert"
            data-testid="assistant-guest-global-quota"
          >
            <span>{t('guestGlobalQuota')}</span>
            <IntentLink
              href={loginHref}
              data-slot="link"
              className={styles.noticeCta}
              onClick={closeSidebarOnMobileNav}
            >
              {t('signInCta')}
            </IntentLink>
          </div>
        ) : null}

        {notice === 'user_quota' ? (
          <div
            className={styles.noticeBanner}
            role="alert"
            data-testid="assistant-user-quota"
          >
            <span>{t('userQuota')}</span>
          </div>
        ) : null}

        {notice === 'global_quota' ? (
          <div
            className={styles.noticeBanner}
            role="alert"
            data-testid="assistant-global-quota"
          >
            <span>{t('globalQuota')}</span>
          </div>
        ) : null}

        {notice === 'quota_unavailable' ? (
          <div
            className={styles.noticeBanner}
            role="alert"
            data-testid="assistant-quota-unavailable"
          >
            <span>{t('quotaUnavailable')}</span>
            {retryButton}
          </div>
        ) : null}

        {notice === 'restarting' ? (
          <div
            className={styles.noticeBanner}
            role="status"
            data-testid="assistant-restarting"
          >
            <span>{t('restarting')}</span>
            {retryButton}
          </div>
        ) : null}

        {notice === 'generic' ? (
          <div
            className={`${styles.noticeBanner} ${styles.noticeError}`}
            role="alert"
            data-testid="assistant-error"
          >
            <span>{t('errorGeneric')}</span>
            {retryButton}
          </div>
        ) : null}
      </div>

      <div className={styles.footer}>
        {latestShoppingQuery ? (
          <div
            className={styles.intentWatchBar}
            data-testid="assistant-intent-watch-bar"
          >
            <button
              ref={intentTriggerBtnRef}
              type="button"
              aria-expanded={intentPreviewOpen}
              aria-controls="assistant-intent-preview-panel"
              aria-label={intentCopy.triggerAria}
              data-testid="assistant-intent-trigger-btn"
              className={`${styles.intentTriggerBtn} ${
                intentPreviewOpen ? styles.intentTriggerBtnActive : ''
              }`}
              onClick={handleToggleIntentPreview}
            >
              <SpriteIcon name="bell" aria-hidden="true" />
              <span>{intentCopy.triggerBtn}</span>
            </button>

            {intentPreviewOpen ? (
              <section
                id="assistant-intent-preview-panel"
                aria-label={intentCopy.previewRegionAria}
                data-testid="assistant-intent-preview"
                className={styles.intentPreview}
              >
                <div className={styles.intentPreviewHeader}>
                  <span className={styles.intentPreviewTitle}>
                    {intentCopy.previewTitle}
                  </span>
                  <button
                    type="button"
                    aria-label={t('closeAria')}
                    data-testid="assistant-intent-close-btn"
                    className={styles.intentPreviewCloseBtn}
                    onClick={handleToggleIntentPreview}
                  >
                    <span aria-hidden="true">✕</span>
                  </button>
                </div>

                <form
                  className={styles.intentPreviewForm}
                  onSubmit={handleIntentPreviewParseSubmit}
                >
                  <input
                    type="text"
                    value={intentQueryDraft}
                    onChange={(e) => {
                      setIntentQueryDraft(e.target.value);
                      setIntentSaved(null);
                    }}
                    maxLength={MAX_ASSISTANT_INTENT_QUERY_LEN}
                    placeholder={intentCopy.queryPlaceholder}
                    aria-label={intentCopy.queryInputAria}
                    data-testid="assistant-intent-query-input"
                    className={styles.intentPreviewInput}
                  />
                  <button
                    type="submit"
                    disabled={intentParsing || !intentQueryDraft.trim()}
                    data-testid="assistant-intent-parse-btn"
                    className={styles.intentPreviewParseBtn}
                  >
                    {intentCopy.parseBtn}
                  </button>
                </form>

                {intentParsing ? (
                  <div
                    role="status"
                    data-testid="assistant-intent-parsing"
                    className={styles.intentStatusText}
                  >
                    {intentCopy.parsingStatus}
                  </div>
                ) : null}

                {intentChips.length > 0 && intentCriteria ? (
                  <div
                    className={styles.intentPreviewChips}
                    data-testid="assistant-intent-chips"
                  >
                    {intentChips.map((chip) => (
                      <span
                        key={chip.key}
                        className={styles.intentPreviewChip}
                        data-testid={`assistant-intent-chip-${chip.kind}`}
                      >
                        <span>{chip.label}</span>
                        <button
                          type="button"
                          aria-label={`${intentCopy.removeChipAriaPrefix} ${chip.label}`}
                          className={styles.intentPreviewChipRemove}
                          onClick={() =>
                            applyInlineIntentCriteriaEdit((prev) =>
                              removeAssistantIntentChip(prev, chip)
                            )
                          }
                        >
                          <span aria-hidden="true">✕</span>
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                {intentCriteria ? (
                  <div
                    className={styles.intentPreviewControls}
                    role="group"
                    aria-label={intentCopy.previewTitle}
                    data-testid="assistant-intent-controls"
                  >
                    {intentCriteria.maxPriceVnd !== null ? (
                      <>
                        <button
                          type="button"
                          disabled={
                            intentCriteria.maxPriceVnd <=
                            ASSISTANT_INTENT_MIN_BUDGET_VND
                          }
                          data-testid="assistant-intent-budget-down"
                          className={styles.intentToggleBtn}
                          onClick={() =>
                            applyInlineIntentCriteriaEdit((prev) =>
                              adjustAssistantIntentBudget(
                                prev,
                                -ASSISTANT_INTENT_BUDGET_STEP_VND
                              )
                            )
                          }
                        >
                          {intentCopy.budgetDownBtn}
                        </button>
                        <button
                          type="button"
                          data-testid="assistant-intent-budget-up"
                          className={styles.intentToggleBtn}
                          onClick={() =>
                            applyInlineIntentCriteriaEdit((prev) =>
                              adjustAssistantIntentBudget(
                                prev,
                                ASSISTANT_INTENT_BUDGET_STEP_VND
                              )
                            )
                          }
                        >
                          {intentCopy.budgetUpBtn}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        data-testid="assistant-intent-budget-set"
                        className={styles.intentToggleBtn}
                        onClick={() =>
                          applyInlineIntentCriteriaEdit((prev) =>
                            adjustAssistantIntentBudget(prev, 0)
                          )
                        }
                      >
                        {intentCopy.budgetSet20MBtn}
                      </button>
                    )}
                    <button
                      type="button"
                      aria-pressed={intentCriteria.trustedMerchantsOnly}
                      data-testid="assistant-intent-trusted-toggle"
                      className={`${styles.intentToggleBtn} ${
                        intentCriteria.trustedMerchantsOnly
                          ? styles.intentToggleBtnActive
                          : ''
                      }`}
                      onClick={() =>
                        applyInlineIntentCriteriaEdit((prev) => ({
                          ...prev,
                          trustedMerchantsOnly: !prev.trustedMerchantsOnly,
                        }))
                      }
                    >
                      {intentCopy.trustedToggleBtn}
                    </button>
                    <button
                      type="button"
                      aria-pressed={intentCriteria.genuineDealsOnly}
                      data-testid="assistant-intent-genuine-toggle"
                      className={`${styles.intentToggleBtn} ${
                        intentCriteria.genuineDealsOnly
                          ? styles.intentToggleBtnActive
                          : ''
                      }`}
                      onClick={() =>
                        applyInlineIntentCriteriaEdit((prev) => ({
                          ...prev,
                          genuineDealsOnly: !prev.genuineDealsOnly,
                        }))
                      }
                    >
                      {intentCopy.genuineToggleBtn}
                    </button>
                  </div>
                ) : null}

                {intentError ? (
                  <div
                    role="alert"
                    data-testid="assistant-intent-error"
                    className={styles.intentErrorBanner}
                  >
                    {intentError === 'rate_limit'
                      ? intentCopy.errorRateLimit
                      : intentError === 'invalid'
                        ? intentCopy.errorInvalid
                        : intentError === 'storage'
                          ? intentCopy.storageFallbackError
                          : intentCopy.errorGeneric}
                  </div>
                ) : null}

                {intentSaved ? (
                  <div
                    role="status"
                    data-testid="assistant-intent-saved-banner"
                    className={styles.intentSavedBanner}
                  >
                    <span>
                      {intentSaved.duplicate
                        ? intentCopy.savedDuplicateBanner
                        : intentCopy.savedBanner}
                    </span>
                    <IntentLink
                      href={intentSaved.handoffHref}
                      data-slot="link"
                      data-testid="assistant-intent-saved-link"
                      className={styles.intentSavedLink}
                      onClick={closeSidebarOnMobileNav}
                    >
                      {intentCopy.savedWatchlistLink}
                    </IntentLink>
                  </div>
                ) : null}

                {isGuestTier ? (
                  <>
                    <p
                      className={styles.intentGuestHint}
                      data-testid="assistant-intent-guest-hint"
                    >
                      {intentCopy.guestHint}
                    </p>
                    <div className={styles.intentPreviewActions}>
                      <IntentLink
                        href={intentHandoffHref}
                        data-slot="link"
                        data-testid="assistant-intent-watchlist-cta"
                        className={styles.intentPrimaryBtn}
                        onClick={closeSidebarOnMobileNav}
                      >
                        {intentCopy.guestOpenWatchlistBtn}
                      </IntentLink>
                      <button
                        type="button"
                        disabled={
                          intentSaving ||
                          intentParsing ||
                          !activeIntentQuery ||
                          (intentCriteria !== null && !hasValidIntentCriteria)
                        }
                        aria-busy={intentSaving ? 'true' : undefined}
                        data-testid="assistant-intent-save-btn"
                        className={styles.intentSecondaryBtn}
                        onClick={() => void handleSaveIntentWatch()}
                      >
                        {intentSaving
                          ? intentCopy.savingBtn
                          : intentCopy.guestSaveLocalBtn}
                      </button>
                    </div>
                  </>
                ) : (
                  <div className={styles.intentPreviewActions}>
                    <button
                      type="button"
                      disabled={
                        intentSaving ||
                        intentParsing ||
                        !activeIntentQuery ||
                        (intentCriteria !== null && !hasValidIntentCriteria)
                      }
                      aria-busy={intentSaving ? 'true' : undefined}
                      data-testid="assistant-intent-save-btn"
                      className={styles.intentPrimaryBtn}
                      onClick={() => void handleSaveIntentWatch()}
                    >
                      {intentSaving ? intentCopy.savingBtn : intentCopy.saveBtn}
                    </button>
                    <IntentLink
                      href={intentHandoffHref}
                      data-slot="link"
                      data-testid="assistant-intent-watchlist-cta"
                      className={styles.intentSecondaryBtn}
                      onClick={closeSidebarOnMobileNav}
                    >
                      {intentCopy.openWatchlistBtn}
                    </IntentLink>
                  </div>
                )}
              </section>
            ) : null}
          </div>
        ) : null}

        {activeAuditTarget && dismissedAuditUrl !== activeAuditTarget.url ? (
          <AssistantUrlAuditPanel
            detected={activeAuditTarget}
            locale={normalizedLocale}
            nowMs={effectiveNowMs}
            loading={auditLoading}
            error={auditError}
            result={auditResult}
            onRunAudit={() => void handleRunUrlAudit()}
            onDismiss={handleDismissUrlAudit}
            onNavigate={closeSidebarOnMobileNav}
          />
        ) : null}

        <form className={styles.composer} onSubmit={handleSubmit}>
          <textarea
            ref={inputRef}
            rows={1}
            value={draft}
            onChange={(e) => {
              if (!streaming) setDraft(e.target.value);
            }}
            onKeyDown={handleComposerKeyDown}
            placeholder={t('placeholder')}
            aria-label={t('placeholder')}
            maxLength={MAX_USER_MESSAGE_LEN}
            readOnly={streaming}
            aria-disabled={streaming}
            className={`${styles.textarea} aria-disabled:cursor-not-allowed aria-disabled:opacity-60`}
          />
          {streaming ? (
            <button
              type="button"
              onClick={handleStop}
              data-testid="assistant-stop-btn"
              className={`${styles.submitBtn} ${styles.stopBtn}`}
            >
              {t('stop')}
            </button>
          ) : (
            <button
              type="submit"
              disabled={!draft.trim()}
              data-testid="assistant-send-btn"
              className={styles.submitBtn}
            >
              {t('send')}
            </button>
          )}
        </form>
        <p className={styles.disclaimer}>
          <span>{t('disclaimer')}</span>{' '}
          <IntentLink
            href="/privacy-policy"
            data-slot="link"
            data-testid="assistant-privacy-link"
            className={styles.disclaimerLink}
            onClick={(event) => {
              if (
                !isDesktop &&
                !event.defaultPrevented &&
                event.button === 0 &&
                !event.metaKey &&
                !event.ctrlKey &&
                !event.shiftKey &&
                !event.altKey
              ) {
                handleClose();
              }
            }}
          >
            {t('privacy')}
          </IntentLink>
        </p>
      </div>
    </>
  );

  if (isDesktop) {
    return (
      <aside
        ref={panelRef}
        id={ASSISTANT_SIDEBAR_ID}
        data-testid="assistant-sidebar"
        data-layout="push"
        aria-label={t('title')}
        className={styles.panel}
      >
        {sidebarContent}
      </aside>
    );
  }

  return (
    <dialog
      ref={dialogRef}
      id={ASSISTANT_SIDEBAR_ID}
      data-testid="assistant-sidebar"
      data-layout="overlay"
      aria-label={t('title')}
      className={styles.dialog}
      {...({ closedby: 'any' } as Record<string, string>)}
      onCancel={handleDialogCancel}
    >
      {sidebarContent}
    </dialog>
  );
}
