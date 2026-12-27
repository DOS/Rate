'use client';

import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ExportMenu from '@/components/elementary/ExportMenu';
import { Button } from '@/components/ui/button';
import { trimOuterChars, trimTrailingChars } from '@/lib/string-trim';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarLabel,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import { ALL_CANONICAL_CATEGORY_SLUGS } from '@/lib/canonical-category-slugs';
import { MAX_VALID_VND_PRICE } from '@/lib/category-entity-slugs';
import {
  collapseWhitespace,
  formatListingPrice,
  formatNumber,
  hasListingUnitSuffix,
  formatPlainDecimal,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  expertScore10ToStars5,
  formatExpertStarsText,
  formatScoreFixed,
  roundScore,
} from '@/lib/rating-display';
import {
  buildOgTruthCardPath,
  isValidOgSlug,
  isValidOgVariantKey,
} from '@/lib/og-truth-card-path';
import type { ExpertScoreOrigin } from '@/lib/expert-citations';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';

export type ShareAuditCurrency = 'VND' | 'PCT';

interface ProductShareAuditButtonProps {
  readonly slug?: string;
  readonly name: string;
  readonly brand: string;
  readonly modelKey: string;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly isAutomatedBenchmark?: boolean;
  readonly expertScoreOrigin?: ExpertScoreOrigin | null;
  readonly authenticReviews: number;
  readonly minPriceVnd: number;
  readonly currency?: ShareAuditCurrency;
  readonly categorySlug?: string | null;
  readonly offerCount: number;
  readonly keySpecLine?: string;
  readonly radarSignal?: RadarSignal;
}

export const CLIPBOARD_WRITE_TIMEOUT_MS = 5_000;
export const COPIED_MD_RESET_DELAY_MS = 2_200;
export const COPIED_URL_RESET_DELAY_MS = 2_000;
export const OBJECT_URL_REVOKE_DELAY_MS = 1_000;

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const DEFAULT_SHARE_AUDIT_URL = 'https://rate.vn';
const MAX_RADAR_PCT = 10_000;
const UNSET = Symbol('unset');

export interface ClipboardWriteLike {
  readonly write?: (data: ClipboardItems) => Promise<void> | void;
  readonly writeText?: (text: string) => Promise<void> | void;
}

export interface GuardedShareAuditCopyController {
  readonly mountedRef: { readonly current: boolean };
  readonly seqRef: { current: number };
  readonly timerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly setCopied: (copied: boolean) => void;
  readonly clearTimer: () => void;
  readonly resetDelayMs: number;
}

export interface SafeWindowLocationSnapshot {
  readonly href: string | null;
  readonly pathname: string | null;
  readonly search: string | null;
}

export interface ShareAuditDownloadAnchorLike {
  href: string;
  download: string;
  rel: string;
  click: () => void;
  remove?: () => void;
}

export interface ShareAuditDownloadDocumentLike {
  readonly createElement: (tag: 'a') => ShareAuditDownloadAnchorLike;
  readonly body?: {
    readonly appendChild?: (node: ShareAuditDownloadAnchorLike) => unknown;
  } | null;
}

export interface DeferredObjectUrlRevoker {
  readonly schedule: (objectUrl: string) => void;
  readonly flushAll: () => void;
  readonly pendingCount: () => number;
}

function toSafeFiniteNonNeg(value: unknown): number | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 32 || !STRICT_DECIMAL_RE.test(trimmed)) {
      return null;
    }
  }
  const parsed = parseSafeDecimalNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function tryReadSafeOwnProp(
  obj: Record<string, unknown>,
  key: string
): { readonly present: boolean; readonly value: unknown } {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { present: false, value: undefined };
  }
  try {
    if (!Object.hasOwn(obj, key)) {
      return { present: false, value: undefined };
    }
    return { present: true, value: obj[key] };
  } catch {
    return { present: false, value: undefined };
  }
}

function normalizeShareAuditLocale(rawLocale: unknown): string {
  if (typeof rawLocale !== 'string') return 'vi';
  const cleaned = stripLoneSurrogates(rawLocale)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  return cleaned || 'vi';
}

export function normalizeShareAuditCurrency(
  value: unknown
): ShareAuditCurrency {
  if (
    typeof value !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    HAS_CONTROL_CHAR_RE.test(value)
  ) {
    return 'VND';
  }
  return value.trim().toUpperCase() === 'PCT' ? 'PCT' : 'VND';
}

export function sanitizeShareAuditRadarSignal(
  raw: unknown
): RadarSignal | null {
  if (!isPlainRecord(raw)) return null;

  const verdictProp = tryReadSafeOwnProp(raw, 'verdict');
  const currencyProp = tryReadSafeOwnProp(raw, 'currency');
  const savingsProp = tryReadSafeOwnProp(raw, 'savingsPct');
  const fakeMarkupProp = tryReadSafeOwnProp(raw, 'fakeMarkupPct');
  const spreadProp = tryReadSafeOwnProp(raw, 'spreadPct');
  const genuineDealProp = tryReadSafeOwnProp(raw, 'genuineDeal');
  const fakeSaleTrapProp = tryReadSafeOwnProp(raw, 'fakeSaleTrap');
  const priceSpreadProp = tryReadSafeOwnProp(raw, 'priceSpread');

  const hasReadableField =
    verdictProp.present ||
    savingsProp.present ||
    fakeMarkupProp.present ||
    spreadProp.present ||
    genuineDealProp.present ||
    fakeSaleTrapProp.present ||
    priceSpreadProp.present;
  if (!hasReadableField) return null;

  const verdict =
    verdictProp.value === 'genuine_deal' ||
    verdictProp.value === 'fake_sale_trap' ||
    verdictProp.value === 'none'
      ? verdictProp.value
      : 'none';

  const toSafePct = (value: unknown): number => {
    const parsed = toSafeFiniteNonNeg(value);
    return parsed !== null && parsed > 0 ? Math.min(parsed, MAX_RADAR_PCT) : 0;
  };

  let safeGenuineDeal: RadarSignal['genuineDeal'] = null;
  if (isPlainRecord(genuineDealProp.value)) {
    const dealVerdictProp = tryReadSafeOwnProp(
      genuineDealProp.value,
      'verdict'
    );
    if (dealVerdictProp.value === 'genuine_all_time_low') {
      safeGenuineDeal = {
        verdict: 'genuine_all_time_low',
      } as unknown as RadarSignal['genuineDeal'];
    }
  }

  const currency =
    currencyProp.value === 'VND' || currencyProp.value === 'PCT'
      ? currencyProp.value
      : undefined;

  return {
    verdict,
    ...(currency !== undefined ? { currency } : {}),
    savingsPct: toSafePct(savingsProp.value),
    fakeMarkupPct: toSafePct(fakeMarkupProp.value),
    spreadPct: toSafePct(spreadProp.value),
    genuineDeal: safeGenuineDeal,
    fakeSaleTrap: null,
    priceSpread: null,
  };
}

