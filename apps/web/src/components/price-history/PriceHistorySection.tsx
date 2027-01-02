'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ContentText from '@/components/elementary/ContentText';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { contentLang } from '@/lib/content-lang';
import {
  ProductUiIcon,
  type ProductUiIconName,
} from '@/components/product/ProductUiIcon';
import {
  evaluateOmnibusPriceAudit,
  formatOmnibusAuditCopy,
  resolveOmnibusReferenceAnchorMs,
  sanitizeOmnibusPriceVnd,
  type OmnibusPriceAuditResult,
  type OmnibusReferenceOfferInput,
  type OmnibusVerdictTranslator,
} from '@/lib/omnibus-price-audit';
import {
  minimumListingPriceVnd,
  normalizeOfferId,
  plausibleOffers,
} from '@repo/shared-data/rules';
import {
  isOfferUnavailable,
  toOfferAvailability,
} from '@/lib/product-market-stats';
import { MAX_VALID_VND_PRICE } from '@/lib/category-entity-slugs';
import { resolveListingPriceCurrency } from '@/lib/listing-price-currency';
import type {
  DiscountVerdictType,
  MasterProductPriceHistorySummary,
  OfferAvailability,
  OfferDiscountAnalysis,
  PriceHistoryPoint,
} from '@/lib/rate-domain';
import { radarMarkdownCell, type RadarSignal } from '@/lib/deal-radar-format';
import {
  discountVerdictCopy,
  type VerdictTranslator,
} from '@/lib/discount-verdict-copy';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  safeIsArray,
} from '@/lib/client-guards';
import {
  collapseWhitespace,
  formatDate,
  formatDecimal,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainPercent,
  formatPriceVnd,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
} from '@/lib/locale-format';
import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import { SERIES_COLORS } from './series-colors';

interface PriceHistorySectionProps {
  productName: string;
  categorySlug?: string;
  currency?: string | null;
  history: MasterProductPriceHistorySummary;
  radarSignal?: RadarSignal | null;
  offers?: readonly OmnibusReferenceOfferInput[] | null;
}

type TimeRangeKey = '30d' | '90d' | 'all';

export const PRICE_HISTORY_CHART_VIEWBOX_WIDTH = 820;
export const PRICE_HISTORY_CHART_VIEWBOX_HEIGHT = 280;
export const PRICE_HISTORY_DEFAULT_LABEL_UNITS = 13;
export const PRICE_HISTORY_MIN_CHART_RECT_PX = 1;
export const PRICE_HISTORY_MIN_CHART_SCALE = 0.2;
export const PRICE_HISTORY_MIN_LABEL_UNITS = 1;
export const PRICE_HISTORY_MAX_LABEL_UNITS = 65;
export const PRICE_HISTORY_COPIED_RESET_DELAY_MS = 2_500;
export const PRICE_HISTORY_CLIPBOARD_WRITE_TIMEOUT_MS = 5_000;
export const PRICE_HISTORY_OBJECT_URL_REVOKE_DELAY_MS = 1_000;
export const MAX_PENDING_PRICE_HISTORY_OBJECT_URLS = 32;
export const PRICE_HISTORY_DEFAULT_TOP_MERCHANTS = 5;
export const PRICE_HISTORY_FILTER_ALL = 'ALL';
export const PRICE_HISTORY_FILTER_TOP_5 = 'TOP_5';

const UNSET = Symbol('unset');

export interface PriceHistoryChartRectLike {
  readonly width?: unknown;
  readonly height?: unknown;
}

export interface PriceHistoryChartElementLike {
  readonly getBoundingClientRect?: () => PriceHistoryChartRectLike | null;
}

export interface PriceHistoryResizeObserverLike {
  readonly observe?: (target: unknown) => void;
  readonly disconnect?: () => void;
}

export type PriceHistoryResizeObserverCtor = new (
  callback: () => void
) => PriceHistoryResizeObserverLike;

export interface PriceHistoryChartObserverController {
  readonly observerRef: { current: PriceHistoryResizeObserverLike | null };
  readonly mountedRef: { current: boolean };
  readonly lastUnitsRef: { current: number };
  readonly setLabelUnits: (nextUnits: number) => void;
  readonly ResizeObserverCtor?: PriceHistoryResizeObserverCtor | null;
}

export interface PriceHistoryClipboardLike {
  readonly writeText?: (text: string) => Promise<void> | void;
}