export function safeShareAuditTranslate<K extends string>(
  translator: unknown,
  key: K,
  values?: Record<string, string | number>,
  fallback = ''
): string {
  if (typeof translator !== 'function') return fallback;
  try {
    const result: unknown =
      values !== undefined
        ? (
            translator as (k: K, v?: Record<string, string | number>) => unknown
          )(key, values)
        : (translator as (k: K) => unknown)(key);
    return typeof result === 'string' ? result : fallback;
  } catch {
    return fallback;
  }
}

function parseSafeShareAuditUrl(rawUrl: unknown): string | null {
  if (
    typeof rawUrl !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(rawUrl) ||
    /[\s\p{Cc}\\]/u.test(rawUrl)
  ) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    trimmed.startsWith('//') ||
    /(?:^|\/)\.\.(?:\/|$|[?#])/i.test(trimmed) ||
    /%2e%2e|%5c/i.test(trimmed)
  ) {
    return null;
  }
  try {
    const isAbsolute = /^https?:\/\//i.test(trimmed);
    if (!isAbsolute && !trimmed.startsWith('/')) {
      return null;
    }
    const parsed = isAbsolute
      ? new URL(trimmed)
      : new URL(trimmed, DEFAULT_SHARE_AUDIT_URL);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    return isAbsolute
      ? parsed.href
      : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function sanitizeShareAuditUrl(
  rawUrl: unknown,
  fallback = DEFAULT_SHARE_AUDIT_URL
): string {
  const safeFallback =
    typeof fallback === 'string' && fallback
      ? fallback
      : DEFAULT_SHARE_AUDIT_URL;
  return parseSafeShareAuditUrl(rawUrl) ?? safeFallback;
}

export function readSafeWindowLocation(
  winOverride: unknown = UNSET
): SafeWindowLocationSnapshot {
  let loc: unknown = null;
  try {
    const win =
      winOverride === UNSET
        ? typeof window !== 'undefined'
          ? window
          : undefined
        : winOverride;
    if (win && typeof win === 'object') {
      loc = (win as { location?: unknown }).location;
    }
  } catch {
    loc = null;
  }
  if (!loc || typeof loc !== 'object') {
    return { href: null, pathname: null, search: null };
  }
  const readStringField = (
    key: 'href' | 'pathname' | 'search'
  ): string | null => {
    try {
      const value = (loc as Record<string, unknown>)[key];
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  };
  return {
    href: readStringField('href'),
    pathname: readStringField('pathname'),
    search: readStringField('search'),
  };
}

export function readSafeCurrentShareAuditUrl(
  winOverride: unknown = UNSET
): string {
  return sanitizeShareAuditUrl(readSafeWindowLocation(winOverride).href);
}

function normalizeClipboardTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return CLIPBOARD_WRITE_TIMEOUT_MS;
  }
  return Math.min(30_000, Math.max(10, Math.floor(raw)));
}

type TimeoutRaceResult<T> =
  | { readonly status: 'resolved'; readonly value: T }
  | { readonly status: 'rejected' }
  | { readonly status: 'timed_out' };

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<TimeoutRaceResult<T>> {
  promise.catch(() => {
    // Absorb late rejection if timeout wins the race
  });
  if (timeoutMs <= 0) {
    return Promise.resolve({ status: 'timed_out' });
  }
  return new Promise<TimeoutRaceResult<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: TimeoutRaceResult<T>) => {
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
      resolve(result);
    };

    try {
      timer = setTimeout(() => {
        timer = null;
        finish({ status: 'timed_out' });
      }, timeoutMs);
    } catch {
      finish({ status: 'timed_out' });
      return;
    }

    promise.then(
      (value) => finish({ status: 'resolved', value }),
      () => finish({ status: 'rejected' })
    );
  });
}

function readSafeClipboardMethods(clipboard: unknown): {
  readonly writeFn: ClipboardWriteLike['write'] | undefined;
  readonly writeTextFn: ClipboardWriteLike['writeText'] | undefined;
} {
  if (!clipboard || typeof clipboard !== 'object') {
    return { writeFn: undefined, writeTextFn: undefined };
  }
  let writeFn: ClipboardWriteLike['write'] | undefined;
  let writeTextFn: ClipboardWriteLike['writeText'] | undefined;
  try {
    const candidate = (clipboard as ClipboardWriteLike).write;
    if (typeof candidate === 'function') {
      writeFn = candidate;
    }
  } catch {
    writeFn = undefined;
  }
  try {
    const candidate = (clipboard as ClipboardWriteLike).writeText;
    if (typeof candidate === 'function') {
      writeTextFn = candidate;
    }
  } catch {
    writeTextFn = undefined;
  }
  return { writeFn, writeTextFn };
}