export interface GuardedPriceHistoryCopyController {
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

export interface PriceHistoryDownloadAnchorLike {
  href: string;
  download: string;
  rel?: string;
  click: () => void;
  remove?: () => void;
}

export interface PriceHistoryDownloadBodyLike {
  readonly appendChild?: (node: PriceHistoryDownloadAnchorLike) => unknown;
  readonly removeChild?: (node: PriceHistoryDownloadAnchorLike) => unknown;
}

export interface PriceHistoryDownloadDocumentLike {
  readonly createElement?: (tagName: string) => PriceHistoryDownloadAnchorLike;
  readonly body?: PriceHistoryDownloadBodyLike | null;
}

export interface PriceHistoryDeferredObjectUrlRevoker {
  readonly schedule: (objectUrl: string) => void;
  readonly revokeNow: (objectUrl: string) => void;
  readonly flushAll: () => void;
  readonly pendingCount: () => number;
}

export function computePriceHistoryChartLabelUnits(
  rect: unknown
): number | null {
  try {
    if (rect === null || typeof rect !== 'object' || safeIsArray(rect)) {
      return null;
    }
    const width = (rect as PriceHistoryChartRectLike).width;
    const height = (rect as PriceHistoryChartRectLike).height;
    if (
      typeof width !== 'number' ||
      typeof height !== 'number' ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < PRICE_HISTORY_MIN_CHART_RECT_PX ||
      height < PRICE_HISTORY_MIN_CHART_RECT_PX
    ) {
      return null;
    }
    const scale = Math.min(
      width / PRICE_HISTORY_CHART_VIEWBOX_WIDTH,
      height / PRICE_HISTORY_CHART_VIEWBOX_HEIGHT
    );
    if (!Number.isFinite(scale) || scale < PRICE_HISTORY_MIN_CHART_SCALE) {
      return null;
    }
    const rawUnits = PRICE_HISTORY_DEFAULT_LABEL_UNITS / scale;
    if (!Number.isFinite(rawUnits)) {
      return null;
    }
    const rounded = Math.round(rawUnits * 10) / 10;
    if (
      !Number.isFinite(rounded) ||
      rounded < PRICE_HISTORY_MIN_LABEL_UNITS ||
      rounded > PRICE_HISTORY_MAX_LABEL_UNITS
    ) {
      return null;
    }
    return rounded;
  } catch {
    return null;
  }
}

export function disconnectPriceHistoryChartObserver(observerRef: {
  current: PriceHistoryResizeObserverLike | null;
}): void {
  try {
    const observer = observerRef.current;
    observerRef.current = null;
    if (observer && typeof observer.disconnect === 'function') {
      observer.disconnect();
    }
  } catch {
    // Ignore observer disconnect errors
  }
}

export function attachPriceHistoryChartResizeObserver(
  el: PriceHistoryChartElementLike | null,
  controller: PriceHistoryChartObserverController
): () => void {
  try {
    disconnectPriceHistoryChartObserver(controller.observerRef);
  } catch {
    // Ignore disconnect errors
  }

  let getRectFn: PriceHistoryChartElementLike['getBoundingClientRect'];
  let ObserverCtor: PriceHistoryResizeObserverCtor | null = null;
  try {
    if (
      el === null ||
      el === undefined ||
      typeof el !== 'object' ||
      safeIsArray(el) ||
      !controller.mountedRef.current
    ) {
      return () => {};
    }
    if (typeof el.getBoundingClientRect === 'function') {
      getRectFn = el.getBoundingClientRect;
    }
    if (typeof getRectFn !== 'function') {
      return () => {};
    }
    if (Object.hasOwn(controller, 'ResizeObserverCtor')) {
      ObserverCtor =
        typeof controller.ResizeObserverCtor === 'function'
          ? controller.ResizeObserverCtor
          : null;
    } else {
      ObserverCtor =
        typeof ResizeObserver === 'function'
          ? (ResizeObserver as unknown as PriceHistoryResizeObserverCtor)
          : null;
    }
    if (typeof ObserverCtor !== 'function') {
      return () => {};
    }
  } catch {
    return () => {};
  }

  let disposed = false;
  let localObserver: PriceHistoryResizeObserverLike | null = null;

  const cleanup = () => {
    disposed = true;
    const obs = localObserver;
    localObserver = null;
    try {
      if (obs && controller.observerRef.current === obs) {
        controller.observerRef.current = null;
      }
      if (obs && typeof obs.disconnect === 'function') {
        obs.disconnect();
      }
    } catch {
      // Ignore observer disconnect errors
    }
  };

  const update = () => {
    try {
      if (disposed || !controller.mountedRef.current) return;
      const rect = getRectFn!.call(el);
      const nextUnits = computePriceHistoryChartLabelUnits(rect);
      if (nextUnits === null) return;
      if (disposed || !controller.mountedRef.current) return;
      const prevUnits = controller.lastUnitsRef.current;
      if (prevUnits === nextUnits) return;
      controller.lastUnitsRef.current = nextUnits;
      try {
        controller.setLabelUnits(nextUnits);
      } catch {
        controller.lastUnitsRef.current = prevUnits;
      }
    } catch {
      // Ignore layout measurement errors
    }
  };

  update();

  try {
    if (disposed || !controller.mountedRef.current) {
      return cleanup;
    }
    const observer = new ObserverCtor(update);
    if (
      !observer ||
      typeof observer !== 'object' ||
      typeof observer.observe !== 'function'
    ) {
      return cleanup;
    }
    localObserver = observer;
    controller.observerRef.current = observer;
    observer.observe(el);
    if (disposed || !controller.mountedRef.current) {
      cleanup();
    }
  } catch {
    cleanup();
  }

  return cleanup;
}

export function clearPriceHistoryCopyTimer(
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

export function readSafePriceHistoryClipboard(
  navOverride: unknown = UNSET
): PriceHistoryClipboardLike | null {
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
    const writeText = (clipboard as PriceHistoryClipboardLike).writeText;
    if (typeof writeText !== 'function') {
      return null;
    }
    return clipboard as PriceHistoryClipboardLike;
  } catch {
    return null;
  }
}

export async function writePriceHistoryTextToClipboard(
  clipboard: unknown,
  text: string,
  timeoutMs: number = PRICE_HISTORY_CLIPBOARD_WRITE_TIMEOUT_MS,
  timerOptions?: {
    readonly setTimeoutFn?: (
      cb: () => void,
      ms: number
    ) => ReturnType<typeof setTimeout>;
    readonly clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
  }
): Promise<boolean> {
  if (typeof text !== 'string' || text.length === 0) return false;
  if (
    clipboard === null ||
    typeof clipboard !== 'object' ||
    safeIsArray(clipboard)
  ) {
    return false;
  }
  let writeTextFn: PriceHistoryClipboardLike['writeText'];
  try {
    const candidate = (clipboard as PriceHistoryClipboardLike).writeText;
    if (typeof candidate === 'function') {
      writeTextFn = candidate;
    }
  } catch {
    return false;
  }
  if (typeof writeTextFn !== 'function') return false;

  let customSetTimeout:
    ((cb: () => void, ms: number) => ReturnType<typeof setTimeout>) | undefined;
  let customClearTimeout:
    ((timer: ReturnType<typeof setTimeout>) => void) | undefined;
  try {
    if (
      timerOptions !== undefined &&
      timerOptions !== null &&
      typeof timerOptions === 'object' &&
      !safeIsArray(timerOptions)
    ) {
      if (typeof timerOptions.setTimeoutFn === 'function') {
        customSetTimeout = timerOptions.setTimeoutFn;
      }
      if (typeof timerOptions.clearTimeoutFn === 'function') {
        customClearTimeout = timerOptions.clearTimeoutFn;
      }
    }
  } catch {
    // Fall back to global timers
  }

  const safeTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(60_000, Math.floor(timeoutMs))
      : PRICE_HISTORY_CLIPBOARD_WRITE_TIMEOUT_MS;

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
          const clearFn =
            customClearTimeout ??
            (typeof clearTimeout === 'function' ? clearTimeout : null);
          if (clearFn) {
            clearFn(timer);
          }
        } catch {
          // Ignore timer cleanup errors
        }
        timer = null;
      }
      resolve(ok);
    };

    try {
      const scheduleFn =
        customSetTimeout ??
        (typeof setTimeout === 'function'
          ? (cb: () => void, ms: number) => setTimeout(cb, ms)
          : null);
      if (scheduleFn) {
        timer = scheduleFn(() => {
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

export async function runGuardedPriceHistoryCopy(
  performCopy: () => Promise<boolean>,
  controller: GuardedPriceHistoryCopyController
): Promise<boolean> {
  let seq: number;
  try {
    if (!controller.mountedRef.current) return false;
    seq = controller.seqRef.current + 1;
    controller.seqRef.current = seq;
    clearPriceHistoryCopyTimer(controller.timerRef, controller.clearTimeoutFn);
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
    clearPriceHistoryCopyTimer(controller.timerRef, controller.clearTimeoutFn);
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
  clearPriceHistoryCopyTimer(controller.timerRef, controller.clearTimeoutFn);

  const safeDelay =
    typeof controller.resetDelayMs === 'number' &&
    Number.isFinite(controller.resetDelayMs) &&
    controller.resetDelayMs >= 0
      ? Math.min(60_000, Math.floor(controller.resetDelayMs))
      : PRICE_HISTORY_COPIED_RESET_DELAY_MS;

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

export function createPriceHistoryDeferredObjectUrlRevoker(options?: {
  readonly delayMs?: number;
  readonly maxPending?: number;
  readonly revokeObjectURL?: (objectUrl: string) => void;
  readonly setTimeoutFn?: (
    cb: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}): PriceHistoryDeferredObjectUrlRevoker {
  let delayMs = PRICE_HISTORY_OBJECT_URL_REVOKE_DELAY_MS;
  let maxPending = MAX_PENDING_PRICE_HISTORY_OBJECT_URLS;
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

export function serializePriceHistoryJsonExport(
  payload: unknown
): string | null {
  try {
    const serialized = JSON.stringify(payload, null, 2);
    return typeof serialized === 'string' && serialized.length > 0
      ? serialized
      : null;
  } catch {
    return null;
  }
}

export function formatPriceHistoryExportDateStamp(now?: Date): string {
  try {
    const candidate = now instanceof Date ? now : new Date();
    const iso = candidate.toISOString();
    if (typeof iso === 'string' && iso.length >= 10) {
      return iso.slice(0, 10);
    }
  } catch {
    // Fall back to deterministic stamp
  }
  return 'export';
}

export function triggerPriceHistoryBlobDownload(
  content: string,
  mimeType: string,
  filename: string,
  options?: {
    readonly document?: PriceHistoryDownloadDocumentLike;
    readonly BlobCtor?: typeof Blob;
    readonly createObjectURL?: (blob: Blob) => string;
    readonly revokeObjectURL?: (objectUrl: string) => void;
    readonly revoker?: PriceHistoryDeferredObjectUrlRevoker;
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
  let doc: PriceHistoryDownloadDocumentLike | undefined;
  let createElementFn:
    PriceHistoryDownloadDocumentLike['createElement'] | undefined;
  let createUrl: ((blob: Blob) => string) | null = null;
  let hasCustomRevoke = false;
  let customRevokeUrl: ((objectUrl: string) => void) | null = null;
  let revoker: PriceHistoryDeferredObjectUrlRevoker | null = null;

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
          ? (document as unknown as PriceHistoryDownloadDocumentLike)
          : undefined;
    if (
      doc &&
      typeof doc === 'object' &&
      !safeIsArray(doc) &&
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
  let anchor: PriceHistoryDownloadAnchorLike | null = null;
  let attachedBody: PriceHistoryDownloadBodyLike | null = null;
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
      safeIsArray(anchor) ||
      typeof anchor.click !== 'function'
    ) {
      return false;
    }
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    const body = doc.body ?? null;
    if (
      body &&
      typeof body === 'object' &&
      !safeIsArray(body) &&
      typeof body.appendChild === 'function'
    ) {
      body.appendChild(anchor);
      attachedBody = body;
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
      let removed = false;
      if (attachedBody && typeof attachedBody.removeChild === 'function') {
        try {
          attachedBody.removeChild(anchor);
          removed = true;
        } catch {
          // Fall back to anchor.remove below
        }
      }
      if (!removed && typeof anchor.remove === 'function') {
        try {
          anchor.remove();
        } catch {
          // Ignore DOM cleanup errors
        }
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

function getVerdictBadgeStyle(verdict: DiscountVerdictType): {
  variant: NonNullable<BadgeProps['variant']>;
  iconName: ProductUiIconName;
} {
  switch (verdict) {
    case 'fake_discount':
      return {
        variant: 'danger',
        iconName: 'exclamationOctagon',
      };
    case 'suspicious_discount':
      return {
        variant: 'warning',
        iconName: 'exclamationTriangle',
      };
    case 'genuine_deal':
      return {
        variant: 'success',
        iconName: 'checkCircle',
      };
    default:
      return {
        variant: 'secondary',
        iconName: 'barChart',
      };
  }
}

const STABLE_MERCHANT_VERDICTS: ReadonlySet<string> = new Set([
  'normal_price',
  'normal',
  'stable',
  'insufficient_data',
  '',
]);

const FAKE_MERCHANT_VERDICTS: ReadonlySet<string> = new Set([
  'fake_discount',
  'inflated',
]);

const DEAL_MERCHANT_VERDICTS: ReadonlySet<string> = new Set([
  'genuine_deal',
  'real_deal',
  'historic_low',
]);

export function isStableMerchantVerdict(
  verdict: string | null | undefined
): boolean {
  const normalized =
    typeof verdict === 'string' ? verdict.trim().toLowerCase() : '';
  return STABLE_MERCHANT_VERDICTS.has(normalized);
}

export function isNotableMerchantVerdict(
  verdict: string | null | undefined
): boolean {
  return !isStableMerchantVerdict(verdict);
}

function normalizeDiscountVerdict(
  verdict: string | null | undefined
): DiscountVerdictType {
  const normalized =
    typeof verdict === 'string' ? verdict.trim().toLowerCase() : '';
  if (FAKE_MERCHANT_VERDICTS.has(normalized)) return 'fake_discount';
  if (normalized === 'suspicious_discount') return 'suspicious_discount';
  if (DEAL_MERCHANT_VERDICTS.has(normalized)) return 'genuine_deal';
  return 'normal_price';
}

function getMerchantVerdictPriority(
  verdict: string | null | undefined
): number {
  const normalized =
    typeof verdict === 'string' ? verdict.trim().toLowerCase() : '';
  if (FAKE_MERCHANT_VERDICTS.has(normalized)) return 0;
  if (normalized === 'suspicious_discount') return 1;
  if (DEAL_MERCHANT_VERDICTS.has(normalized)) return 2;
  if (!STABLE_MERCHANT_VERDICTS.has(normalized)) return 3;
  return 4;
}

function normalizedFinitePositivePrice(price: unknown): number {
  const num = Number(price);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return Number.POSITIVE_INFINITY;
  }
  return num;
}

function normalizedMerchantAuditStoreKey(oa: OfferDiscountAnalysis): string {
  const platform =
    typeof oa.platform === 'string' ? oa.platform.trim().toLowerCase() : '';
  const merchant =
    typeof oa.merchant_name === 'string'
      ? oa.merchant_name.trim().toLowerCase().replace(/\s+/g, ' ')
      : '';
  if (!platform && !merchant) {
    return `id::${String(oa.product_id ?? '')}`;
  }
  return `${platform}::${merchant}`;
}

function compareMerchantOfferAnalyses(
  a: OfferDiscountAnalysis,
  b: OfferDiscountAnalysis
): number {
  const prioDiff =
    getMerchantVerdictPriority(a.verdict) -
    getMerchantVerdictPriority(b.verdict);
  if (prioDiff !== 0) return prioDiff;

  const priceA = normalizedFinitePositivePrice(a.price_current);
  const priceB = normalizedFinitePositivePrice(b.price_current);
  if (priceA !== priceB) return priceA < priceB ? -1 : 1;

  const obsA = Number.isFinite(Number(a.observation_count))
    ? Number(a.observation_count)
    : 0;
  const obsB = Number.isFinite(Number(b.observation_count))
    ? Number(b.observation_count)
    : 0;
  if (obsB !== obsA) return obsB - obsA;

  return String(a.product_id ?? '').localeCompare(String(b.product_id ?? ''));
}

export function deduplicateMerchantOfferAnalyses(
  analyses: readonly OfferDiscountAnalysis[]
): OfferDiscountAnalysis[] {
  const byStore = new Map<string, OfferDiscountAnalysis>();
  for (const oa of analyses) {
    if (!oa || typeof oa !== 'object') continue;
    const key = normalizedMerchantAuditStoreKey(oa);
    const existing = byStore.get(key);
    if (!existing || compareMerchantOfferAnalyses(oa, existing) < 0) {
      byStore.set(key, oa);
    }
  }
  return Array.from(byStore.values()).sort(compareMerchantOfferAnalyses);
}

export function hasNotableMerchantAuditVerdict(
  analyses: readonly OfferDiscountAnalysis[]
): boolean {
  return analyses.some((oa) => isNotableMerchantVerdict(oa.verdict));
}

function isOfferIdInUnavailableSet(
  id: string,
  unavailableOfferIds: ReadonlySet<string>
): boolean {
  return (
    unavailableOfferIds.has(id) ||
    unavailableOfferIds.has(id.trim()) ||
    unavailableOfferIds.has(normalizeOfferId(id))
  );
}

/**
 * Ranks merchant offer analyses deterministically for the price history chart:
 * eligible in-stock offers before demoted/unavailable ones, offers with valid
 * chart points before empty ones, lowest current price ascending, then point
 * count descending, then original index for stability. Deduplicates repeated
 * listings from the same platform+merchant so Top 5 counts distinct stores.
 */
export function rankPriceHistoryOfferAnalyses(params: {
  offerAnalyses: readonly OfferDiscountAnalysis[];
  pointCountByOfferId: ReadonlyMap<string, number>;
  unavailableOfferIds: ReadonlySet<string>;
  demotedOfferIds?: ReadonlySet<string>;
}): OfferDiscountAnalysis[] {
  const {
    offerAnalyses,
    pointCountByOfferId,
    unavailableOfferIds,
    demotedOfferIds,
  } = params;
  const sorted = offerAnalyses
    .map((oa, idx) => {
      const inStock = !isOfferIdInUnavailableSet(
        oa.product_id,
        unavailableOfferIds
      );
      const isDemoted =
        demotedOfferIds != null &&
        isOfferIdInUnavailableSet(oa.product_id, demotedOfferIds);
      return {
        oa,
        idx,
        inStock,
        eligible: inStock && !isDemoted,
        pointCount: pointCountByOfferId.get(oa.product_id) ?? 0,
        price: normalizedFinitePositivePrice(oa.price_current),
      };
    })
    .sort((a, b) => {
      if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
      if (a.inStock !== b.inStock) return a.inStock ? -1 : 1;
      const aHasPoints = a.pointCount > 0;
      const bHasPoints = b.pointCount > 0;
      if (aHasPoints !== bHasPoints) return aHasPoints ? -1 : 1;
      if (a.price !== b.price) return a.price < b.price ? -1 : 1;
      if (b.pointCount !== a.pointCount) return b.pointCount - a.pointCount;
      return a.idx - b.idx;
    });

  const seenStores = new Set<string>();
  const deduped: OfferDiscountAnalysis[] = [];
  for (const entry of sorted) {
    const storeKey = normalizedMerchantAuditStoreKey(entry.oa);
    if (seenStores.has(storeKey)) continue;
    seenStores.add(storeKey);
    deduped.push(entry.oa);
  }
  return deduped;
}

export function buildPriceHistoryStoreMaps(params: {
  offerAnalyses: readonly OfferDiscountAnalysis[];
  rankedOfferAnalyses: readonly OfferDiscountAnalysis[];
}): {
  representativeIdByOfferId: Map<string, string>;
  storeColorByOfferId: Map<string, string>;
} {
  const { offerAnalyses, rankedOfferAnalyses } = params;
  const repByStoreKey = new Map<string, string>();
  const colorByStoreKey = new Map<string, string>();
  const representativeIdByOfferId = new Map<string, string>();
  const storeColorByOfferId = new Map<string, string>();

  rankedOfferAnalyses.forEach((oa, idx) => {
    const storeKey = normalizedMerchantAuditStoreKey(oa);
    const color =
      SERIES_COLORS[idx % SERIES_COLORS.length] ?? SERIES_COLORS[0]!;
    repByStoreKey.set(storeKey, oa.product_id);
    colorByStoreKey.set(storeKey, color);
    representativeIdByOfferId.set(oa.product_id, oa.product_id);
    storeColorByOfferId.set(oa.product_id, color);
  });

  for (const oa of offerAnalyses) {
    const storeKey = normalizedMerchantAuditStoreKey(oa);
    const repId = repByStoreKey.get(storeKey);
    const color = colorByStoreKey.get(storeKey);
    if (repId && !representativeIdByOfferId.has(oa.product_id)) {
      representativeIdByOfferId.set(oa.product_id, repId);
    }
    if (color && !storeColorByOfferId.has(oa.product_id)) {
      storeColorByOfferId.set(oa.product_id, color);
    }
  }

  return { representativeIdByOfferId, storeColorByOfferId };
}

export function isPriceHistoryMarketMode(selectedProductId: string): boolean {
  return (
    selectedProductId === PRICE_HISTORY_FILTER_ALL ||
    selectedProductId === PRICE_HISTORY_FILTER_TOP_5
  );
}

export function resolvePriceHistoryFilterState(params: {
  rankedOfferAnalyses: readonly OfferDiscountAnalysis[];
  selectedProductIdOverride: string | null;
  showOriginalLinesOverride: boolean | null;
  maxDefault?: number;
}): {
  hasMoreThanTopMerchants: boolean;
  defaultSelectedProductId: string;
  selectedProductId: string;
  isMarketMode: boolean;
  effectiveShowOriginalLines: boolean;
  topMerchantIds: Set<string>;
} {
  const {
    rankedOfferAnalyses,
    selectedProductIdOverride,
    showOriginalLinesOverride,
    maxDefault = PRICE_HISTORY_DEFAULT_TOP_MERCHANTS,
  } = params;
  const hasMoreThanTopMerchants = rankedOfferAnalyses.length > maxDefault;
  const defaultSelectedProductId = hasMoreThanTopMerchants
    ? PRICE_HISTORY_FILTER_TOP_5
    : PRICE_HISTORY_FILTER_ALL;
  const topMerchantIds = new Set(
    rankedOfferAnalyses.slice(0, maxDefault).map((oa) => oa.product_id)
  );
  const isValidOverride =
    selectedProductIdOverride === PRICE_HISTORY_FILTER_ALL ||
    (selectedProductIdOverride === PRICE_HISTORY_FILTER_TOP_5 &&
      hasMoreThanTopMerchants) ||
    (selectedProductIdOverride != null &&
      rankedOfferAnalyses.some(
        (oa) => oa.product_id === selectedProductIdOverride
      ));
  const selectedProductId = isValidOverride
    ? selectedProductIdOverride!
    : defaultSelectedProductId;
  const isMarketMode = isPriceHistoryMarketMode(selectedProductId);
  const effectiveShowOriginalLines =
    showOriginalLinesOverride ??
    (!isMarketMode || rankedOfferAnalyses.length === 1);
  return {
    hasMoreThanTopMerchants,
    defaultSelectedProductId,
    selectedProductId,
    isMarketMode,
    effectiveShowOriginalLines,
    topMerchantIds,
  };
}

export function getVisiblePriceHistoryMerchants(params: {
  rankedOfferAnalyses: readonly OfferDiscountAnalysis[];
  isExpanded: boolean;
  maxDefault?: number;
}): {
  hasMore: boolean;
  visibleMerchants: OfferDiscountAnalysis[];
  remainingCount: number;
} {
  const {
    rankedOfferAnalyses,
    isExpanded,
    maxDefault = PRICE_HISTORY_DEFAULT_TOP_MERCHANTS,
  } = params;
  const hasMore = rankedOfferAnalyses.length > maxDefault;
  if (!hasMore || isExpanded) {
    return {
      hasMore,
      visibleMerchants: [...rankedOfferAnalyses],
      remainingCount: hasMore ? rankedOfferAnalyses.length - maxDefault : 0,
    };
  }
  return {
    hasMore: true,
    visibleMerchants: rankedOfferAnalyses.slice(0, maxDefault),
    remainingCount: rankedOfferAnalyses.length - maxDefault,
  };
}

export function filterPriceHistoryPoints(params: {
  points: readonly PriceHistoryPoint[];
  selectedProductId: string;
  topMerchantIds: ReadonlySet<string>;
  timeRange: TimeRangeKey;
  latestTimestampMs: number;
  representativeIdByOfferId?: ReadonlyMap<string, string>;
  unavailableOfferIds?: ReadonlySet<string>;
  demotedOfferIds?: ReadonlySet<string>;
}): PriceHistoryPoint[] {
  const {
    points,
    selectedProductId,
    topMerchantIds,
    timeRange,
    latestTimestampMs,
    representativeIdByOfferId,
    unavailableOfferIds,
    demotedOfferIds,
  } = params;
  const resolveId = (productId: string) =>
    representativeIdByOfferId?.get(productId) ?? productId;
  let pts: PriceHistoryPoint[];
  if (selectedProductId === PRICE_HISTORY_FILTER_TOP_5) {
    pts = points.filter((p) => {
      if (!topMerchantIds.has(resolveId(p.product_id))) return false;
      if (topMerchantIds.has(p.product_id)) return true;
      if (
        unavailableOfferIds &&
        isOfferIdInUnavailableSet(p.product_id, unavailableOfferIds)
      ) {
        return false;
      }
      if (
        demotedOfferIds &&
        isOfferIdInUnavailableSet(p.product_id, demotedOfferIds)
      ) {
        return false;
      }
      return true;
    });
  } else if (selectedProductId !== PRICE_HISTORY_FILTER_ALL) {
    pts = points.filter((p) => p.product_id === selectedProductId);
  } else {
    pts = [...points];
  }
  if (timeRange !== 'all' && latestTimestampMs > 0) {
    const days = timeRange === '30d' ? 30 : 90;
    const cutoff = latestTimestampMs - days * 24 * 60 * 60 * 1000;
    const withinRange = pts.filter(
      (p) => new Date(p.recorded_at).getTime() >= cutoff
    );
    if (withinRange.length > 0) {
      pts = withinRange;
    }
  }
  return pts;
}

export function computePriceHistoryChartAllValues(
  points: readonly PriceHistoryPoint[],
  includeOriginalLines: boolean
): number[] {
  const allValues: number[] = [];
  for (const pt of points) {
    if (pt.price > 0 && pt.price <= MAX_VALID_VND_PRICE) {
      allValues.push(pt.price);
    }
    if (
      includeOriginalLines &&
      pt.price_original &&
      pt.price_original > pt.price &&
      pt.price_original <= MAX_VALID_VND_PRICE
    ) {
      allValues.push(pt.price_original);
    }
  }
  return allValues;
}

export function formatMerchantHistoricalRange(params: {
  minPrice: unknown;
  maxPrice: unknown;
  medianPrice?: unknown;
  currency?: string | null;
  locale?: string | null;
  categorySlug?: string | null;
}): string {
  const { minPrice, maxPrice, medianPrice, currency, locale, categorySlug } =
    params;
  const resolvedCurrency = resolveListingPriceCurrency({
    categorySlug,
    currency,
  });
  const toValidPrice = (raw: unknown): number | null => {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
      return null;
    }
    const sanitized = sanitizeCurrencyPriceValue(num, resolvedCurrency);
    return sanitized > 0 ? sanitized : null;
  };
  const fmt = (val: number) =>
    formatPriceHistoryVnd(val, locale, resolvedCurrency, categorySlug);

  const min = toValidPrice(minPrice);
  const max = toValidPrice(maxPrice);

  if (min != null && max != null) {
    const low = Math.min(min, max);
    const high = Math.max(min, max);
    const lowText = fmt(low);
    const highText = fmt(high);
    if (low === high || lowText === highText) {
      return lowText;
    }
    return `${lowText} - ${highText}`;
  }
  if (min != null) return fmt(min);
  if (max != null) return fmt(max);
  const median = toValidPrice(medianPrice);
  if (median != null) return fmt(median);
  return '-';
}

const PRICE_HISTORY_CONTROL_CHARS_RE = /\p{Cc}+/gu;

export function formatPriceHistoryVnd(
  price: unknown,
  locale?: string | null,
  currency?: string | null,
  categorySlug?: string | null
): string {
  const num = Number(price);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return '-';
  }
  const normalized = sanitizeCurrencyPriceValue(num, currency);
  if (normalized <= 0) return '-';
  return currency || categorySlug
    ? formatListingPrice(normalized, currency ?? 'VND', locale, {
        categorySlug,
      })
    : formatPriceVnd(normalized, locale);
}

export function formatCompactPriceHistoryVnd(
  price: unknown,
  locale?: string | null,
  currency?: string | null
): string {
  const isPct = normalizePriceCurrency(currency) === 'PCT';
  const num = Number(price);
  if (!Number.isFinite(num) || num < 0 || num > MAX_VALID_VND_PRICE) {
    return isPct ? formatPercent(0, locale) : '0';
  }
  if (num === 0) {
    return isPct ? formatPercent(0, locale) : '0';
  }
  if (isPct) {
    const pct = sanitizeCurrencyPriceValue(num, 'PCT');
    return formatPercent(pct, locale);
  }
  const rounded = Math.round(num);
  if (rounded >= 1_000_000) {
    const tr = rounded / 1_000_000;
    return `${formatDecimal(tr, locale, tr % 1 === 0 ? 0 : 1)}tr`;
  }
  if (rounded >= 1_000) {
    return `${Math.round(rounded / 1_000)}k`;
  }
  return `${rounded}`;
}

export function computePriceHistoryChartYBounds(
  values: readonly number[],
  currency?: string | null
): { minY: number; maxY: number; yRange: number } {
  const rawMin = Math.min(...values);
  const rawMax = Math.max(...values);
  if (normalizePriceCurrency(currency) === 'PCT') {
    const span = Math.max(rawMax - rawMin, rawMin * 0.08, 0.2);
    const step =
      span <= 0.4
        ? 0.05
        : span <= 1
          ? 0.1
          : span <= 2.5
            ? 0.25
            : span <= 5
              ? 0.5
              : 1;
    const roundPct = (v: number) => Math.round(v * 100) / 100;
    const minY = roundPct(
      Math.max(0, Math.floor((rawMin - span * 0.15) / step) * step)
    );
    let maxY = roundPct(Math.ceil((rawMax + span * 0.15) / step) * step);
    if (maxY <= minY) {
      maxY = roundPct(minY + step);
    }
    return { minY, maxY, yRange: roundPct(Math.max(maxY - minY, 0.01)) };
  }
  const span = Math.max(rawMax - rawMin, rawMin * 0.08, 500_000);
  const minY = Math.max(
    0,
    Math.floor((rawMin - span * 0.15) / 100_000) * 100_000
  );
  const maxY = Math.ceil((rawMax + span * 0.15) / 100_000) * 100_000;
  return { minY, maxY, yRange: Math.max(maxY - minY, 1) };
}

export function sanitizePriceHistoryCount(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(10_000_000, Math.round(num));
}

export function sanitizePriceHistoryMarkdownCell(
  value: unknown,
  fallback = '-',
  locale?: string | null
): string {
  if (typeof value !== 'string') return fallback;
  const cleaned = collapseWhitespace(
    value.replace(PRICE_HISTORY_CONTROL_CHARS_RE, ' ').replace(/\|/g, '-'),
    locale
  )
    .trim()
    .slice(0, 160);
  return cleaned || fallback;
}

type PriceHistoryMarkdownKey =
  | 'priceHistoryMdHeading'
  | 'priceHistoryMdCurrentLowest'
  | 'priceHistoryMdAllTimeLowest'
  | 'priceHistoryMdFakeAlerts'
  | 'priceHistoryMdGenuineDeals'
  | 'priceHistoryMdPriceSignal'
  | 'priceHistoryMdColMerchant'
  | 'priceHistoryMdColPlatform'
  | 'priceHistoryMdColCurrentPrice'
  | 'priceHistoryMdColOriginalPrice'
  | 'priceHistoryMdColMedian90d'
  | 'priceHistoryMdColLow90d'
  | 'priceHistoryMdColVerdict';

export type PriceHistoryMarkdownTranslator = (
  key: PriceHistoryMarkdownKey,
  values?: Record<string, string | number>
) => string;

const FALLBACK_PRICE_HISTORY_MD_COPY: Record<
  'vi' | 'en',
  Record<PriceHistoryMarkdownKey, string>
> = {
  vi: {
    priceHistoryMdHeading:
      '### 📈 Lịch sử giá và kiểm tra giảm giá ảo trên Rate: {name}',
    priceHistoryMdCurrentLowest: 'Giá thấp nhất hiện tại',
    priceHistoryMdAllTimeLowest: 'Giá thấp nhất từng ghi nhận',
    priceHistoryMdFakeAlerts: 'Cảnh báo giảm giá ảo',
    priceHistoryMdGenuineDeals: 'Giá tốt thật',
    priceHistoryMdPriceSignal: 'Tín hiệu giá',
    priceHistoryMdColMerchant: 'Gian hàng',
    priceHistoryMdColPlatform: 'Sàn',
    priceHistoryMdColCurrentPrice: 'Giá hiện tại (VND)',
    priceHistoryMdColOriginalPrice: 'Giá gốc (VND)',
    priceHistoryMdColMedian90d: 'Trung vị 90 ngày (VND)',
    priceHistoryMdColLow90d: 'Thấp nhất 90 ngày (VND)',
    priceHistoryMdColVerdict: 'Kết luận giá',
  },
  en: {
    priceHistoryMdHeading:
      '### 📈 Rate price history and fake-sale check: {name}',
    priceHistoryMdCurrentLowest: 'Current lowest price',
    priceHistoryMdAllTimeLowest: 'Lowest price recorded',
    priceHistoryMdFakeAlerts: 'Fake-sale warnings',
    priceHistoryMdGenuineDeals: 'Genuine deals',
    priceHistoryMdPriceSignal: 'Price signal',
    priceHistoryMdColMerchant: 'Merchant',
    priceHistoryMdColPlatform: 'Platform',
    priceHistoryMdColCurrentPrice: 'Current price (VND)',
    priceHistoryMdColOriginalPrice: 'Original price (VND)',
    priceHistoryMdColMedian90d: '90d median (VND)',
    priceHistoryMdColLow90d: '90d low (VND)',
    priceHistoryMdColVerdict: 'Price verdict',
  },
};

function defaultPriceHistoryMarkdownTranslator(
  locale?: string | null
): PriceHistoryMarkdownTranslator {
  const dict = FALLBACK_PRICE_HISTORY_MD_COPY[toFormatLocale(locale)];
  return (key, values) => {
    const template = dict[key];
    if (!values) return template;
    return template.replace(/\{(\w+)\}/g, (_, name: string) =>
      name in values ? String(values[name]) : ''
    );
  };
}

export function formatPriceHistoryPriceHeader(
  label: string,
  currency: 'VND' | 'PCT'
): string {
  return currency === 'PCT'
    ? label.replace(/(?<!\s)\s*\(VND\)$/i, ' (%)')
    : label;
}

export function buildPriceHistoryMarkdown(params: {
  productName: string;
  currency?: string | null;
  categorySlug?: string | null;
  history: MasterProductPriceHistorySummary;
  offerAnalyses: readonly OfferDiscountAnalysis[];
  radarSignal?: RadarSignal | null;
  t?: PriceHistoryMarkdownTranslator;
  tVerdict: VerdictTranslator;
  locale: string;
}): string {
  const {
    productName,
    currency,
    categorySlug,
    history,
    offerAnalyses,
    radarSignal,
    tVerdict,
    locale,
  } = params;
  const resolvedCur = resolveListingPriceCurrency({
    categorySlug,
    currency: currency ?? history.points?.[0]?.currency,
  });
  const fmtPrice = (val: unknown, loc?: string | null) =>
    formatPriceHistoryVnd(val, loc, resolvedCur, categorySlug);
  const tr = params.t ?? defaultPriceHistoryMarkdownTranslator(locale);
  const fmtPriceCol = (key: PriceHistoryMarkdownKey) => {
    const label = sanitizePriceHistoryMarkdownCell(tr(key), '-', locale);
    return formatPriceHistoryPriceHeader(label, resolvedCur);
  };
  const headers = [
    sanitizePriceHistoryMarkdownCell(
      tr('priceHistoryMdColMerchant'),
      '-',
      locale
    ),
    sanitizePriceHistoryMarkdownCell(
      tr('priceHistoryMdColPlatform'),
      '-',
      locale
    ),
    fmtPriceCol('priceHistoryMdColCurrentPrice'),
    fmtPriceCol('priceHistoryMdColOriginalPrice'),
    fmtPriceCol('priceHistoryMdColMedian90d'),
    fmtPriceCol('priceHistoryMdColLow90d'),
    sanitizePriceHistoryMarkdownCell(
      tr('priceHistoryMdColVerdict'),
      '-',
      locale
    ),
  ];
  const sep = headers.map(() => '---');
  const safeFakeCount = sanitizePriceHistoryCount(history.fakeDiscountCount);
  const safeGenuineCount = sanitizePriceHistoryCount(history.genuineDealCount);
  const rows = offerAnalyses.map((oa) => [
    sanitizePriceHistoryMarkdownCell(oa.merchant_name, '-', locale),
    sanitizePriceHistoryMarkdownCell(oa.platform, '-', locale).toUpperCase(),
    fmtPrice(oa.price_current, locale),
    fmtPrice(oa.price_original, locale),
    fmtPrice(oa.historical_median_price, locale),
    fmtPrice(oa.historical_min_price, locale),
    sanitizePriceHistoryMarkdownCell(
      discountVerdictCopy(tVerdict, oa, locale).label,
      '-',
      locale
    ),
  ]);
  return [
    tr('priceHistoryMdHeading', {
      name: sanitizePriceHistoryMarkdownCell(productName, '-', locale),
    }),
    `- **${tr('priceHistoryMdCurrentLowest')}**: ${fmtPrice(history.currentMinPrice, locale)}`,
    `- **${tr('priceHistoryMdAllTimeLowest')}**: ${fmtPrice(history.lowestEverPrice, locale)}`,
    `- **${tr('priceHistoryMdFakeAlerts')}**: ${formatNumber(safeFakeCount, locale)} | **${tr('priceHistoryMdGenuineDeals')}**: ${formatNumber(safeGenuineCount, locale)}`,
    ...(radarSignal
      ? [
          `- **${tr('priceHistoryMdPriceSignal')}**: ${radarMarkdownCell(radarSignal, locale)}`,
        ]
      : []),
    '',
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

function formatDateShort(locale: string, iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return formatDate(d, locale, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Ho_Chi_Minh',
  });
}

const PRICE_HISTORY_MERCHANT_SUFFIX_RES: readonly RegExp[] = [
  /\s*(?:\(\s*)?(?:[-|,:•]\s*)?đại\s+lý\s+ủy\s+quyền\s+chính\s+hãng(?:\s+(?:aar|apr|asp|vn))?(?:\s*\))?\s*$/iu,
  /\s*(?:\(\s*)?(?:[-|,:•]\s*)?hệ\s+thống\s+ủy\s+quyền\s+chính\s+hãng(?:\s+(?:aar|apr|asp|vn))?(?:\s*\))?\s*$/iu,
  /\s*(?:\(\s*)?(?:[-|,:•]\s*)?hệ\s+thống\s+bán\s+lẻ\s+kỹ\s+thuật\s+số(?:\s*\))?\s*$/iu,
  /\s*(?:\(\s*)?(?:[-|,:•]\s*)?hệ\s+thống\s+bán\s+lẻ(?:\s+chính\s+hãng)?(?:\s*\))?\s*$/iu,
  /\s*(?:\(\s*)?(?:[-|,:•]\s*)?đại\s+lý\s+ủy\s+quyền(?:\s+(?:aar|apr|asp|vn))?(?:\s*\))?\s*$/iu,
  /\s*(?:\(\s*)?(?:[-|,:•]\s*)?ủy\s+quyền\s+chính\s+hãng(?:\s+(?:aar|apr|asp|vn))?(?:\s*\))?\s*$/iu,
  /\s*(?:\(\s*)?(?:[-|,:•]\s*)?chính\s+hãng(?:\s*\))?\s*$/iu,
];

function normalizeMerchantNameForCompare(name: string): string {
  return collapseWhitespace(name).normalize('NFC');
}

/**
 * Strips verbose Vietnamese retail legal/tagline suffixes from merchant names
 * for compact price-history chips and badges while keeping short or
 * international store names intact.
 */
export function shortenPriceHistoryMerchantName(name: string): string {
  if (typeof name !== 'string') return '';
  const original = normalizeMerchantNameForCompare(name);
  if (!original) return '';
  let current = original;
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (const re of PRICE_HISTORY_MERCHANT_SUFFIX_RES) {
      const stripped = current
        .replace(re, '')
        .replace(/^[\s\-|,:•]+|[\s\-|,:•]+$/gu, '')
        .trim();
      if (stripped.length >= 2 && stripped !== current) {
        current = stripped;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return current;
}

export default function PriceHistorySection({
  productName,
  categorySlug,
  currency,
  history,
  offers,
}: PriceHistorySectionProps) {
  const t = useTranslations('productDetail');
  const tVerdict = useTranslations('priceVerdict');
  const locale = useLocale();
  const firstOfferCurrency = Array.isArray(offers)
    ? offers.find(
        (
          off
        ): off is OmnibusReferenceOfferInput & { currency?: string | null } =>
          Boolean(off && typeof off === 'object') &&
          typeof (off as { currency?: unknown }).currency === 'string'
      )?.currency
    : undefined;
  const firstPointCurrency = Array.isArray(history?.points)
    ? history.points.find(
        (pt) =>
          Boolean(pt && typeof pt === 'object') &&
          typeof pt.currency === 'string'
      )?.currency
    : undefined;
  const sectionCurrency = resolveListingPriceCurrency({
    categorySlug,
    currency: currency ?? firstOfferCurrency ?? firstPointCurrency,
  });
  const formatVnd = (p: unknown, loc?: string | null) =>
    formatPriceHistoryVnd(p, loc, sectionCurrency, categorySlug);
  const formatCompactVnd = (p: unknown, loc?: string | null) =>
    formatCompactPriceHistoryVnd(p, loc, sectionCurrency);
  const storeFilterLabelId = useId();
  const auditHeadingId = useId();
  const [selectedProductIdOverride, setSelectedProductIdOverride] = useState<
    string | null
  >(null);
  const [isMerchantBarExpanded, setIsMerchantBarExpanded] =
    useState<boolean>(false);
  const [showOriginalLinesOverride, setShowOriginalLinesOverride] = useState<
    boolean | null
  >(null);
  const [timeRange, setTimeRange] = useState<TimeRangeKey>('all');
  const [activePointIndex, setActivePointIndex] = useState<number | null>(null);
  const [prevDatasetKey, setPrevDatasetKey] = useState<
    MasterProductPriceHistorySummary['byOffer']
  >(history.byOffer);
  if (prevDatasetKey !== history.byOffer) {
    setPrevDatasetKey(history.byOffer);
    setSelectedProductIdOverride(null);
    setIsMerchantBarExpanded(false);
    setShowOriginalLinesOverride(null);
    setActivePointIndex(null);
  }

  const offerAnalyses = useMemo<OfferDiscountAnalysis[]>(
    () => Object.values(history.byOffer),
    [history.byOffer]
  );

  const deduplicatedMerchantOffers = useMemo<OfferDiscountAnalysis[]>(
    () => deduplicateMerchantOfferAnalyses(offerAnalyses),
    [offerAnalyses]
  );

  const hasNotableVerdict = useMemo<boolean>(
    () => hasNotableMerchantAuditVerdict(deduplicatedMerchantOffers),
    [deduplicatedMerchantOffers]
  );

  const auditSummaryCounts = useMemo(() => {
    let fakeCount = 0;
    let suspiciousCount = 0;
    let dealCount = 0;
    for (const oa of deduplicatedMerchantOffers) {
      const norm =
        typeof oa.verdict === 'string' ? oa.verdict.trim().toLowerCase() : '';
      if (FAKE_MERCHANT_VERDICTS.has(norm)) fakeCount += 1;
      else if (norm === 'suspicious_discount') suspiciousCount += 1;
      else if (DEAL_MERCHANT_VERDICTS.has(norm)) dealCount += 1;
    }
    return { fakeCount, suspiciousCount, dealCount };
  }, [deduplicatedMerchantOffers]);

  const [isAuditOpen, setIsAuditOpen] = useState<boolean>(hasNotableVerdict);
  const [prevAuditKey, setPrevAuditKey] = useState<{
    byOffer: MasterProductPriceHistorySummary['byOffer'];
    hasNotableVerdict: boolean;
  }>({
    byOffer: history.byOffer,
    hasNotableVerdict,
  });
  if (
    prevAuditKey.byOffer !== history.byOffer ||
    prevAuditKey.hasNotableVerdict !== hasNotableVerdict
  ) {
    setPrevAuditKey({ byOffer: history.byOffer, hasNotableVerdict });
    setIsAuditOpen(hasNotableVerdict);
  }

  // Filter history.points once to valid positive prices and parseable timestamps
  const validPoints = useMemo<PriceHistoryPoint[]>(() => {
    return history.points.filter((pt) => {
      const price = Number(pt.price);
      if (
        !Number.isFinite(price) ||
        price <= 0 ||
        price > MAX_VALID_VND_PRICE
      ) {
        return false;
      }
      const ms = new Date(pt.recorded_at).getTime();
      return Number.isFinite(ms) && ms > 0;
    });
  }, [history.points]);

  const pointCountByOfferId = useMemo<Map<string, number>>(() => {
    const counts = new Map<string, number>();
    for (const pt of validPoints) {
      counts.set(pt.product_id, (counts.get(pt.product_id) ?? 0) + 1);
    }
    return counts;
  }, [validPoints]);

  const safeCurrentMinPrice = useMemo<number | null>(() => {
    const raw = Number(history.currentMinPrice);
    if (!Number.isFinite(raw) || raw <= 0 || raw > MAX_VALID_VND_PRICE) {
      return null;
    }
    const normalized = sanitizeCurrencyPriceValue(raw, sectionCurrency);
    return normalized > 0 ? normalized : null;
  }, [history.currentMinPrice, sectionCurrency]);

  const safeOffersInput = useMemo<OmnibusReferenceOfferInput[]>(
    () =>
      Array.isArray(offers)
        ? offers.filter((off): off is OmnibusReferenceOfferInput =>
            Boolean(off && typeof off === 'object' && !Array.isArray(off))
          )
        : [],
    [offers]
  );

  // Identify unavailable (sold-out / discontinued) offers from explicit `offers`,
  // explicit `availability` on `offerAnalyses`, or fallback heuristics when
  // availability is unknown (prices strictly below the verified in-stock minimum,
  // DOS/Rate#1141, or `rate-api`'s unavailable `normal_price` suppression).
  const unavailableOfferIds = useMemo<Set<string>>(() => {
    const ids = new Set<string>();
    const addId = (rawId: string | null | undefined) => {
      if (typeof rawId !== 'string') return;
      const trimmed = rawId.trim();
      if (!trimmed) return;
      ids.add(rawId);
      ids.add(trimmed);
      const canon = normalizeOfferId(trimmed);
      if (canon) ids.add(canon);
    };

    const setAvailInMap = (
      map: Map<string, OfferAvailability>,
      rawId: string | null | undefined,
      avail: OfferAvailability
    ) => {
      if (typeof rawId !== 'string') return;
      const trimmed = rawId.trim();
      if (!trimmed) return;
      const canon = normalizeOfferId(trimmed);
      for (const key of [rawId, trimmed, canon]) {
        if (!key) continue;
        const prev = map.get(key);
        if (!prev || isOfferUnavailable({ availability: avail })) {
          map.set(key, avail);
        }
      }
    };

    const explicitAvailFromAnalyses = new Map<string, OfferAvailability>();
    for (const oa of offerAnalyses) {
      const avail = toOfferAvailability(oa.availability);
      if (avail) {
        setAvailInMap(explicitAvailFromAnalyses, oa.product_id, avail);
      }
    }

    const explicitAvailFromOffers = new Map<string, OfferAvailability>();
    for (const off of safeOffersInput) {
      const rawId =
        typeof off.id === 'string' && off.id.trim()
          ? off.id
          : typeof off.product_id === 'string' && off.product_id.trim()
            ? off.product_id
            : null;
      const avail = toOfferAvailability(off.availability);
      if (avail) {
        setAvailInMap(explicitAvailFromOffers, rawId, avail);
        if (isOfferUnavailable({ availability: avail })) {
          addId(rawId);
        }
        continue;
      }
      if (!rawId) continue;
      const trimmed = rawId.trim();
      const canon = normalizeOfferId(trimmed);
      const oaAvail =
        explicitAvailFromAnalyses.get(rawId) ??
        explicitAvailFromAnalyses.get(trimmed) ??
        (canon ? explicitAvailFromAnalyses.get(canon) : undefined);
      if (oaAvail) {
        if (isOfferUnavailable({ availability: oaAvail })) {
          addId(rawId);
        }
        continue;
      }
      const p = Number(off.price_current);
      if (
        safeCurrentMinPrice != null &&
        Number.isFinite(p) &&
        p > 0 &&
        sanitizeCurrencyPriceValue(p, sectionCurrency) < safeCurrentMinPrice
      ) {
        addId(rawId);
      }
    }

    for (const oa of offerAnalyses) {
      const canonOaId = normalizeOfferId(oa.product_id);
      const explicitAvail =
        explicitAvailFromOffers.get(oa.product_id) ??
        explicitAvailFromOffers.get(oa.product_id.trim()) ??
        (canonOaId ? explicitAvailFromOffers.get(canonOaId) : undefined) ??
        toOfferAvailability(oa.availability);
      if (explicitAvail) {
        if (isOfferUnavailable({ availability: explicitAvail })) {
          addId(oa.product_id);
        }
        continue;
      }

      const p = Number(oa.price_current);
      if (
        safeCurrentMinPrice != null &&
        Number.isFinite(p) &&
        p > 0 &&
        sanitizeCurrencyPriceValue(p, sectionCurrency) < safeCurrentMinPrice
      ) {
        addId(oa.product_id);
        continue;
      }
      // In rate-api.ts, an offer with real_discount_vs_median_pct >= 3 (or at
      // multi-point historical min below max) that is neither fake nor
      // suspicious is assigned `normal_price` ONLY when `offerUnavailable` is true.
      const claimsDiscount =
        oa.price_original != null && oa.claimed_discount_pct >= 5;
      const wouldBeFakeOrSuspicious =
        claimsDiscount &&
        oa.claimed_discount_pct - oa.real_discount_vs_median_pct >= 6;
      const qualifiesForGenuine =
        oa.real_discount_vs_median_pct >= 3 ||
        (!claimsDiscount &&
          oa.observation_count >= 2 &&
          oa.price_current <= oa.historical_min_price &&
          oa.historical_min_price < oa.historical_max_price) ||
        (claimsDiscount && oa.price_current <= oa.historical_min_price);
      if (
        oa.verdict === 'normal_price' &&
        !wouldBeFakeOrSuspicious &&
        qualifiesForGenuine
      ) {
        addId(oa.product_id);
      }
    }
    return ids;
  }, [offerAnalyses, safeCurrentMinPrice, safeOffersInput, sectionCurrency]);

  const isUnavailId = useCallback(
    (id: string) => isOfferIdInUnavailableSet(id, unavailableOfferIds),
    [unavailableOfferIds]
  );

  // Demote offers explicitly marked implausiblyLow or priced strictly below
  // the verified in-stock market minimum (even when availability is 'in_stock')
  // so stale/used/bait listings cannot crowd out real Top 5 stores (#6973).
  const demotedOfferIds = useMemo<Set<string>>(() => {
    const ids = new Set<string>();
    const addId = (rawId: string | null | undefined) => {
      if (typeof rawId !== 'string') return;
      const trimmed = rawId.trim();
      if (!trimmed) return;
      ids.add(rawId);
      ids.add(trimmed);
      const canon = normalizeOfferId(trimmed);
      if (canon) ids.add(canon);
    };
    for (const off of safeOffersInput) {
      const rawId =
        typeof off.id === 'string' && off.id.trim()
          ? off.id
          : typeof off.product_id === 'string' && off.product_id.trim()
            ? off.product_id
            : null;
      if (!rawId) continue;
      if (off.implausiblyLow === true) {
        addId(rawId);
        continue;
      }
      const p = Number(off.price_current);
      if (
        safeCurrentMinPrice != null &&
        Number.isFinite(p) &&
        p > 0 &&
        sanitizeCurrencyPriceValue(p, sectionCurrency) < safeCurrentMinPrice
      ) {
        addId(rawId);
      }
    }
    for (const oa of offerAnalyses) {
      const p = Number(oa.price_current);
      if (
        safeCurrentMinPrice != null &&
        Number.isFinite(p) &&
        p > 0 &&
        sanitizeCurrencyPriceValue(p, sectionCurrency) < safeCurrentMinPrice
      ) {
        addId(oa.product_id);
      }
    }
    return ids;
  }, [offerAnalyses, safeCurrentMinPrice, safeOffersInput, sectionCurrency]);

  const rankedOfferAnalyses = useMemo<OfferDiscountAnalysis[]>(
    () =>
      rankPriceHistoryOfferAnalyses({
        offerAnalyses,
        pointCountByOfferId,
        unavailableOfferIds,
        demotedOfferIds,
      }),
    [offerAnalyses, pointCountByOfferId, unavailableOfferIds, demotedOfferIds]
  );

  const { representativeIdByOfferId, storeColorByOfferId: merchantColorById } =
    useMemo(
      () =>
        buildPriceHistoryStoreMaps({
          offerAnalyses,
          rankedOfferAnalyses,
        }),
      [offerAnalyses, rankedOfferAnalyses]
    );

  const {
    hasMoreThanTopMerchants,
    selectedProductId,
    isMarketMode,
    effectiveShowOriginalLines,
    topMerchantIds,
  } = useMemo(
    () =>
      resolvePriceHistoryFilterState({
        rankedOfferAnalyses,
        selectedProductIdOverride,
        showOriginalLinesOverride,
      }),
    [rankedOfferAnalyses, selectedProductIdOverride, showOriginalLinesOverride]
  );

  const { visibleMerchants, remainingCount: remainingMerchantCount } = useMemo(
    () =>
      getVisiblePriceHistoryMerchants({
        rankedOfferAnalyses,
        isExpanded: isMerchantBarExpanded,
      }),
    [rankedOfferAnalyses, isMerchantBarExpanded]
  );

  const selectProductFilter = useCallback(
    (nextId: string) => {
      const nextIsMarketMode = isPriceHistoryMarketMode(nextId);
      if (nextIsMarketMode !== isMarketMode) {
        setShowOriginalLinesOverride(null);
      }
      setSelectedProductIdOverride(nextId);
      setActivePointIndex(null);
    },
    [isMarketMode]
  );

  // Reference anchor timestamp = latest observation in dataset (deterministic for SSR/Client)
  const latestTimestampMs = useMemo(() => {
    if (validPoints.length === 0) return 0;
    let maxMs = 0;
    for (const pt of validPoints) {
      const ms = new Date(pt.recorded_at).getTime();
      if (ms > maxMs) maxMs = ms;
    }
    return maxMs;
  }, [validPoints]);

  const filteredPoints = useMemo<PriceHistoryPoint[]>(
    () =>
      filterPriceHistoryPoints({
        points: validPoints,
        selectedProductId,
        topMerchantIds,
        timeRange,
        latestTimestampMs,
        representativeIdByOfferId,
        unavailableOfferIds,
        demotedOfferIds,
      }),
    [
      validPoints,
      selectedProductId,
      topMerchantIds,
      timeRange,
      latestTimestampMs,
      representativeIdByOfferId,
      unavailableOfferIds,
      demotedOfferIds,
    ]
  );

  // Axis labels are sized in viewBox units; scale them so they render at 13px
  // (the text floor) whatever width the chart is drawn at.
  // A callback ref re-attaches the observer whenever the SVG remounts (it is
  // unmounted while the selected offer has no points).
  const [labelUnits, setLabelUnits] = useState(
    PRICE_HISTORY_DEFAULT_LABEL_UNITS
  );
  const labelUnitsRef = useRef<number>(PRICE_HISTORY_DEFAULT_LABEL_UNITS);
  const chartMountedRef = useRef<boolean>(true);
  const chartObserver = useRef<PriceHistoryResizeObserverLike | null>(null);
  const chartObserverCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      chartMountedRef.current = false;
      const prevCleanup = chartObserverCleanupRef.current;
      chartObserverCleanupRef.current = null;
      if (prevCleanup) {
        try {
          prevCleanup();
        } catch {
          // Ignore observer cleanup errors
        }
      }
      disconnectPriceHistoryChartObserver(chartObserver);
    };
  }, []);

  const chartRef = useCallback((el: SVGSVGElement | null) => {
    const prevCleanup = chartObserverCleanupRef.current;
    chartObserverCleanupRef.current = null;
    if (prevCleanup) {
      try {
        prevCleanup();
      } catch {
        // Ignore observer cleanup errors
      }
    }
    disconnectPriceHistoryChartObserver(chartObserver);
    if (!el) {
      chartMountedRef.current = false;
      return;
    }
    chartMountedRef.current = true;
    chartObserverCleanupRef.current = attachPriceHistoryChartResizeObserver(
      el,
      {
        observerRef: chartObserver,
        mountedRef: chartMountedRef,
        lastUnitsRef: labelUnitsRef,
        setLabelUnits: (nextUnits) => {
          setLabelUnits((prev) => (prev === nextUnits ? prev : nextUnits));
        },
      }
    );
  }, []);

  // SVG Chart dimensions & coordinate mapping
  const chartGeometry = useMemo(() => {
    const width = 820;
    const height = 280;
    // Room for the y labels and x labels grows with their size
    const padLeft = Math.round(30 + 3.3 * labelUnits);
    const padRight = 28;
    const padTop = 26;
    const padBottom = Math.round(16 + 2 * labelUnits);
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    if (filteredPoints.length === 0) {
      return null;
    }

    const allValues = computePriceHistoryChartAllValues(
      filteredPoints,
      effectiveShowOriginalLines
    );

    if (allValues.length === 0) {
      return null;
    }

    const { minY, maxY, yRange } = computePriceHistoryChartYBounds(
      allValues,
      sectionCurrency
    );

    const times = filteredPoints.map((p) => new Date(p.recorded_at).getTime());
    const minT = Math.min(...times);
    const maxT = Math.max(...times);
    const tRange = maxT - minT;
    const isSingleMoment = tRange < 60_000;

    const getX = (index: number, total: number, tMs: number) => {
      if (total <= 1) return padLeft + plotW / 2;
      if (isSingleMoment) {
        const bandW = Math.min(plotW * 0.6, total * 90);
        const startX = padLeft + (plotW - bandW) / 2;
        return startX + (index / (total - 1)) * bandW;
      }
      return padLeft + ((tMs - minT) / tRange) * plotW;
    };

    const getY = (val: number) => {
      return padTop + plotH - ((val - minY) / yRange) * plotH;
    };

    const mapped = filteredPoints.map((pt, idx) => {
      const tMs = new Date(pt.recorded_at).getTime();
      const x = getX(idx, filteredPoints.length, tMs);
      const yPrice = getY(pt.price);
      const yOriginal =
        pt.price_original &&
        pt.price_original > pt.price &&
        pt.price_original <= MAX_VALID_VND_PRICE
          ? getY(pt.price_original)
          : null;
      return {
        pt,
        idx,
        x,
        yPrice,
        yOriginal,
      };
    });

    // Group by product_id to draw separate lines per merchant offer
    const seriesMap = new Map<
      string,
      {
        productId: string;
        merchantName: string;
        color: string;
        nodes: typeof mapped;
      }
    >();

    rankedOfferAnalyses.forEach((oa) => {
      seriesMap.set(oa.product_id, {
        productId: oa.product_id,
        merchantName: oa.merchant_name,
        color: merchantColorById.get(oa.product_id) ?? SERIES_COLORS[0]!,
        nodes: [],
      });
    });

    for (const node of mapped) {
      const existing = seriesMap.get(node.pt.product_id);
      if (existing) {
        existing.nodes.push(node);
      } else {
        seriesMap.set(node.pt.product_id, {
          productId: node.pt.product_id,
          merchantName: node.pt.merchant_name,
          color: merchantColorById.get(node.pt.product_id) ?? SERIES_COLORS[0]!,
          nodes: [node],
        });
      }
    }

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
      const rawValue = minY + ratio * yRange;
      const value =
        sectionCurrency === 'PCT' ? Math.round(rawValue * 100) / 100 : rawValue;
      return {
        value,
        y: getY(rawValue),
      };
    });

    const lowestEverY =
      history.lowestEverPrice &&
      history.lowestEverPrice >= minY &&
      history.lowestEverPrice <= maxY
        ? getY(history.lowestEverPrice)
        : null;

    return {
      width,
      height,
      padLeft,
      padRight,
      padTop,
      padBottom,
      plotW,
      plotH,
      isSingleMoment,
      mapped,
      series: Array.from(seriesMap.values()).filter((s) => s.nodes.length > 0),
      yTicks,
      lowestEverY,
    };
  }, [
    filteredPoints,
    rankedOfferAnalyses,
    merchantColorById,
    history.lowestEverPrice,
    labelUnits,
    sectionCurrency,
    effectiveShowOriginalLines,
  ]);

  const hasAuditEvidence = validPoints.length > 0 || offerAnalyses.length > 0;

  const minValidPriceVnd = useMemo(
    () =>
      minimumListingPriceVnd([productName], {
        categorySlug,
        currency: sectionCurrency,
      }),
    [productName, categorySlug, sectionCurrency]
  );

  const effectiveReferenceOffers = useMemo<OmnibusReferenceOfferInput[]>(() => {
    if (safeOffersInput.length > 0) {
      return safeOffersInput.map((off) => {
        const rawId =
          typeof off.id === 'string' && off.id.trim()
            ? off.id
            : typeof off.product_id === 'string' && off.product_id.trim()
              ? off.product_id
              : undefined;
        const explicit = toOfferAvailability(off.availability);
        const explicitUnavailable =
          explicit != null && isOfferUnavailable({ availability: explicit });
        const unavailable =
          explicitUnavailable || Boolean(rawId && isUnavailId(rawId));
        return {
          id: rawId,
          price_current: off.price_current,
          availability: unavailable
            ? explicitUnavailable
              ? explicit
              : ('out_of_stock' as const)
            : ('in_stock' as const),
          implausiblyLow: off.implausiblyLow,
        };
      });
    }
    return offerAnalyses.map((oa) => {
      const explicit = toOfferAvailability(oa.availability);
      const explicitUnavailable =
        explicit != null && isOfferUnavailable({ availability: explicit });
      const unavailable = explicitUnavailable || isUnavailId(oa.product_id);
      return {
        id: oa.product_id,
        price_current: oa.price_current,
        availability: unavailable
          ? explicitUnavailable
            ? explicit
            : ('out_of_stock' as const)
          : ('in_stock' as const),
      };
    });
  }, [isUnavailId, offerAnalyses, safeOffersInput]);

  const allKnownOffersUnavailable = useMemo<boolean>(() => {
    if (effectiveReferenceOffers.length === 0) return false;
    const inStockSized: { id: string; price_current: number }[] = [];
    effectiveReferenceOffers.forEach((off, idx) => {
      if (isOfferUnavailable(off) || off.implausiblyLow === true) return;
      const price = sanitizeOmnibusPriceVnd(
        off.price_current,
        minValidPriceVnd,
        sectionCurrency
      );
      if (price == null) return;
      inStockSized.push({
        id:
          typeof off.id === 'string' && off.id.trim()
            ? off.id.trim()
            : `__idx_${idx}`,
        price_current: price,
      });
    });
    return plausibleOffers(inStockSized).length === 0;
  }, [effectiveReferenceOffers, minValidPriceVnd, sectionCurrency]);

  // Historical anchor uses the exact same evidence-eligibility rules as the
  // Omnibus evaluator so rows below `minValidPriceVnd`, `live_listing` rows,
  // bait listings, and unavailable offers never advance the anchor (#1863).
  const omnibusAnchorMs = useMemo<number | null>(
    () =>
      resolveOmnibusReferenceAnchorMs({
        points: validPoints,
        referenceOffers: effectiveReferenceOffers,
        unavailableOfferIds,
        minValidPriceVnd,
        currency: sectionCurrency,
      }),
    [
      effectiveReferenceOffers,
      minValidPriceVnd,
      sectionCurrency,
      unavailableOfferIds,
      validPoints,
    ]
  );

  const omnibusSharedOpts = useMemo(
    () => ({
      referenceOffers: effectiveReferenceOffers,
      unavailableOfferIds,
      minValidPriceVnd,
      currency: sectionCurrency,
      referenceTimestampMs: omnibusAnchorMs,
    }),
    [
      effectiveReferenceOffers,
      minValidPriceVnd,
      omnibusAnchorMs,
      sectionCurrency,
      unavailableOfferIds,
    ]
  );

  const omnibusByOffer = useMemo<Map<string, OmnibusPriceAuditResult>>(() => {
    const map = new Map<string, OmnibusPriceAuditResult>();
    if (
      validPoints.length === 0 ||
      offerAnalyses.length === 0 ||
      safeCurrentMinPrice == null
    ) {
      return map;
    }
    const pointsByOfferId = new Map<string, PriceHistoryPoint[]>();
    for (const pt of validPoints) {
      if (pt.source === 'live_listing') continue;
      const list = pointsByOfferId.get(pt.product_id);
      if (list) list.push(pt);
      else pointsByOfferId.set(pt.product_id, [pt]);
    }
    for (const oa of offerAnalyses) {
      if (isUnavailId(oa.product_id)) continue;
      const pts = pointsByOfferId.get(oa.product_id);
      if (!pts) continue;
      map.set(
        oa.product_id,
        evaluateOmnibusPriceAudit({
          ...omnibusSharedOpts,
          points: pts,
          currentPriceVnd: oa.price_current,
          claimedOriginalPriceVnd: oa.price_original,
          currentInStockPriceVnd: oa.price_current,
          mode: 'offer',
        })
      );
    }
    return map;
  }, [
    isUnavailId,
    offerAnalyses,
    omnibusSharedOpts,
    safeCurrentMinPrice,
    validPoints,
  ]);

  const marketOmnibusAudit = useMemo<OmnibusPriceAuditResult>(() => {
    let bestClaimedOrig: number | null = null;
    if (safeCurrentMinPrice != null) {
      const atMin = offerAnalyses.filter(
        (oa) =>
          sanitizeCurrencyPriceValue(
            Number(oa.price_current),
            sectionCurrency
          ) === safeCurrentMinPrice && !isUnavailId(oa.product_id)
      );
      const genuines = atMin.filter((oa) => oa.verdict === 'genuine_deal');
      for (const oa of genuines.length > 0 ? genuines : atMin) {
        const orig = Number(oa.price_original);
        const normalizedOrig = sanitizeCurrencyPriceValue(
          orig,
          sectionCurrency
        );
        if (
          Number.isFinite(orig) &&
          normalizedOrig > safeCurrentMinPrice &&
          orig <= MAX_VALID_VND_PRICE &&
          (bestClaimedOrig == null || normalizedOrig > bestClaimedOrig)
        ) {
          bestClaimedOrig = normalizedOrig;
        }
      }
    }

    return evaluateOmnibusPriceAudit({
      ...omnibusSharedOpts,
      points: validPoints,
      currentPriceVnd: allKnownOffersUnavailable ? null : safeCurrentMinPrice,
      claimedOriginalPriceVnd: allKnownOffersUnavailable
        ? null
        : bestClaimedOrig,
      currentInStockPriceVnd: allKnownOffersUnavailable
        ? null
        : safeCurrentMinPrice,
      currentOfferUnavailable: allKnownOffersUnavailable,
      mode: 'market',
    });
  }, [
    allKnownOffersUnavailable,
    isUnavailId,
    offerAnalyses,
    omnibusSharedOpts,
    safeCurrentMinPrice,
    sectionCurrency,
    validPoints,
  ]);

  const omnibusAudit = useMemo<OmnibusPriceAuditResult>(() => {
    if (!isMarketMode) {
      const cached = omnibusByOffer.get(selectedProductId);
      if (cached) return cached;
      const selectedOa = offerAnalyses.find(
        (oa) => oa.product_id === selectedProductId
      );
      return evaluateOmnibusPriceAudit({
        ...omnibusSharedOpts,
        points: validPoints.filter((pt) => pt.product_id === selectedProductId),
        currentPriceVnd: selectedOa?.price_current ?? null,
        claimedOriginalPriceVnd: selectedOa?.price_original ?? null,
        currentInStockPriceVnd: null,
        currentOfferUnavailable: true,
        mode: 'offer',
      });
    }
    return marketOmnibusAudit;
  }, [
    isMarketMode,
    marketOmnibusAudit,
    offerAnalyses,
    omnibusByOffer,
    omnibusSharedOpts,
    selectedProductId,
    validPoints,
  ]);

  const tOmnibus: OmnibusVerdictTranslator = (key, values) =>
    tVerdict(key, values);
  // "Buy now" at a low and "wait for a drop" are backwards for a deposit rate,
  // so savings pages have no price-floor audit (DOS/Rate#7223).
  const hasOmnibusAudit =
    validPoints.length > 0 && categorySlug !== 'bank-savings';
  const marketOmnibusCopy =
    hasOmnibusAudit && marketOmnibusAudit.currentPriceVnd != null
      ? formatOmnibusAuditCopy(
          marketOmnibusAudit,
          tOmnibus,
          locale,
          sectionCurrency
        )
      : null;
  const omnibusCopy = isMarketMode
    ? marketOmnibusCopy
    : hasOmnibusAudit && omnibusAudit.currentPriceVnd != null
      ? formatOmnibusAuditCopy(omnibusAudit, tOmnibus, locale, sectionCurrency)
      : null;

  const activeNode =
    chartGeometry && activePointIndex != null
      ? chartGeometry.mapped[activePointIndex] ||
        chartGeometry.mapped[chartGeometry.mapped.length - 1]
      : chartGeometry?.mapped[chartGeometry.mapped.length - 1] || null;
  const lowestEverShortMerchant = history.lowestEverMerchant
    ? shortenPriceHistoryMerchantName(history.lowestEverMerchant)
    : '';
  const lowestEverShortened = Boolean(
    history.lowestEverMerchant &&
    lowestEverShortMerchant !==
      normalizeMerchantNameForCompare(history.lowestEverMerchant)
  );
  const activePointShortMerchant = activeNode
    ? shortenPriceHistoryMerchantName(activeNode.pt.merchant_name)
    : '';
  const activePointShortened = Boolean(
    activeNode &&
    activePointShortMerchant !==
      normalizeMerchantNameForCompare(activeNode.pt.merchant_name)
  );

  return (
    <Card
      id="price-history-section"
      className="mb-[32px] p-[16px] shadow-xs md:p-[24px]"
    >
      {/* 1-Line Header with Horizontal Time Range Toggle */}
      <div className="mb-[14px] flex flex-wrap items-center justify-between gap-[10px]">
        <h2 className="mt-[0px]! mb-[0px]! flex min-w-0 items-center gap-[8px] text-[1.25rem]! leading-[1.3]! font-bold! text-fg-primary!">
          <ProductUiIcon
            name="graphUp"
            aria-hidden="true"
            className="shrink-0"
          />{' '}
          <span className="truncate">{t('priceHistoryHeading')}</span>
        </h2>

        <div
          className="inline-flex shrink-0 flex-nowrap gap-[4px]"
          role="group"
          aria-label={t('priceHistoryRangeAria')}
        >
          {(
            [
              { key: '30d', label: t('priceHistoryRange30d') },
              { key: '90d', label: t('priceHistoryRange90d') },
              { key: 'all', label: t('priceHistoryRangeAll') },
            ] as const
          ).map((item) => (
            <Button
              key={item.key}
              type="button"
              variant={timeRange === item.key ? 'primary' : 'outline'}
              size="sm"
              className="min-h-[44px] shrink-0 whitespace-nowrap sm:min-h-9"
              aria-pressed={timeRange === item.key}
              onClick={() => {
                setTimeRange(item.key);
                setActivePointIndex(null);
              }}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </div>

      {/* Compact 3-Column Summary Strip */}
      <div className="mb-[14px] grid grid-cols-1 gap-[10px] sm:grid-cols-3">
        <Card tone="elevated" className="h-full p-[12px]">
          <div className="mb-[4px] text-[13px] text-fg-secondary">
            {t('priceHistoryKpiCurrentMinTitle')}
          </div>
          <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
            <span className="rate-tabular text-[1.125rem] leading-tight font-bold text-ink-danger">
              {formatVnd(history.currentMinPrice, locale)}
            </span>
            {marketOmnibusCopy && (
              <Badge
                variant={
                  marketOmnibusCopy.cycleValueTone === 'good'
                    ? 'success'
                    : marketOmnibusCopy.cycleValueTone === 'bad'
                      ? 'danger'
                      : 'secondary'
                }
              >
                {marketOmnibusCopy.cycleValueText}
              </Badge>
            )}
          </div>
          <div className="text-[13px] text-fg-secondary">
            {t('priceHistoryKpiCurrentMinSub', {
              count: rankedOfferAnalyses.length,
            })}
          </div>
        </Card>

        <Card tone="elevated" className="h-full p-[12px]">
          <div className="mb-[4px] text-[13px] text-fg-secondary">
            {t('priceHistorySummaryRangeTitle')}
          </div>
          <div className="rate-tabular mb-[4px] text-[1rem] leading-tight font-bold text-fg-primary">
            <span className="text-ink-success">
              {formatVnd(history.lowestEverPrice, locale)}
            </span>
            {history.highestEverPrice !== history.lowestEverPrice && (
              <>
                {' - '}
                <span>{formatVnd(history.highestEverPrice, locale)}</span>
              </>
            )}
          </div>
          <div className="text-[13px] text-fg-secondary">
            {history.lowestEverMerchant ? (
              <span
                title={
                  lowestEverShortened ? history.lowestEverMerchant : undefined
                }
              >
                <ContentText text={lowestEverShortMerchant} locale={locale} />
                {history.lowestEverDate
                  ? ` (${formatDateShort(locale, history.lowestEverDate)})`
                  : ''}
              </span>
            ) : (
              t('priceHistoryKpiLowestEverDefaultSub')
            )}
            {' · '}
            {t('priceHistoryKpiHighestEverSub', {
              count: history.points.length,
            })}
          </div>
        </Card>

        <Card
          tone={history.fakeDiscountCount > 0 ? 'danger' : 'elevated'}
          className="h-full p-[12px]"
        >
          <div className="mb-[4px] text-[13px] text-fg-secondary">
            {t('priceHistoryKpiAiAuditTitle')}
          </div>
          <div
            className={`mb-[4px] text-[1.125rem] leading-tight font-bold ${
              history.fakeDiscountCount > 0
                ? 'text-ink-danger'
                : hasAuditEvidence
                  ? 'text-ink-success'
                  : 'text-fg-secondary'
            }`}
          >
            {history.fakeDiscountCount > 0
              ? t('priceHistoryKpiAiAuditFakeCount', {
                  count: history.fakeDiscountCount,
                })
              : hasAuditEvidence
                ? t('priceHistoryKpiAiAuditTransparent')
                : t('valueCalcNotAvailable')}
          </div>
          {(history.genuineDealCount > 0 ||
            (history.fakeDiscountCount === 0 && hasAuditEvidence)) && (
            <div className="flex flex-wrap items-center gap-[6px] text-[13px] text-fg-secondary">
              {history.fakeDiscountCount === 0 && hasAuditEvidence && (
                <span>{t('priceHistoryCleanBadge')}</span>
              )}
              {history.genuineDealCount > 0 && (
                <Badge variant="success">
                  {t('priceHistoryGenuineDealBadge', {
                    count: history.genuineDealCount,
                  })}
                </Badge>
              )}
            </div>
          )}
        </Card>
      </div>

      {/* Collapsible EU Omnibus 30-Day Floor Audit & 90-Day Cycle Signal (#1863) */}
      {omnibusCopy && (
        <details
          data-testid="omnibus-price-audit-card"
          className="group mb-[14px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-elevated"
        >
          <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between gap-[10px] rounded-[14px] p-[12px] select-none group-open:rounded-b-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[40px] md:px-[16px] [&::-webkit-details-marker]:hidden">
            <div className="flex min-w-0 flex-wrap items-center gap-[8px]">
              <h3 className="mt-[0px]! mb-[0px]! flex items-center gap-[8px] text-[15px]! leading-[1.35]! font-bold! text-fg-primary!">
                <ProductUiIcon
                  name="checkCircle"
                  aria-hidden="true"
                  className="shrink-0 text-ink-danger"
                />
                <span>{omnibusCopy.cardTitle}</span>
              </h3>
              <Badge
                data-testid="omnibus-window-badge"
                variant={
                  omnibusCopy.statusBadgeTone === 'good'
                    ? 'success'
                    : omnibusCopy.statusBadgeTone === 'bad'
                      ? 'danger'
                      : omnibusCopy.statusBadgeTone === 'warn'
                        ? 'warning'
                        : 'secondary'
                }
              >
                {omnibusCopy.statusBadgeText}
              </Badge>
            </div>
            <div className="flex shrink-0 items-center gap-[8px]">
              <span className="rate-tabular hidden text-[13px] text-fg-secondary sm:inline">
                {omnibusCopy.floorPriceText} ({omnibusCopy.floorDeltaText})
              </span>
              <ProductUiIcon
                name="chevronDown"
                aria-hidden="true"
                className="shrink-0 text-fg-muted transition-transform group-open:rotate-180"
              />
            </div>
          </summary>

          <div className="grid grid-cols-1 gap-[12px] border-t-[1px] border-solid border-border-subtle p-[12px] md:p-[16px] lg:grid-cols-3">
            {[
              {
                k: 'cur',
                title: omnibusCopy.colCurrentTitle,
                val: omnibusCopy.currentPriceText,
                valCls:
                  'rate-tabular mb-[0px] text-[1.125rem] leading-tight font-bold text-ink-danger',
                badge: omnibusCopy.claimedBadgeText,
                sub: omnibusCopy.currentSubText,
                subCls:
                  omnibusCopy.currentSubTone === 'bad'
                    ? 'font-semibold text-ink-danger'
                    : omnibusCopy.currentSubTone === 'good'
                      ? 'text-ink-success'
                      : 'text-fg-secondary',
                note: null,
                testId: undefined,
              },
              {
                k: 'flr',
                title: omnibusCopy.colFloorTitle,
                val: omnibusCopy.floorPriceText,
                valCls:
                  'rate-tabular mb-[4px] text-[1.125rem] leading-tight font-bold text-fg-primary',
                badge: null,
                sub: omnibusCopy.floorDeltaText,
                subCls:
                  omnibusCopy.floorDeltaTone === 'good'
                    ? 'font-semibold text-ink-success'
                    : omnibusCopy.floorDeltaTone === 'bad'
                      ? 'font-semibold text-ink-danger'
                      : 'text-fg-secondary',
                note: omnibusCopy.floorDisclaimerText,
                testId: undefined,
              },
              {
                k: 'cyc',
                title: omnibusCopy.colCycleTitle,
                val: omnibusCopy.cycleValueText,
                valCls: `mb-[4px] font-bold ${
                  omnibusCopy.cycleValueTone === 'good'
                    ? 'text-ink-success'
                    : omnibusCopy.cycleValueTone === 'bad'
                      ? 'text-ink-danger'
                      : 'text-fg-primary'
                }`,
                badge: null,
                sub: omnibusCopy.cycleSubText,
                subCls: 'text-fg-secondary',
                note: null,
                testId: 'omnibus-cycle-signal',
              },
            ].map((col) => (
              <Card key={col.k} className="h-full p-[12px]">
                <div className="mb-[4px] text-[13px] text-fg-secondary">
                  {col.title}
                </div>
                {col.badge ? (
                  <div className="mb-[4px] flex flex-wrap items-center gap-[8px]">
                    <span className={col.valCls}>{col.val}</span>
                    <Badge variant="warning">{col.badge}</Badge>
                  </div>
                ) : (
                  <div data-testid={col.testId} className={col.valCls}>
                    {col.val}
                  </div>
                )}
                <div className={`text-[13px] ${col.subCls}`}>{col.sub}</div>
                {col.note && (
                  <div className="mt-[4px] text-[13px] text-fg-secondary">
                    {col.note}
                  </div>
                )}
              </Card>
            ))}
          </div>
        </details>
      )}

      {/* Wrapped Merchant Filter Bar (default Top 5 best prices when > 5 stores, #6973) */}
      <div className="mb-[12px] flex flex-wrap items-center gap-[8px]">
        <span
          id={storeFilterLabelId}
          className="shrink-0 text-[13px] font-medium whitespace-nowrap text-fg-secondary"
        >
          {t('priceHistoryMerchantFilterLabel')}
        </span>
        <div
          className="flex min-w-0 flex-1 flex-wrap items-center gap-[8px]"
          role="group"
          aria-labelledby={storeFilterLabelId}
        >
          {hasMoreThanTopMerchants && (
            <Button
              type="button"
              data-testid="price-history-filter-top"
              variant={
                selectedProductId === PRICE_HISTORY_FILTER_TOP_5
                  ? 'secondary'
                  : 'outline'
              }
              size="sm"
              className="min-h-[44px] shrink-0 whitespace-nowrap sm:min-h-9"
              aria-pressed={selectedProductId === PRICE_HISTORY_FILTER_TOP_5}
              onClick={() => selectProductFilter(PRICE_HISTORY_FILTER_TOP_5)}
            >
              {t('priceHistoryMerchantFilterTop', {
                count: PRICE_HISTORY_DEFAULT_TOP_MERCHANTS,
              })}
            </Button>
          )}
          {(!hasMoreThanTopMerchants || isMerchantBarExpanded) && (
            <Button
              type="button"
              data-testid="price-history-filter-all"
              variant={
                selectedProductId === PRICE_HISTORY_FILTER_ALL
                  ? 'secondary'
                  : 'outline'
              }
              size="sm"
              className="min-h-[44px] shrink-0 whitespace-nowrap sm:min-h-9"
              aria-pressed={selectedProductId === PRICE_HISTORY_FILTER_ALL}
              onClick={() => selectProductFilter(PRICE_HISTORY_FILTER_ALL)}
            >
              {t('priceHistoryMerchantFilterAll', {
                count: rankedOfferAnalyses.length,
              })}
            </Button>
          )}
          {visibleMerchants.map((oa) => {
            const color =
              merchantColorById.get(oa.product_id) ?? SERIES_COLORS[0]!;
            const isSelected = selectedProductId === oa.product_id;
            const shortName = shortenPriceHistoryMerchantName(oa.merchant_name);
            const isShortened =
              shortName !== normalizeMerchantNameForCompare(oa.merchant_name);
            return (
              <Button
                key={oa.product_id}
                type="button"
                variant={isSelected ? 'secondary' : 'outline'}
                size="sm"
                className="min-h-[44px] shrink-0 whitespace-nowrap sm:min-h-9"
                aria-pressed={isSelected}
                title={isShortened ? oa.merchant_name : undefined}
                aria-label={isShortened ? oa.merchant_name : undefined}
                onClick={() => selectProductFilter(oa.product_id)}
              >
                <span
                  className="inline-block h-[8px] w-[8px] shrink-0 rounded-[50%]"
                  style={{ backgroundColor: color }}
                />
                <span lang={contentLang(oa.merchant_name, locale)}>
                  {shortName}
                </span>
              </Button>
            );
          })}
          {hasMoreThanTopMerchants && (
            <Button
              type="button"
              data-testid="price-history-filter-toggle"
              variant="outline"
              size="sm"
              className="min-h-[44px] shrink-0 whitespace-nowrap sm:min-h-9"
              aria-expanded={isMerchantBarExpanded}
              onClick={() => {
                if (isMerchantBarExpanded) {
                  setIsMerchantBarExpanded(false);
                  if (
                    selectedProductId === PRICE_HISTORY_FILTER_ALL ||
                    (!isMarketMode && !topMerchantIds.has(selectedProductId))
                  ) {
                    setSelectedProductIdOverride(PRICE_HISTORY_FILTER_TOP_5);
                    setShowOriginalLinesOverride(null);
                    setActivePointIndex(null);
                  }
                } else {
                  setIsMerchantBarExpanded(true);
                }
              }}
            >
              {isMerchantBarExpanded
                ? t('priceHistoryMerchantFilterCollapse')
                : t('priceHistoryMerchantFilterMore', {
                    count: remainingMerchantCount,
                  })}
            </Button>
          )}
        </div>
      </div>

      {/* Interactive SVG Time-Series Chart */}
      {chartGeometry ? (
        <Card className="mb-[16px] p-[12px]">
          <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px] px-[8px]">
            <div className="flex flex-wrap items-center gap-[12px] text-[13px]">
              <span className="inline-flex items-center gap-[4px] font-medium text-fg-primary">
                <span className="inline-block h-[3px] w-[18px] bg-ink-danger" />
                {t('priceHistoryLegendActual')}
              </span>
              <button
                type="button"
                data-testid="price-history-legend-original-toggle"
                aria-pressed={effectiveShowOriginalLines}
                onClick={() =>
                  setShowOriginalLinesOverride(!effectiveShowOriginalLines)
                }
                className={cn(
                  'inline-flex min-h-[44px] cursor-pointer items-center gap-[4px] rounded-[8px] border-[1px] border-solid px-[8px] py-[2px] text-[13px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-9',
                  effectiveShowOriginalLines
                    ? 'border-border-strong bg-elevated font-medium text-fg-primary'
                    : 'border-border-subtle bg-transparent text-fg-secondary hover:border-border-strong hover:text-fg-primary'
                )}
              >
                <span
                  className={cn(
                    'inline-block h-0 w-[18px] border-t-2 border-dashed border-fg-muted',
                    !effectiveShowOriginalLines && 'opacity-50'
                  )}
                />
                <span>{t('priceHistoryLegendOriginal')}</span>
              </button>
              <span className="inline-flex items-center gap-[4px] text-ink-success">
                <span className="inline-block h-0 w-[18px] border-t-2 border-dotted border-ink-success" />
                {t('priceHistoryLegendLowest', {
                  price: formatVnd(history.lowestEverPrice, locale),
                })}
              </span>
            </div>

            {activeNode && (
              <Badge
                variant="default"
                className="rate-tabular flex-wrap"
                title={
                  activePointShortened ? activeNode.pt.merchant_name : undefined
                }
              >
                <ProductUiIcon name="calendar3" aria-hidden="true" />
                <span>
                  {formatDateShort(locale, activeNode.pt.recorded_at)} -{' '}
                  <strong>
                    <ContentText
                      text={activePointShortMerchant}
                      locale={locale}
                    />
                  </strong>
                  :{' '}
                  <span className="font-bold text-ink-danger">
                    {formatVnd(activeNode.pt.price, locale)}
                  </span>
                  {activeNode.pt.price_original &&
                    activeNode.pt.price_original > activeNode.pt.price && (
                      <span className="ml-[8px] text-fg-secondary line-through">
                        {formatVnd(activeNode.pt.price_original, locale)}
                      </span>
                    )}
                </span>
              </Badge>
            )}
          </div>

          {/* Scrolls sideways on phones; focusable so keyboard users can scroll it
              (WCAG 2.1.1, axe scrollable-region-focusable). */}
          <div
            className={cn(scrollStyles.scrollFadeX, 'overflow-x-auto')}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be focusable
            tabIndex={0}
            role="region"
            aria-label={t('priceHistoryChartAria', { name: productName })}
          >
            <svg
              ref={chartRef}
              viewBox={`0 0 ${chartGeometry.width} ${chartGeometry.height}`}
              fontSize={labelUnits}
              className="max-h-[300px] w-full min-w-[580px]"
              role="img"
              aria-label={t('priceHistoryChartAria', { name: productName })}
            >
              {/* Horizontal Grid Lines & Y-Axis Labels */}
              {chartGeometry.yTicks.map((tk, i) => (
                <g key={i}>
                  <line
                    x1={chartGeometry.padLeft}
                    y1={tk.y}
                    x2={chartGeometry.width - chartGeometry.padRight}
                    y2={tk.y}
                    stroke="var(--rate-border-subtle)"
                    strokeWidth="1"
                  />
                  <text
                    x={chartGeometry.padLeft - 8}
                    y={tk.y + 4}
                    textAnchor="end"
                    fill="var(--rate-fg-muted)"
                  >
                    {formatCompactVnd(tk.value, locale)}
                  </text>
                </g>
              ))}

              {/* Historical Lowest Price Reference Line */}
              {chartGeometry.lowestEverY != null && (
                <line
                  x1={chartGeometry.padLeft}
                  y1={chartGeometry.lowestEverY}
                  x2={chartGeometry.width - chartGeometry.padRight}
                  y2={chartGeometry.lowestEverY}
                  stroke="var(--rate-ink-success)"
                  strokeWidth="1.5"
                  strokeDasharray="4 4"
                />
              )}

              {/* Merchant Series Lines */}
              {chartGeometry.series.map((s) => {
                const actualPointsAttr = s.nodes
                  .map((n) => `${n.x.toFixed(1)},${n.yPrice.toFixed(1)}`)
                  .join(' ');
                const origNodes = effectiveShowOriginalLines
                  ? s.nodes.filter((n) => n.yOriginal != null)
                  : [];
                const origPointsAttr = origNodes
                  .map(
                    (n) =>
                      `${n.x.toFixed(1)},${(n.yOriginal ?? n.yPrice).toFixed(1)}`
                  )
                  .join(' ');

                return (
                  <g key={s.productId}>
                    {effectiveShowOriginalLines && origNodes.length >= 2 && (
                      <polyline
                        fill="none"
                        stroke="var(--rate-fg-muted)"
                        strokeWidth="1.75"
                        strokeDasharray="5 4"
                        points={origPointsAttr}
                      />
                    )}
                    {s.nodes.length >= 2 && (
                      <polyline
                        fill="none"
                        stroke={s.color}
                        strokeWidth="2.75"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        points={actualPointsAttr}
                      />
                    )}

                    {/* Data Points */}
                    {s.nodes.map((n) => {
                      const isHovered = activeNode?.idx === n.idx;
                      return (
                        <g
                          key={`${s.productId}-${n.idx}`}
                          className="cursor-pointer"
                          onMouseEnter={() => setActivePointIndex(n.idx)}
                          onClick={() => setActivePointIndex(n.idx)}
                        >
                          {effectiveShowOriginalLines &&
                            n.yOriginal != null && (
                              <>
                                <line
                                  x1={n.x}
                                  y1={n.yOriginal}
                                  x2={n.x}
                                  y2={n.yPrice}
                                  stroke="var(--rate-border-strong)"
                                  strokeWidth="1"
                                  strokeDasharray="2 2"
                                />
                                <circle
                                  cx={n.x}
                                  cy={n.yOriginal}
                                  r={isHovered ? 5 : 3.5}
                                  fill="var(--rate-bg-surface)"
                                  stroke="var(--rate-fg-muted)"
                                  strokeWidth="2"
                                />
                              </>
                            )}
                          <circle
                            cx={n.x}
                            cy={n.yPrice}
                            r={isHovered ? 6.5 : 4.5}
                            fill={s.color}
                            stroke="var(--rate-bg-surface)"
                            strokeWidth="2"
                          />
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {/* X-Axis Date Labels */}
              {chartGeometry.mapped.length > 0 && (
                <g fill="var(--rate-fg-muted)">
                  {chartGeometry.isSingleMoment ? (
                    <text
                      x={chartGeometry.padLeft + chartGeometry.plotW / 2}
                      y={chartGeometry.height - 12}
                      textAnchor="middle"
                    >
                      {formatDateShort(
                        locale,
                        chartGeometry.mapped[0]?.pt.recorded_at || ''
                      )}
                    </text>
                  ) : (
                    <>
                      <text
                        x={chartGeometry.mapped[0]?.x ?? chartGeometry.padLeft}
                        y={chartGeometry.height - 12}
                        textAnchor="start"
                      >
                        {formatDateShort(
                          locale,
                          chartGeometry.mapped[0]?.pt.recorded_at || ''
                        )}
                      </text>
                      {chartGeometry.mapped.length >= 3 && (
                        <text
                          x={
                            chartGeometry.mapped[
                              Math.floor(chartGeometry.mapped.length / 2)
                            ]?.x ?? chartGeometry.width / 2
                          }
                          y={chartGeometry.height - 12}
                          textAnchor="middle"
                        >
                          {formatDateShort(
                            locale,
                            chartGeometry.mapped[
                              Math.floor(chartGeometry.mapped.length / 2)
                            ]?.pt.recorded_at || ''
                          )}
                        </text>
                      )}
                      {chartGeometry.mapped.length >= 2 && (
                        <text
                          x={
                            chartGeometry.mapped[
                              chartGeometry.mapped.length - 1
                            ]?.x ?? chartGeometry.width - chartGeometry.padRight
                          }
                          y={chartGeometry.height - 12}
                          textAnchor="end"
                        >
                          {formatDateShort(
                            locale,
                            chartGeometry.mapped[
                              chartGeometry.mapped.length - 1
                            ]?.pt.recorded_at || ''
                          )}
                        </text>
                      )}
                    </>
                  )}
                </g>
              )}
            </svg>
          </div>
        </Card>
      ) : (
        <div className="mb-[16px] rounded-[14px] border-[1px] border-solid border-border-subtle bg-elevated px-[16px] py-[12px] text-[13px] text-fg-secondary">
          {t('priceHistoryEmptyRange')}
        </div>
      )}

      {/* Per-Merchant Price Integrity Compact Deduplicated Table (#3879) */}
      {deduplicatedMerchantOffers.length > 0 && (
        <details
          open={isAuditOpen}
          onToggle={(e) => {
            const nextOpen = e.currentTarget.open;
            if (nextOpen !== isAuditOpen) {
              setIsAuditOpen(nextOpen);
            }
          }}
          data-testid="merchant-price-audit-details"
          className="rounded-[14px] border-[1px] border-solid border-border-subtle bg-surface"
        >
          <summary className="cursor-pointer p-[12px]">
            <span className="inline-flex flex-wrap items-center gap-[8px]">
              <span
                id={auditHeadingId}
                className="flex items-center gap-[8px] text-[15px]! leading-[1.35]! font-bold! text-fg-primary!"
              >
                <ProductUiIcon name="search" aria-hidden="true" />{' '}
                {t('priceHistoryMerchantAuditHeading')}
              </span>
              {!hasNotableVerdict ? (
                <Badge variant="secondary">
                  {t('priceHistoryAuditSummaryStable', {
                    count: deduplicatedMerchantOffers.length,
                  })}
                </Badge>
              ) : (
                <>
                  <Badge variant="default">
                    {t('priceHistoryAuditStoreCount', {
                      count: deduplicatedMerchantOffers.length,
                    })}
                  </Badge>
                  {auditSummaryCounts.fakeCount > 0 && (
                    <Badge variant="danger">
                      {t('priceHistoryAuditSummaryFake', {
                        count: auditSummaryCounts.fakeCount,
                      })}
                    </Badge>
                  )}
                  {auditSummaryCounts.suspiciousCount > 0 && (
                    <Badge variant="warning">
                      {t('priceHistoryAuditSummarySuspicious', {
                        count: auditSummaryCounts.suspiciousCount,
                      })}
                    </Badge>
                  )}
                  {auditSummaryCounts.dealCount > 0 && (
                    <Badge variant="success">
                      {t('priceHistoryAuditSummaryDeal', {
                        count: auditSummaryCounts.dealCount,
                      })}
                    </Badge>
                  )}
                </>
              )}
            </span>
          </summary>

          <div
            className={cn(
              scrollStyles.scrollFadeX,
              'overflow-x-auto border-t-[1px] border-solid border-border-subtle'
            )}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region must be focusable
            tabIndex={0}
            role="region"
            aria-labelledby={auditHeadingId}
          >
            <table className="w-full text-left text-[13px]">
              <caption className="sr-only">
                {t('priceHistoryMerchantAuditHeading')}
              </caption>
              <thead>
                <tr className="bg-elevated text-fg-secondary">
                  <th scope="col" className="p-[12px]">
                    {t('priceHistoryAuditColStore')}
                  </th>
                  <th scope="col" className="p-[12px]">
                    {t('priceHistoryAuditColPrice')}
                  </th>
                  <th scope="col" className="p-[12px]">
                    {t('priceHistoryAuditColRange')}
                  </th>
                  <th scope="col" className="p-[12px]">
                    {t('priceHistoryAuditColVerdict')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {deduplicatedMerchantOffers.map((oa) => {
                  const normalizedVerdict = normalizeDiscountVerdict(
                    oa.verdict
                  );
                  const style = getVerdictBadgeStyle(normalizedVerdict);
                  const verdictAnalysis =
                    oa.verdict === normalizedVerdict
                      ? oa
                      : { ...oa, verdict: normalizedVerdict };
                  const verdictCopy = discountVerdictCopy(
                    tVerdict,
                    verdictAnalysis,
                    locale
                  );
                  const isStable = isStableMerchantVerdict(oa.verdict);

                  const rawCurrent = Number(oa.price_current);
                  const sanitizedCurrent =
                    Number.isFinite(rawCurrent) &&
                    rawCurrent > 0 &&
                    rawCurrent <= MAX_VALID_VND_PRICE
                      ? sanitizeCurrencyPriceValue(rawCurrent, sectionCurrency)
                      : 0;

                  const rawOriginal = Number(oa.price_original);
                  const sanitizedOriginal =
                    Number.isFinite(rawOriginal) &&
                    rawOriginal > 0 &&
                    rawOriginal <= MAX_VALID_VND_PRICE
                      ? sanitizeCurrencyPriceValue(rawOriginal, sectionCurrency)
                      : 0;
                  const showStrikethrough =
                    sanitizedOriginal > 0 &&
                    sanitizedCurrent > 0 &&
                    sanitizedOriginal > sanitizedCurrent;
                  const rawClaimedPct = Number(oa.claimed_discount_pct);
                  const showClaimedPct =
                    Number.isFinite(rawClaimedPct) &&
                    rawClaimedPct > 0 &&
                    rawClaimedPct <= 100;

                  const rangeText = formatMerchantHistoricalRange({
                    minPrice: oa.historical_min_price,
                    maxPrice: oa.historical_max_price,
                    medianPrice: oa.historical_median_price,
                    currency: sectionCurrency,
                    locale,
                    categorySlug,
                  });

                  const offerOmnibus = omnibusByOffer.get(oa.product_id);
                  const rawMin = Number(oa.historical_min_price);
                  const sanitizedMin =
                    Number.isFinite(rawMin) &&
                    rawMin > 0 &&
                    rawMin <= MAX_VALID_VND_PRICE
                      ? sanitizeCurrencyPriceValue(rawMin, sectionCurrency)
                      : 0;
                  const omnibusFloorRaw =
                    offerOmnibus &&
                    offerOmnibus.priorFloorPriceVnd != null &&
                    (offerOmnibus.windowStatus === 'omnibus_30d_certified' ||
                      offerOmnibus.windowStatus === 'partial_window')
                      ? sanitizeCurrencyPriceValue(
                          offerOmnibus.priorFloorPriceVnd,
                          sectionCurrency
                        )
                      : 0;
                  const showOmnibusFloor =
                    omnibusFloorRaw > 0 &&
                    omnibusFloorRaw !== sanitizedCurrent &&
                    omnibusFloorRaw !== sanitizedMin;

                  return (
                    <tr
                      key={oa.product_id}
                      className="border-t-[1px] border-solid border-border-subtle"
                    >
                      <td className="p-[12px]">
                        <div className="flex flex-wrap items-center gap-[8px]">
                          <Badge variant="brand" className="uppercase">
                            {oa.platform}
                          </Badge>
                          <strong className="text-fg-primary">
                            <ContentText
                              text={oa.merchant_name}
                              locale={locale}
                            />
                          </strong>
                        </div>
                      </td>
                      <td className="p-[12px]">
                        <div className="flex flex-wrap items-center gap-[8px]">
                          <span className="rate-tabular font-bold text-ink-danger">
                            {formatVnd(oa.price_current, locale)}
                          </span>
                          {isUnavailId(oa.product_id) && (
                            <Badge variant="secondary">
                              {t('offersDiscontinuedBadge')}
                            </Badge>
                          )}
                          {showStrikethrough && (
                            <>
                              <span className="text-fg-secondary line-through">
                                {formatVnd(oa.price_original, locale)}
                              </span>
                              {showClaimedPct && (
                                <Badge variant="default">
                                  {t('priceHistoryClaimedPctBadge', {
                                    pct: formatPlainPercent(
                                      rawClaimedPct,
                                      locale
                                    ),
                                  })}
                                </Badge>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                      <td className="p-[12px]">
                        <span className="rate-tabular text-fg-primary">
                          {rangeText}
                        </span>
                        {showOmnibusFloor && offerOmnibus && (
                          <div className="text-fg-secondary">
                            {offerOmnibus.windowStatus ===
                            'omnibus_30d_certified'
                              ? tOmnibus('oOk')
                              : tOmnibus('oPart', {
                                  days: offerOmnibus.windowDaysUsed,
                                })}
                            {': '}
                            <strong className="text-fg-primary">
                              {formatVnd(omnibusFloorRaw, locale)}
                            </strong>
                          </div>
                        )}
                      </td>
                      <td className="p-[12px]">
                        <Badge variant={style.variant}>
                          <ProductUiIcon
                            name={style.iconName}
                            aria-hidden="true"
                          />
                          {verdictCopy.label}
                        </Badge>
                        {!isStable && verdictCopy.explanation && (
                          <p className="mt-[4px]! mb-[0px]! text-[13px]! leading-snug! text-fg-secondary!">
                            {verdictCopy.explanation}
                          </p>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </Card>
  );
}