function readSafeClipboardItemCtor(): typeof ClipboardItem | null {
  try {
    return typeof ClipboardItem === 'function' ? ClipboardItem : null;
  } catch {
    return null;
  }
}

export function readSafeClipboard(
  navOverride: unknown = UNSET
): ClipboardWriteLike | null {
  try {
    const nav =
      navOverride === UNSET
        ? typeof navigator !== 'undefined'
          ? navigator
          : undefined
        : navOverride;
    if (!nav || typeof nav !== 'object') return null;
    const clipboard = (nav as { clipboard?: unknown }).clipboard;
    if (!clipboard || typeof clipboard !== 'object') return null;
    return clipboard as ClipboardWriteLike;
  } catch {
    return null;
  }
}

export async function writeTextToClipboardWithTimeout(
  clipboard: unknown,
  text: string,
  timeoutMs = CLIPBOARD_WRITE_TIMEOUT_MS
): Promise<boolean> {
  if (typeof text !== 'string' || !text) return false;
  const { writeFn, writeTextFn } = readSafeClipboardMethods(clipboard);
  const safeTimeoutMs = normalizeClipboardTimeoutMs(timeoutMs);

  if (typeof writeTextFn === 'function') {
    let writeTextPromise: Promise<unknown>;
    try {
      writeTextPromise = Promise.resolve(writeTextFn.call(clipboard, text));
    } catch {
      return false;
    }
    const res = await raceWithTimeout(writeTextPromise, safeTimeoutMs);
    return res.status === 'resolved';
  }

  const ClipboardItemCtor = readSafeClipboardItemCtor();
  if (ClipboardItemCtor !== null && typeof writeFn === 'function') {
    let writePromise: Promise<unknown>;
    try {
      writePromise = Promise.resolve(
        writeFn.call(clipboard, [
          new ClipboardItemCtor({
            'text/plain': new Blob([text], { type: 'text/plain' }),
          }),
        ])
      );
    } catch {
      return false;
    }
    const res = await raceWithTimeout(writePromise, safeTimeoutMs);
    return res.status === 'resolved';
  }

  return false;
}

export async function runGuardedShareAuditCopy(
  performCopy: () => Promise<boolean>,
  controller: GuardedShareAuditCopyController
): Promise<boolean> {
  const seq = controller.seqRef.current + 1;
  controller.seqRef.current = seq;
  let copied = false;
  try {
    copied = (await performCopy()) === true;
  } catch {
    copied = false;
  }
  if (!controller.mountedRef.current || controller.seqRef.current !== seq) {
    return false;
  }
  if (!copied) {
    controller.clearTimer();
    controller.setCopied(false);
    return false;
  }
  controller.setCopied(true);
  controller.clearTimer();
  try {
    controller.timerRef.current = setTimeout(() => {
      controller.timerRef.current = null;
      if (controller.mountedRef.current && controller.seqRef.current === seq) {
        controller.setCopied(false);
      }
    }, controller.resetDelayMs);
  } catch {
    controller.timerRef.current = null;
  }
  return true;
}

export function createDeferredObjectUrlRevoker(options?: {
  readonly delayMs?: number;
  readonly revokeObjectURL?: (objectUrl: string) => void;
}): DeferredObjectUrlRevoker {
  const pending = new Map<ReturnType<typeof setTimeout>, string>();
  const delayMs =
    typeof options?.delayMs === 'number' &&
    Number.isFinite(options.delayMs) &&
    options.delayMs >= 0
      ? Math.min(60_000, Math.floor(options.delayMs))
      : OBJECT_URL_REVOKE_DELAY_MS;

  const revokeNow = (objectUrl: string) => {
    try {
      if (typeof options?.revokeObjectURL === 'function') {
        options.revokeObjectURL(objectUrl);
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

  const schedule = (objectUrl: string) => {
    if (typeof objectUrl !== 'string' || !objectUrl) return;
    try {
      let fired = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      timer = setTimeout(() => {
        fired = true;
        if (timer !== null) pending.delete(timer);
        revokeNow(objectUrl);
      }, delayMs);
      if (!fired) {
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
      try {
        clearTimeout(timer);
      } catch {
        // Ignore timer cleanup errors
      }
      revokeNow(objectUrl);
    }
  };

  const pendingCount = () => pending.size;

  return { schedule, flushAll, pendingCount };
}

export function triggerShareAuditBlobDownload(
  blob: Blob,
  filename: string,
  options?: {
    readonly document?: ShareAuditDownloadDocumentLike;
    readonly createObjectURL?: (blob: Blob) => string;
    readonly revokeObjectURL?: (objectUrl: string) => void;
    readonly revoker?: DeferredObjectUrlRevoker;
  }
): boolean {
  if (typeof filename !== 'string' || !filename.trim()) {
    return false;
  }

  let doc: ShareAuditDownloadDocumentLike | undefined;
  try {
    doc =
      options?.document ??
      (typeof document !== 'undefined'
        ? (document as unknown as ShareAuditDownloadDocumentLike)
        : undefined);
  } catch {
    return false;
  }
  if (!doc || typeof doc.createElement !== 'function') {
    return false;
  }

  let body: ShareAuditDownloadDocumentLike['body'] = null;
  try {
    body = doc.body ?? null;
  } catch {
    return false;
  }
  if (!body || typeof body.appendChild !== 'function') {
    return false;
  }

  let createUrl: ((b: Blob) => string) | null = null;
  try {
    createUrl =
      typeof options?.createObjectURL === 'function'
        ? options.createObjectURL
        : typeof URL !== 'undefined' &&
            typeof URL.createObjectURL === 'function'
          ? (b: Blob) => URL.createObjectURL(b)
          : null;
  } catch {
    return false;
  }
  if (!createUrl) return false;

  let objectUrl: string | null = null;
  let anchor: ShareAuditDownloadAnchorLike | null = null;
  let appended = false;
  let scheduledDeferredRevoke = false;
  try {
    objectUrl = createUrl(blob);
    if (typeof objectUrl !== 'string' || !objectUrl) return false;
    anchor = doc.createElement('a');
    if (!anchor || typeof anchor.click !== 'function') return false;
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    body.appendChild(anchor);
    appended = true;
    anchor.click();
    if (options?.revoker && typeof options.revoker.schedule === 'function') {
      options.revoker.schedule(objectUrl);
      scheduledDeferredRevoke = true;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && appended && typeof anchor.remove === 'function') {
      try {
        anchor.remove();
      } catch {
        // Ignore DOM removal errors
      }
    }
    if (objectUrl && !scheduledDeferredRevoke) {
      try {
        if (typeof options?.revokeObjectURL === 'function') {
          options.revokeObjectURL(objectUrl);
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

export function triggerShareAuditAnchorDownload(
  downloadUrl: unknown,
  filename: string,
  options?: {
    readonly document?: ShareAuditDownloadDocumentLike;
  }
): boolean {
  if (typeof filename !== 'string' || !filename.trim()) {
    return false;
  }
  const safeHref = parseSafeShareAuditUrl(downloadUrl);
  if (!safeHref) return false;

  let doc: ShareAuditDownloadDocumentLike | undefined;
  try {
    doc =
      options?.document ??
      (typeof document !== 'undefined'
        ? (document as unknown as ShareAuditDownloadDocumentLike)
        : undefined);
  } catch {
    return false;
  }
  if (!doc || typeof doc.createElement !== 'function') {
    return false;
  }

  let body: ShareAuditDownloadDocumentLike['body'] = null;
  try {
    body = doc.body ?? null;
  } catch {
    return false;
  }
  if (!body || typeof body.appendChild !== 'function') {
    return false;
  }

  let anchor: ShareAuditDownloadAnchorLike | null = null;
  let appended = false;
  try {
    anchor = doc.createElement('a');
    if (!anchor || typeof anchor.click !== 'function') return false;
    anchor.href = safeHref;
    anchor.download = filename;
    anchor.rel = 'noopener';
    body.appendChild(anchor);
    appended = true;
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && appended && typeof anchor.remove === 'function') {
      try {
        anchor.remove();
      } catch {
        // Ignore DOM removal errors
      }
    }
  }
}

export function serializeShareAuditJson(payload: unknown): string | null {
  try {
    const serialized = JSON.stringify(payload, null, 2);
    return typeof serialized === 'string' ? serialized : null;
  } catch {
    return null;
  }
}

const PRODUCT_DETAIL_PATH_SLUG_RE = new RegExp(
  `^\\/(?:(?:vi|en|cs)\\/)?(?:${ALL_CANONICAL_CATEGORY_SLUGS.join('|')})\\/([^/?#]+)\\/?$`,
  'i'
);

export function resolveShareAuditOgDownloadUrl(input: {
  readonly slug?: string | null;
  readonly pathname?: string | null;
  readonly search?: string | null;
  readonly locale?: string | null;
}): string | null {
  const rawSlug = readSafeOwnProp(input, 'slug');
  const rawPathname = readSafeOwnProp(input, 'pathname');
  const rawSearch = readSafeOwnProp(input, 'search');
  const rawLocale = readSafeOwnProp(input, 'locale');

  const explicitSlug =
    typeof rawSlug === 'string'
      ? stripLoneSurrogates(rawSlug).replace(CONTROL_CHARS_RE, '').trim()
      : '';
  let resolvedSlug = isValidOgSlug(explicitSlug, 120) ? explicitSlug : '';
  let resolvedVariant: string | null = null;

  if (!resolvedSlug && typeof rawPathname === 'string') {
    const cleanPathname = stripLoneSurrogates(rawPathname)
      .replace(CONTROL_CHARS_RE, '')
      .trim();
    const match = cleanPathname.match(PRODUCT_DETAIL_PATH_SLUG_RE);
    if (match?.[1]) {
      try {
        const decoded = stripLoneSurrogates(decodeURIComponent(match[1]))
          .replace(CONTROL_CHARS_RE, '')
          .trim();
        if (isValidOgSlug(decoded, 120)) {
          resolvedSlug = decoded;
        }
      } catch {
        // Ignore malformed percent-encoding in pathname.
      }
    }
    if (resolvedSlug && typeof rawSearch === 'string' && rawSearch) {
      const cleanSearch = stripLoneSurrogates(rawSearch).replace(
        CONTROL_CHARS_RE,
        ''
      );
      const rawVar = new URLSearchParams(cleanSearch).get('v');
      const cleanVar =
        typeof rawVar === 'string' ? rawVar.trim().toLowerCase() : '';
      if (isValidOgVariantKey(cleanVar)) {
        resolvedVariant = cleanVar;
      }
    }
  }

  if (!resolvedSlug) return null;
  return buildOgTruthCardPath({
    type: 'product',
    slug: resolvedSlug,
    variant: resolvedVariant,
    locale: typeof rawLocale === 'string' ? rawLocale : null,
    format: 'social',
    download: true,
  });
}

export function sanitizeShareAuditText(
  value: unknown,
  maxLength = 200,
  locale?: string | null
): string {
  if (typeof value !== 'string') return '';
  const safeMax =
    typeof maxLength === 'number' && Number.isFinite(maxLength) && maxLength > 0
      ? Math.floor(maxLength)
      : 200;
  const cleaned = collapseWhitespace(
    stripLoneSurrogates(value).replace(CONTROL_CHARS_RE, ' '),
    locale
  ).trim();
  return sliceUtf16Safe(cleaned, safeMax);
}

// Markdown code spans cannot escape a backtick, so one in the text would end
// the span early; a straight quote keeps the value readable (#1099).
export function sanitizeShareAuditCodeSpan(
  value: unknown,
  maxLength = 200,
  locale?: string | null
): string {
  return sanitizeShareAuditText(value, maxLength, locale).replace(/`/g, "'");
}

export type ShareAuditMarkdownTranslatorKey =
  | 'shareAuditPriceSources'
  | 'shareAuditPriceSourcesCurrency'
  | 'shareAuditUpdating'
  | 'shareAuditMdUserScoreVal'
  | 'shareAuditMdNoReviews'
  | 'shareAuditMdNoExpert'
  | 'shareAuditMdTitle'
  | 'shareAuditMdUserScore'
  | 'shareAuditMdExpertScore'
  | 'shareAuditMdAutomatedBenchmarkScore'
  | 'shareAuditMdKeySpecs'
  | 'shareAuditMdMinPrice'
  | 'shareAuditMdRadar'
  | 'shareAuditMdModelKey'
  | 'shareAuditMdUrl';

export type ShareAuditCsvTranslatorKey =
  | 'shareAuditCsvColDevice'
  | 'shareAuditCsvColBrand'
  | 'shareAuditCsvColModelKey'
  | 'shareAuditCsvColUserScore'
  | 'shareAuditCsvColExpertScore'
  | 'shareAuditCsvColAutomatedBenchmarkScore'
  | 'shareAuditCsvColAuthenticReviews'
  | 'shareAuditCsvColMinPrice'
  | 'shareAuditCsvColOfferCount'
  | 'shareAuditCsvColKeySpecs';

type ShareAuditUiTranslatorKey =
  | ShareAuditMarkdownTranslatorKey
  | ShareAuditCsvTranslatorKey
  | 'exportMenu'
  | 'shareAuditDownloadPngTitle'
  | 'shareAuditDownloadPngBtn'
  | 'shareAuditCopyMdTitle'
  | 'shareAuditCopiedMdBtn'
  | 'shareAuditCopyMdBtn'
  | 'shareAuditCopyLinkTitle'
  | 'shareAuditCopiedLinkBtn'
  | 'shareAuditCopyLinkBtn';

export function buildShareAuditMarkdown(params: {
  readonly name: string;
  readonly brand: string;
  readonly modelKey: string;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly isAutomatedBenchmark?: boolean;
  readonly authenticReviews: number;
  readonly minPriceVnd: number;
  readonly currency?: string | null;
  readonly categorySlug?: string | null;
  readonly offerCount: number;
  readonly keySpecLine?: string;
  readonly radarSignal?: RadarSignal | null;
  readonly url: string;
  readonly locale?: string | null;
  readonly t: (
    key: ShareAuditMarkdownTranslatorKey,
    values?: Record<string, string | number>
  ) => string;
}): string {
  const locale = normalizeShareAuditLocale(readSafeOwnProp(params, 'locale'));
  const rawName = readSafeOwnProp(params, 'name');
  const rawBrand = readSafeOwnProp(params, 'brand');
  const rawModelKey = readSafeOwnProp(params, 'modelKey');
  const rawKeySpecLine = readSafeOwnProp(params, 'keySpecLine');
  const rawCurrency = readSafeOwnProp(params, 'currency');
  const rawCategorySlug = readSafeOwnProp(params, 'categorySlug');
  const rawRadarSignal = readSafeOwnProp(params, 'radarSignal');
  const rawUrl = readSafeOwnProp(params, 'url');
  const rawT = readSafeOwnProp(params, 't');
  if (typeof rawT !== 'function') return '';

  const t = (
    key: ShareAuditMarkdownTranslatorKey,
    values?: Record<string, string | number>
  ): string => safeShareAuditTranslate(rawT, key, values);

  const {
    safeUserScore5,
    safeExpertScore10,
    safeAuthenticReviews,
    safeMinPriceVnd,
    safeOfferCount,
  } = normalizeShareAuditFields(params);
  const safeName = sanitizeShareAuditText(rawName, 160, locale);
  const safeBrand = sanitizeShareAuditText(rawBrand, 80, locale);
  const safeKeySpecLine = rawKeySpecLine
    ? sanitizeShareAuditText(rawKeySpecLine, 240, locale)
    : '';
  const safeCurrency = normalizeShareAuditCurrency(rawCurrency);
  const safeCategorySlug =
    typeof rawCategorySlug === 'string' ? rawCategorySlug : null;
  const safeUrl = sanitizeShareAuditUrl(rawUrl);
  const hasCustomUnit = hasListingUnitSuffix(safeCurrency, safeCategorySlug);
  const priceStr =
    safeMinPriceVnd > 0
      ? hasCustomUnit
        ? t('shareAuditPriceSourcesCurrency', {
            price: formatListingPrice(safeMinPriceVnd, safeCurrency, locale, {
              categorySlug: safeCategorySlug,
            }),
            count: safeOfferCount,
          })
        : t('shareAuditPriceSources', {
            price: formatNumber(safeMinPriceVnd, locale),
            count: safeOfferCount,
          })
      : t('shareAuditUpdating');
  const userScoreStr =
    safeUserScore5 > 0
      ? t('shareAuditMdUserScoreVal', {
          score: formatPlainDecimal(
            formatScoreFixed(safeUserScore5, 2),
            locale
          ),
          count: safeAuthenticReviews,
        })
      : t('shareAuditMdNoReviews');
  const expertScoreStr =
    formatExpertStarsText(safeExpertScore10, locale) ??
    t('shareAuditMdNoExpert');
  const safeRadarSignal = sanitizeShareAuditRadarSignal(rawRadarSignal);
  const radarSignalLabel = safeRadarSignal
    ? radarLabel(safeRadarSignal, 0, locale)
    : '';
  const isAutomatedBenchmark =
    readSafeOwnProp(params, 'isAutomatedBenchmark') === true;
  const lines = [
    t('shareAuditMdTitle', { name: safeName, brand: safeBrand }),
    t('shareAuditMdUserScore', { score: userScoreStr }),
    t(
      isAutomatedBenchmark
        ? 'shareAuditMdAutomatedBenchmarkScore'
        : 'shareAuditMdExpertScore',
      { score: expertScoreStr }
    ),
    ...(safeKeySpecLine
      ? [t('shareAuditMdKeySpecs', { specs: safeKeySpecLine })]
      : []),
    t('shareAuditMdMinPrice', { price: priceStr }),
    ...(radarSignalLabel
      ? [t('shareAuditMdRadar', { signal: radarSignalLabel })]
      : []),
    t('shareAuditMdModelKey', {
      modelKey: sanitizeShareAuditCodeSpan(rawModelKey, 120, locale),
    }),
    t('shareAuditMdUrl', { url: safeUrl }),
  ].filter((line) => line.length > 0);
  return lines.join('\n');
}

export function buildShareAuditCsvContent(params: {
  readonly name: string;
  readonly brand: string;
  readonly modelKey: string;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly isAutomatedBenchmark?: boolean;
  readonly authenticReviews: number;
  readonly minPriceVnd: number;
  readonly currency?: string | null;
  readonly offerCount: number;
  readonly keySpecLine?: string;
  readonly radarSignal?: RadarSignal | null;
  readonly locale?: string | null;
  readonly t: (key: ShareAuditCsvTranslatorKey) => string;
}): string {
  const rawT = readSafeOwnProp(params, 't');
  if (typeof rawT !== 'function') return '';
  const t = (key: ShareAuditCsvTranslatorKey): string =>
    safeShareAuditTranslate(rawT, key);

  const locale = normalizeShareAuditLocale(readSafeOwnProp(params, 'locale'));
  const rawName = readSafeOwnProp(params, 'name');
  const rawBrand = readSafeOwnProp(params, 'brand');
  const rawModelKey = readSafeOwnProp(params, 'modelKey');
  const rawKeySpecLine = readSafeOwnProp(params, 'keySpecLine');
  const rawRadarSignal = readSafeOwnProp(params, 'radarSignal');
  const isAutomatedBenchmark =
    readSafeOwnProp(params, 'isAutomatedBenchmark') === true;

  const {
    safeUserScore5,
    safeExpertScore10,
    safeAuthenticReviews,
    safeMinPriceVnd,
    safeOfferCount,
  } = normalizeShareAuditFields(params);
  const safeName = sanitizeShareAuditText(rawName, 160, locale);
  const safeBrand = sanitizeShareAuditText(rawBrand, 80, locale);
  const safeModelKey = sanitizeShareAuditText(rawModelKey, 120, locale);
  const safeKeySpecLine = rawKeySpecLine
    ? sanitizeShareAuditText(rawKeySpecLine, 240, locale)
    : '';
  const safeRadarSignal = sanitizeShareAuditRadarSignal(rawRadarSignal);

  const headers = [
    t('shareAuditCsvColDevice'),
    t('shareAuditCsvColBrand'),
    t('shareAuditCsvColModelKey'),
    t('shareAuditCsvColUserScore'),
    t(
      isAutomatedBenchmark
        ? 'shareAuditCsvColAutomatedBenchmarkScore'
        : 'shareAuditCsvColExpertScore'
    ),
    t('shareAuditCsvColAuthenticReviews'),
    t('shareAuditCsvColMinPrice'),
    t('shareAuditCsvColOfferCount'),
    t('shareAuditCsvColKeySpecs'),
    ...(safeRadarSignal ? RADAR_CSV_HEADERS : []),
  ];
  // Users read the CSV too: the expert score is in stars, like the page.
  const expertStars5 = expertScore10ToStars5(safeExpertScore10);
  const row = [
    safeName,
    safeBrand,
    safeModelKey,
    safeUserScore5 > 0 ? formatScoreFixed(safeUserScore5, 2) : '',
    expertStars5 != null ? formatScoreFixed(expertStars5, 1) : '',
    safeAuthenticReviews,
    safeMinPriceVnd > 0 ? safeMinPriceVnd : '',
    safeOfferCount,
    safeKeySpecLine,
    ...(safeRadarSignal ? radarCsvCells(safeRadarSignal) : []),
  ];
  return `\uFEFF${headers.map(escapeCsvCell).join(',')}\n${row.map(escapeCsvCell).join(',')}`;
}

export function buildShareAuditJsonPayload(params: {
  readonly name: string;
  readonly brand: string;
  readonly modelKey: string;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly isAutomatedBenchmark?: boolean;
  readonly expertScoreOrigin?: ExpertScoreOrigin | null;
  readonly authenticReviews: number;
  readonly minPriceVnd: number;
  readonly currency?: string | null;
  readonly offerCount: number;
  readonly keySpecLine?: string;
  readonly radarSignal?: RadarSignal | null;
  readonly locale?: string | null;
  readonly exportedAt?: string;
}) {
  const locale = normalizeShareAuditLocale(readSafeOwnProp(params, 'locale'));
  const rawName = readSafeOwnProp(params, 'name');
  const rawBrand = readSafeOwnProp(params, 'brand');
  const rawModelKey = readSafeOwnProp(params, 'modelKey');
  const rawKeySpecLine = readSafeOwnProp(params, 'keySpecLine');
  const rawCurrency = readSafeOwnProp(params, 'currency');
  const rawRadarSignal = readSafeOwnProp(params, 'radarSignal');
  const rawOrigin = readSafeOwnProp(params, 'expertScoreOrigin');
  const rawExportedAt = readSafeOwnProp(params, 'exportedAt');
  const isAutomatedBenchmark =
    readSafeOwnProp(params, 'isAutomatedBenchmark') === true;

  const {
    safeUserScore5,
    safeExpertScore10,
    safeAuthenticReviews,
    safeMinPriceVnd,
    safeOfferCount,
  } = normalizeShareAuditFields(params);
  const safeName = sanitizeShareAuditText(rawName, 160, locale);
  const safeBrand = sanitizeShareAuditText(rawBrand, 80, locale);
  const safeModelKey = sanitizeShareAuditText(rawModelKey, 120, locale);
  const safeKeySpecLine = rawKeySpecLine
    ? sanitizeShareAuditText(rawKeySpecLine, 240, locale)
    : '';
  const safeCurrency = normalizeShareAuditCurrency(rawCurrency);
  const safeRadarSignal = sanitizeShareAuditRadarSignal(rawRadarSignal);
  const safeExportedAt =
    sanitizeShareAuditText(rawExportedAt, 64, locale) ||
    new Date().toISOString();

  return {
    source: 'Rate product summary',
    exportedAt: safeExportedAt,
    product: {
      name: safeName,
      brand: safeBrand,
      modelKey: safeModelKey,
      userScore5: safeUserScore5 > 0 ? safeUserScore5 : null,
      expertScore10: safeExpertScore10,
      expertScoreOrigin:
        safeExpertScore10 === null
          ? null
          : rawOrigin === 'external_expert' ||
              rawOrigin === 'automated_benchmark' ||
              rawOrigin === 'mixed'
            ? rawOrigin
            : isAutomatedBenchmark
              ? 'automated_benchmark'
              : 'external_expert',
      authenticReviews: safeAuthenticReviews,
      currency: safeCurrency,
      minPrice: safeMinPriceVnd,
      minPriceVnd: safeMinPriceVnd,
      offerCount: safeOfferCount,
      keySpecLine: safeKeySpecLine || null,
      dealRadar: safeRadarSignal ? radarExportFields(safeRadarSignal) : null,
    },
  };
}

export function normalizeShareAuditFields(input: {
  readonly modelKey: string;
  readonly userScore5: number;
  readonly expertScore10: number | null;
  readonly authenticReviews: number;
  readonly minPriceVnd: number;
  readonly currency?: string | null;
  readonly offerCount: number;
}) {
  const rawUser = toSafeFiniteNonNeg(readSafeOwnProp(input, 'userScore5'));
  const safeUserScore5 =
    rawUser !== null && rawUser > 0 ? Math.min(5, rawUser) : 0;
  const rawExpert = toSafeFiniteNonNeg(readSafeOwnProp(input, 'expertScore10'));
  const safeExpertScore10 =
    rawExpert !== null && rawExpert > 0
      ? roundScore(Math.min(10, rawExpert <= 5 ? rawExpert * 2 : rawExpert), 1)
      : null;
  const rawReviews = toSafeFiniteNonNeg(
    readSafeOwnProp(input, 'authenticReviews')
  );
  const safeAuthenticReviews =
    rawReviews !== null && rawReviews > 0
      ? Math.min(10_000_000, Math.floor(rawReviews))
      : 0;
  const rawPrice = toSafeFiniteNonNeg(readSafeOwnProp(input, 'minPriceVnd'));
  const safeCurrency = normalizeShareAuditCurrency(
    readSafeOwnProp(input, 'currency')
  );
  const safeMinPriceVnd =
    rawPrice !== null && rawPrice > 0 && rawPrice <= MAX_VALID_VND_PRICE
      ? sanitizeCurrencyPriceValue(rawPrice, safeCurrency)
      : 0;
  const rawOffers = toSafeFiniteNonNeg(readSafeOwnProp(input, 'offerCount'));
  const safeOfferCount =
    rawOffers !== null && rawOffers > 0
      ? Math.min(10_000_000, Math.floor(rawOffers))
      : 0;
  const rawModelKey = readSafeOwnProp(input, 'modelKey');
  const normalizedModelKeyToken = (
    typeof rawModelKey === 'string'
      ? stripLoneSurrogates(rawModelKey).replace(CONTROL_CHARS_RE, '')
      : ''
  )
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-');
  const safeModelKeyToken =
    trimTrailingChars(
      trimOuterChars(normalizedModelKeyToken, '-').slice(0, 80),
      '-'
    ) || 'audit';

  return {
    safeUserScore5,
    safeExpertScore10,
    safeAuthenticReviews,
    safeMinPriceVnd,
    safeOfferCount,
    safeModelKeyToken,
  };
}

export default function ProductShareAuditButton({
  slug,
  name,
  brand,
  modelKey,
  userScore5,
  expertScore10,
  isAutomatedBenchmark = false,
  expertScoreOrigin,
  authenticReviews,
  minPriceVnd,
  currency,
  categorySlug,
  offerCount,
  keySpecLine,
  radarSignal,
}: ProductShareAuditButtonProps) {
  const rawT = useTranslations('productDetail');
  const t = (
    key: ShareAuditUiTranslatorKey,
    values?: Record<string, string | number>
  ): string => safeShareAuditTranslate(rawT, key, values);
  const locale = normalizeShareAuditLocale(useLocale());
  const [copiedMd, setCopiedMd] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const mountedRef = useRef(true);
  const copiedMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedUrlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedMdSeqRef = useRef(0);
  const copiedUrlSeqRef = useRef(0);
  const objectUrlRevokerRef = useRef<DeferredObjectUrlRevoker | null>(null);

  const clearCopiedMdTimer = () => {
    if (copiedMdTimerRef.current !== null) {
      clearTimeout(copiedMdTimerRef.current);
      copiedMdTimerRef.current = null;
    }
  };

  const clearCopiedUrlTimer = () => {
    if (copiedUrlTimerRef.current !== null) {
      clearTimeout(copiedUrlTimerRef.current);
      copiedUrlTimerRef.current = null;
    }
  };

  const getObjectUrlRevoker = () => {
    if (objectUrlRevokerRef.current === null) {
      objectUrlRevokerRef.current = createDeferredObjectUrlRevoker();
    }
    return objectUrlRevokerRef.current;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copiedMdSeqRef.current += 1;
      copiedUrlSeqRef.current += 1;
      clearCopiedMdTimer();
      clearCopiedUrlTimer();
      objectUrlRevokerRef.current?.flushAll();
    };
  }, []);

  const { safeModelKeyToken } = normalizeShareAuditFields({
    modelKey,
    userScore5,
    expertScore10,
    authenticReviews,
    minPriceVnd,
    currency,
    offerCount,
  });

  const handleCopyMarkdown = async () => {
    if (typeof window === 'undefined') return;
    await runGuardedShareAuditCopy(
      async () => {
        const clipboard = readSafeClipboard();
        if (!clipboard) return false;
        const md = buildShareAuditMarkdown({
          name,
          brand,
          modelKey,
          userScore5,
          expertScore10,
          isAutomatedBenchmark,
          authenticReviews,
          minPriceVnd,
          currency,
          categorySlug,
          offerCount,
          keySpecLine,
          radarSignal,
          url: readSafeCurrentShareAuditUrl(),
          locale,
          t,
        });
        if (!md) return false;
        return writeTextToClipboardWithTimeout(clipboard, md);
      },
      {
        mountedRef,
        seqRef: copiedMdSeqRef,
        timerRef: copiedMdTimerRef,
        setCopied: setCopiedMd,
        clearTimer: clearCopiedMdTimer,
        resetDelayMs: COPIED_MD_RESET_DELAY_MS,
      }
    );
  };

  const handleCopyLink = async () => {
    if (typeof window === 'undefined') return;
    await runGuardedShareAuditCopy(
      async () => {
        const clipboard = readSafeClipboard();
        if (!clipboard) return false;
        const safeUrl = parseSafeShareAuditUrl(readSafeWindowLocation().href);
        if (!safeUrl) return false;
        return writeTextToClipboardWithTimeout(clipboard, safeUrl);
      },
      {
        mountedRef,
        seqRef: copiedUrlSeqRef,
        timerRef: copiedUrlTimerRef,
        setCopied: setCopiedUrl,
        clearTimer: clearCopiedUrlTimer,
        resetDelayMs: COPIED_URL_RESET_DELAY_MS,
      }
    );
  };

  const handleDownloadProductCsv = () => {
    if (typeof window === 'undefined') return;
    try {
      const csvContent = buildShareAuditCsvContent({
        name,
        brand,
        modelKey,
        userScore5,
        expertScore10,
        isAutomatedBenchmark,
        authenticReviews,
        minPriceVnd,
        currency,
        offerCount,
        keySpecLine,
        radarSignal,
        locale,
        t,
      });
      if (!csvContent) return;
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      triggerShareAuditBlobDownload(
        blob,
        `rate-product-${safeModelKeyToken}.csv`,
        { revoker: getObjectUrlRevoker() }
      );
    } catch {
      // Ignore browser download / Blob API errors
    }
  };

  const handleDownloadProductJson = () => {
    if (typeof window === 'undefined') return;
    try {
      const payload = buildShareAuditJsonPayload({
        name,
        brand,
        modelKey,
        userScore5,
        expertScore10,
        isAutomatedBenchmark,
        expertScoreOrigin,
        authenticReviews,
        minPriceVnd,
        currency,
        offerCount,
        keySpecLine,
        radarSignal,
        locale,
      });
      const serialized = serializeShareAuditJson(payload);
      if (serialized === null) return;
      const blob = new Blob([serialized], {
        type: 'application/json;charset=utf-8;',
      });
      triggerShareAuditBlobDownload(
        blob,
        `rate-product-${safeModelKeyToken}.json`,
        { revoker: getObjectUrlRevoker() }
      );
    } catch {
      // Ignore browser download / Blob API errors
    }
  };

  const handleDownloadTruthCardPng = () => {
    if (typeof window === 'undefined') return;
    try {
      const loc = readSafeWindowLocation();
      const downloadUrl = resolveShareAuditOgDownloadUrl({
        slug,
        pathname: loc.pathname,
        search: loc.search,
        locale,
      });
      if (!downloadUrl) return;
      triggerShareAuditAnchorDownload(
        downloadUrl,
        `rate-truth-card-${safeModelKeyToken}-4x5.png`
      );
    } catch {
      // Ignore browser download errors
    }
  };

  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      <ExportMenu label={t('exportMenu')}>
        {(close) => (
          <>
            <button
              type="button"
              onClick={() => {
                handleDownloadTruthCardPng();
                close();
              }}
              title={t('shareAuditDownloadPngTitle')}
              data-testid="product-export-og-png-btn"
            >
              {t('shareAuditDownloadPngBtn')}
            </button>
            <button
              type="button"
              onClick={() => void handleCopyMarkdown()}
              title={t('shareAuditCopyMdTitle')}
            >
              {copiedMd ? t('shareAuditCopiedMdBtn') : t('shareAuditCopyMdBtn')}
            </button>
            <button
              type="button"
              onClick={() => {
                handleDownloadProductCsv();
                close();
              }}
              data-testid="product-export-csv-btn"
            >
              CSV
            </button>
            <button
              type="button"
              onClick={() => {
                handleDownloadProductJson();
                close();
              }}
              data-testid="product-export-json-btn"
            >
              JSON
            </button>
          </>
        )}
      </ExportMenu>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => void handleCopyLink()}
        title={t('shareAuditCopyLinkTitle')}
      >
        {copiedUrl ? t('shareAuditCopiedLinkBtn') : t('shareAuditCopyLinkBtn')}
      </Button>
    </div>
  );
}
