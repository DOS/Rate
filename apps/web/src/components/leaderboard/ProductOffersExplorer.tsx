'use client';

import '@/app/style/responsive-table.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  hasReviewRiskEvidence,
  merchantRiskTone,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import ExportMenu from '@/components/elementary/ExportMenu';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { localizeBankSavingsText } from '@/lib/bank-savings-locale';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  ProductUiIcon,
  type ProductUiIconName,
} from '@/components/product/ProductUiIcon';
import {
  discountVerdictCopy,
  type VerdictTranslator,
} from '@/lib/discount-verdict-copy';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';
import { MAX_VALID_VND_PRICE } from '@/lib/category-entity-slugs';
import {
  formatMerchantPricingRiskSummaryText,
  resolveMerchantPricingRisk,
} from '@/lib/merchant-pricing-risk';
import type {
  MasterProductPriceHistorySummary,
  MerchantOffer,
} from '@/lib/rate-domain';
import {
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  classifySellerChannel,
  detectProductOrigin,
  implausiblyLowOfferIds,
  isOfferImplausiblyLowAgainstInStock,
  normalizeOfferId,
  type ProductOrigin,
  type SellerChannel,
} from '@repo/shared-data/rules';
import {
  isOfferCurrent,
  isOfferNonNew,
  isOfferStale,
  isOfferUnavailable,
} from '@/lib/product-market-stats';
import { contentLang } from '@/lib/content-lang';
import ContentText from '@/components/elementary/ContentText';
import StarRating from '@/components/elementary/StarRating';
import {
  collapseWhitespace,
  formatDate,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainPercent,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import { trimOuterChars, trimTrailingChars } from '@/lib/string-trim';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import styles from './ProductOffersExplorer.module.css';

// A fixed zone, so the server render and the browser print the same day.
const OBSERVED_ON_FORMAT: Intl.DateTimeFormatOptions = {
  timeZone: 'Asia/Ho_Chi_Minh',
};

export const OFFERS_CLIPBOARD_WRITE_TIMEOUT_MS = 5_000;
export const OFFERS_COPIED_MD_RESET_DELAY_MS = 2_500;
export const OFFERS_OBJECT_URL_REVOKE_DELAY_MS = 1_000;

const MAX_EXPLORER_OFFERS = 10_000;
const UNSET = Symbol('unset');

export interface OfferStoreBrandTile {
  readonly key: string;
  readonly monogram: string;
  readonly badgeClass: string;
}

export interface OffersClipboardWriteLike {
  readonly writeText?: (text: string) => Promise<void> | void;
}

export interface GuardedOffersCopyController {
  readonly mountedRef: { readonly current: boolean };
  readonly seqRef: { current: number };
  readonly timerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly setCopied: (copied: boolean) => void;
  readonly clearTimer: () => void;
  readonly resetDelayMs: number;
}

export interface OffersDownloadAnchorLike {
  href: string;
  download: string;
  rel: string;
  click: () => void;
  remove?: () => void;
}

export interface OffersDownloadDocumentLike {
  readonly createElement: (tag: 'a') => OffersDownloadAnchorLike;
  readonly body?: {
    readonly appendChild?: (node: OffersDownloadAnchorLike) => unknown;
    readonly removeChild?: (node: OffersDownloadAnchorLike) => unknown;
  } | null;
}

export interface OffersDeferredObjectUrlRevoker {
  readonly schedule: (objectUrl: string) => void;
  readonly flushAll: () => void;
  readonly pendingCount: () => number;
}

interface ProductOffersExplorerProps {
  readonly productName: string;
  readonly productSlug: string;
  readonly offers: readonly MerchantOffer[];
  readonly byOffer: MasterProductPriceHistorySummary['byOffer'];
  readonly radarSignal?: RadarSignal | null;
  readonly storeBrandByPlatform?: Readonly<Record<string, OfferStoreBrandTile>>;
  readonly initialHighTrustOnly?: boolean;
  readonly initialOfficialVnaOnly?: boolean;
}

type TimeoutRaceResult<T> =
  | { readonly status: 'resolved'; readonly value: T }
  | { readonly status: 'rejected' }
  | { readonly status: 'timed_out' };

function normalizeClipboardTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return OFFERS_CLIPBOARD_WRITE_TIMEOUT_MS;
  }
  return Math.min(30_000, Math.max(10, Math.floor(raw)));
}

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

export function readSafeOffersClipboard(
  navOverride: unknown = UNSET
): OffersClipboardWriteLike | null {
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
    const writeText = (clipboard as { writeText?: unknown }).writeText;
    if (typeof writeText !== 'function') return null;
    return clipboard as OffersClipboardWriteLike;
  } catch {
    return null;
  }
}

export async function writeOffersTextToClipboardWithTimeout(
  clipboard: unknown,
  text: string,
  timeoutMs = OFFERS_CLIPBOARD_WRITE_TIMEOUT_MS
): Promise<boolean> {
  if (typeof text !== 'string' || !text) return false;
  if (!clipboard || typeof clipboard !== 'object') return false;
  let writeTextFn: OffersClipboardWriteLike['writeText'];
  try {
    const candidate = (clipboard as OffersClipboardWriteLike).writeText;
    if (typeof candidate === 'function') {
      writeTextFn = candidate;
    }
  } catch {
    return false;
  }
  if (typeof writeTextFn !== 'function') return false;

  const safeTimeoutMs = normalizeClipboardTimeoutMs(timeoutMs);
  let writePromise: Promise<unknown>;
  try {
    writePromise = Promise.resolve(writeTextFn.call(clipboard, text));
  } catch {
    return false;
  }
  const result = await raceWithTimeout(writePromise, safeTimeoutMs);
  return result.status === 'resolved';
}

export async function runGuardedOffersCopy(
  performCopy: () => Promise<boolean>,
  controller: GuardedOffersCopyController
): Promise<boolean> {
  const seq = controller.seqRef.current + 1;
  controller.seqRef.current = seq;
  controller.clearTimer();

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
  const safeDelay =
    typeof controller.resetDelayMs === 'number' &&
    Number.isFinite(controller.resetDelayMs) &&
    controller.resetDelayMs >= 0
      ? Math.min(60_000, Math.floor(controller.resetDelayMs))
      : OFFERS_COPIED_MD_RESET_DELAY_MS;
  try {
    controller.timerRef.current = setTimeout(() => {
      controller.timerRef.current = null;
      if (controller.mountedRef.current && controller.seqRef.current === seq) {
        controller.setCopied(false);
      }
    }, safeDelay);
  } catch {
    controller.timerRef.current = null;
  }
  return true;
}

export function createOffersDeferredObjectUrlRevoker(options?: {
  readonly delayMs?: number;
  readonly revokeObjectURL?: (objectUrl: string) => void;
}): OffersDeferredObjectUrlRevoker {
  const pending = new Map<ReturnType<typeof setTimeout>, string>();
  const delayMs =
    typeof options?.delayMs === 'number' &&
    Number.isFinite(options.delayMs) &&
    options.delayMs >= 0
      ? Math.min(60_000, Math.floor(options.delayMs))
      : OFFERS_OBJECT_URL_REVOKE_DELAY_MS;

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

export function triggerOffersBlobDownload(
  content: string,
  mimeType: string,
  filename: string,
  options?: {
    readonly document?: OffersDownloadDocumentLike;
    readonly BlobCtor?: typeof Blob;
    readonly createObjectURL?: (blob: Blob) => string;
    readonly revokeObjectURL?: (objectUrl: string) => void;
    readonly revoker?: OffersDeferredObjectUrlRevoker;
  }
): boolean {
  if (
    typeof content !== 'string' ||
    typeof mimeType !== 'string' ||
    !mimeType.trim() ||
    typeof filename !== 'string' ||
    !filename.trim()
  ) {
    return false;
  }

  let BlobCtor: typeof Blob | undefined;
  try {
    BlobCtor =
      options && Object.hasOwn(options, 'BlobCtor')
        ? options.BlobCtor
        : typeof Blob === 'function'
          ? Blob
          : undefined;
  } catch {
    return false;
  }
  if (typeof BlobCtor !== 'function') return false;

  let doc: OffersDownloadDocumentLike | undefined;
  let createElementFn: OffersDownloadDocumentLike['createElement'] | undefined;
  try {
    doc =
      options && Object.hasOwn(options, 'document')
        ? options.document
        : typeof document !== 'undefined'
          ? (document as unknown as OffersDownloadDocumentLike)
          : undefined;
    if (doc && typeof doc.createElement === 'function') {
      createElementFn = doc.createElement;
    }
  } catch {
    return false;
  }
  if (!doc || typeof createElementFn !== 'function') {
    return false;
  }

  let body: OffersDownloadDocumentLike['body'] = null;
  let appendChildFn: ((node: OffersDownloadAnchorLike) => unknown) | undefined;
  try {
    body = doc.body ?? null;
    if (body && typeof body.appendChild === 'function') {
      appendChildFn = body.appendChild;
    }
  } catch {
    return false;
  }
  if (!body || typeof appendChildFn !== 'function') {
    return false;
  }

  let createUrl: ((blob: Blob) => string) | null = null;
  try {
    if (options && Object.hasOwn(options, 'createObjectURL')) {
      createUrl =
        typeof options.createObjectURL === 'function'
          ? options.createObjectURL
          : null;
    } else {
      createUrl =
        typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? (blob: Blob) => URL.createObjectURL(blob)
          : null;
    }
  } catch {
    return false;
  }
  if (!createUrl) return false;

  let objectUrl: string | null = null;
  let anchor: OffersDownloadAnchorLike | null = null;
  let appended = false;
  let scheduledDeferredRevoke = false;
  try {
    const blob = new BlobCtor([content], { type: mimeType });
    objectUrl = createUrl(blob);
    if (typeof objectUrl !== 'string' || !objectUrl) return false;
    anchor = createElementFn.call(doc, 'a');
    if (!anchor || typeof anchor.click !== 'function') return false;
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.rel = 'noopener';
    appendChildFn.call(body, anchor);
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
    if (anchor && appended) {
      try {
        if (typeof anchor.remove === 'function') {
          anchor.remove();
        } else if (typeof body.removeChild === 'function') {
          body.removeChild(anchor);
        }
      } catch {
        // Ignore DOM cleanup errors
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

export function safeInvokeExplorerCallback(cb: unknown): void {
  if (typeof cb !== 'function') return;
  try {
    (cb as () => unknown)();
  } catch {
    // Ignore callback errors
  }
}

function normalizeExplorerLocale(rawLocale: unknown): string {
  if (typeof rawLocale !== 'string') return 'vi';
  const cleaned = stripLoneSurrogates(rawLocale)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  return cleaned || 'vi';
}

function readSafeStringProp(obj: unknown, key: string): string {
  const raw = readSafeOwnProp(obj, key);
  return typeof raw === 'string' ? raw : '';
}

function readSafeMerchant(offer: unknown): Record<string, unknown> | null {
  const raw = readSafeOwnProp(offer, 'merchant');
  return isPlainRecord(raw) ? raw : null;
}

function safeIsOfferCurrent(offer: MerchantOffer): boolean {
  try {
    return isOfferCurrent(offer);
  } catch {
    return false;
  }
}

function safeIsOfferNonNew(offer: MerchantOffer): boolean {
  try {
    return isOfferNonNew(offer);
  } catch {
    return false;
  }
}

function safeIsOfferUnavailable(
  offer: Pick<MerchantOffer, 'price_current' | 'availability'>
): boolean {
  try {
    return isOfferUnavailable(offer);
  } catch {
    return false;
  }
}

function safeIsOfferStale(offer: MerchantOffer): boolean {
  try {
    return isOfferStale(offer);
  } catch {
    return false;
  }
}

function safeImplausiblyLowOfferIds(
  inStockOffers: readonly Pick<MerchantOffer, 'id' | 'price_current'>[]
): ReadonlySet<string> {
  try {
    return implausiblyLowOfferIds(inStockOffers);
  } catch {
    return new Set<string>();
  }
}

function safeDetectProductOrigin(title: unknown): ProductOrigin {
  if (typeof title !== 'string') return 'unknown';
  try {
    return detectProductOrigin(title);
  } catch {
    return 'unknown';
  }
}

function safeClassifySellerChannel(params: {
  platform: string;
  isOfficial: boolean;
  merchantName: string;
  title: string;
}): SellerChannel {
  try {
    return classifySellerChannel(params);
  } catch {
    return 'independent_shop';
  }
}

function safeHasReviewRiskEvidence(breakdown: unknown): boolean {
  try {
    return hasReviewRiskEvidence(
      breakdown as MerchantOffer['merchant']['review_risk_breakdown']
    );
  } catch {
    return false;
  }
}

function safeRadarCsvCells(radar: RadarSignal | null | undefined): string[] {
  try {
    return radarCsvCells(radar);
  } catch {
    return radarCsvCells(null);
  }
}

function safeRadarExportFields(radar: RadarSignal | null | undefined) {
  try {
    return radarExportFields(radar);
  } catch {
    return radarExportFields(null);
  }
}

function safeRadarMarkdownCell(
  radar: RadarSignal | null | undefined,
  locale: string
): string {
  try {
    return radarMarkdownCell(radar, locale);
  } catch {
    return '-';
  }
}

function safeDiscountVerdictCopy(
  tVerdict: VerdictTranslator,
  analysis: MasterProductPriceHistorySummary['byOffer'][string],
  locale: string
): { readonly label: string; readonly explanation: string } {
  try {
    return discountVerdictCopy(tVerdict, analysis, locale);
  } catch {
    return { label: '-', explanation: '' };
  }
}

export function collectSafeExplorerOffers(offers: unknown): MerchantOffer[] {
  const out: MerchantOffer[] = [];
  forEachOwnArrayEntry(offers, MAX_EXPLORER_OFFERS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const rawPlatform = readSafeOwnProp(entry, 'platform');
    if (typeof rawPlatform !== 'string' || !rawPlatform.trim()) return;
    const rawMerchant = readSafeOwnProp(entry, 'merchant');
    if (!isPlainRecord(rawMerchant)) return;
    out.push(entry as unknown as MerchantOffer);
  });
  return out;
}

export function resolveExplorerStoreBrandTile(
  storeBrandByPlatform: unknown,
  platform: unknown
): OfferStoreBrandTile | null {
  if (
    !isPlainRecord(storeBrandByPlatform) ||
    typeof platform !== 'string' ||
    !platform ||
    UNSAFE_OBJECT_KEYS.has(platform.toLowerCase())
  ) {
    return null;
  }
  const candidate = readSafeOwnProp(storeBrandByPlatform, platform);
  if (!isPlainRecord(candidate)) return null;
  const key = readSafeOwnProp(candidate, 'key');
  const monogram = readSafeOwnProp(candidate, 'monogram');
  const badgeClass = readSafeOwnProp(candidate, 'badgeClass');
  if (
    typeof key !== 'string' ||
    typeof monogram !== 'string' ||
    typeof badgeClass !== 'string'
  ) {
    return null;
  }
  return { key, monogram, badgeClass };
}

/**
 * A marketplace listing title as shown. A bank-savings listing
 * (`BIDV VND Savings (12 tháng)`) reads its Vietnamese tenor and channel words
 * in the page language, like the name above it (DOS/Rate#2635); every other
 * title stays as the seller wrote it.
 */
function listingTitle(title: unknown, locale: string): string {
  if (typeof title !== 'string') return '';
  if (!/savings|tiết\s+kiệm/iu.test(title)) return title;
  try {
    return localizeBankSavingsText(title, locale);
  } catch {
    return title;
  }
}

export type OfferSortKey = 'price_asc' | 'trust_desc' | 'discount_desc';

export function parseStrictOfferNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && !Object.is(value, -0) ? value : null;
  }
  if (typeof value !== 'string') return null;
  const parsed = parseSafeDecimalNumber(value);
  if (parsed === null) return null;
  if (parsed === 0 && value.trim().startsWith('-')) return null;
  return normalizeZero(parsed);
}

function parseValidOriginalOfferPrice(
  priceOriginal: unknown,
  parsedCurrentPrice: number | null
): number | null {
  if (
    parsedCurrentPrice === null ||
    parsedCurrentPrice <= 0 ||
    parsedCurrentPrice > MAX_VALID_VND_PRICE
  ) {
    return null;
  }
  const orig = parseStrictOfferNumber(priceOriginal);
  if (
    orig === null ||
    orig <= parsedCurrentPrice ||
    orig > MAX_VALID_VND_PRICE
  ) {
    return null;
  }
  return orig;
}

export function computeMerchantTrustScore(riskScore: unknown): number {
  const num = parseStrictOfferNumber(riskScore);
  const clampedRisk =
    num !== null ? Math.max(0, Math.min(100, Math.round(num))) : 0;
  return normalizeZero(100 - clampedRisk);
}

/**
 * An offer seller's trust, or null when the seller has no score at all: no
 * DOSafe score and no stored review score (DOS/Rate#1484). Never 100 from no data.
 */
export function offerTrustScore(riskScore: unknown): number | null {
  const num = parseStrictOfferNumber(riskScore);
  if (num === null) return null;
  return computeMerchantTrustScore(num);
}

export function offerRiskTone(riskScore: unknown): MerchantRiskTone | null {
  const trust = offerTrustScore(riskScore);
  if (trust == null) return null;
  return merchantRiskTone(100 - trust);
}

export function offerTrustBadgeVariant(
  riskScore: unknown
): NonNullable<BadgeProps['variant']> {
  const tone = offerRiskTone(riskScore);
  if (tone == null) return 'secondary';
  if (tone === 'good') return 'success';
  if (tone === 'warn') return 'warning';
  return 'danger';
}

export function hasPositiveOfferPrice(price: unknown): boolean {
  const num = parseStrictOfferNumber(price);
  return num !== null && num > 0 && num <= MAX_VALID_VND_PRICE;
}

export function buildExplorerInspectHref(
  safeOfferUrl: string,
  priceCurrent: unknown
): string {
  const safeUrl =
    typeof safeOfferUrl === 'string' ? stripLoneSurrogates(safeOfferUrl) : '';
  const base = `/inspect?q=${encodeURIComponent(safeUrl)}`;
  const parsedPrice = parseStrictOfferNumber(priceCurrent);
  if (
    parsedPrice === null ||
    parsedPrice <= 0 ||
    parsedPrice > MAX_VALID_VND_PRICE
  ) {
    return base;
  }
  return `${base}&price=${Math.round(parsedPrice)}`;
}

export function sanitizeOfferRiskScore100(value: unknown): number {
  const num = parseStrictOfferNumber(value);
  if (num === null || num <= 0) return 0;
  return Math.min(100, Math.round(num));
}

// Defensive: a score that is not a usable number renders as "-" rather than
// "0", so malformed data never reads as "no risk".
export function formatOfferRiskScore100(value: unknown): string {
  const num = parseStrictOfferNumber(value);
  if (num === null) return '-';
  return String(sanitizeOfferRiskScore100(num));
}

// The CSV leaves a missing score empty where the UI shows "-" (#1099).
export function offerRiskScoreCsvCell(value: unknown): string {
  const formatted = formatOfferRiskScore100(value);
  return formatted === '-' ? '' : formatted;
}

export function isSafeExternalOfferUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  if (HAS_LONE_SURROGATE_RE.test(url)) return false;
  const trimmed = url.trim();
  if (HAS_CONTROL_CHAR_RE.test(trimmed)) return false;
  if (!trimmed || trimmed.length > 2048 || !/^https?:\/\//i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function sanitizeOffersMarkdownCell(
  value: unknown,
  locale?: string | null
): string {
  if (typeof value !== 'string') return '-';
  const noSurrogates = stripLoneSurrogates(value);
  const cleaned = sliceUtf16Safe(
    collapseWhitespace(
      noSurrogates.replace(CONTROL_CHARS_RE, ' ').replace(/\|/g, '-'),
      locale
    ).trim(),
    180
  ).trim();
  return cleaned || '-';
}

export function sanitizeOffersFileToken(value: unknown): string {
  if (typeof value !== 'string') return 'audit';
  const noSurrogates = stripLoneSurrogates(value);
  const collapsed = noSurrogates
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-');
  const cleaned = trimTrailingChars(
    trimOuterChars(collapsed, '-').slice(0, 120),
    '-'
  );
  return cleaned || 'audit';
}

export function isExplorerOfferImplausiblyLow(
  offer: Pick<MerchantOffer, 'id' | 'price_current' | 'availability'>,
  inStockOffers: readonly Pick<MerchantOffer, 'id' | 'price_current'>[],
  implausibleOfferIds: ReadonlySet<string>
): boolean {
  if (!isPlainRecord(offer)) return false;
  const safeInStock = Array.isArray(inStockOffers) ? inStockOffers : [];
  const safeIds =
    implausibleOfferIds && typeof implausibleOfferIds.has === 'function'
      ? implausibleOfferIds
      : new Set<string>();
  try {
    return isOfferImplausiblyLowAgainstInStock(offer, safeInStock, safeIds);
  } catch {
    return false;
  }
}

function lookupSafeByOfferAnalysis(
  byOffer: unknown,
  key: unknown
): MasterProductPriceHistorySummary['byOffer'][string] | null {
  if (
    !isPlainRecord(byOffer) ||
    typeof key !== 'string' ||
    !key ||
    UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  ) {
    return null;
  }
  const candidate = readSafeOwnProp(byOffer, key);
  return isPlainRecord(candidate)
    ? (candidate as unknown as MasterProductPriceHistorySummary['byOffer'][string])
    : null;
}

export function resolveExplorerOfferDiscountAnalysis(
  offer: Pick<MerchantOffer, 'id' | 'price_current' | 'availability'>,
  byOffer: MasterProductPriceHistorySummary['byOffer'] | null | undefined,
  inStockOffers: readonly Pick<MerchantOffer, 'id' | 'price_current'>[],
  implausibleOfferIds: ReadonlySet<string>
): MasterProductPriceHistorySummary['byOffer'][string] | null {
  if (!isPlainRecord(offer)) return null;
  if (!hasPositiveOfferPrice(readSafeOwnProp(offer, 'price_current'))) {
    return null;
  }
  if (
    isExplorerOfferImplausiblyLow(offer, inStockOffers, implausibleOfferIds)
  ) {
    return null;
  }
  const rawOfferId = readSafeOwnProp(offer, 'id');
  if (typeof rawOfferId !== 'string' || !rawOfferId) return null;

  let canonicalId = '';
  try {
    const normalized = normalizeOfferId(rawOfferId);
    canonicalId = typeof normalized === 'string' ? normalized : '';
  } catch {
    canonicalId = '';
  }

  const raw =
    lookupSafeByOfferAnalysis(byOffer, rawOfferId) ??
    (canonicalId ? lookupSafeByOfferAnalysis(byOffer, canonicalId) : null);
  if (!raw) return null;
  const verdict = readSafeOwnProp(raw, 'verdict');
  if (
    safeIsOfferUnavailable(offer) &&
    verdict !== 'fake_discount' &&
    verdict !== 'suspicious_discount'
  ) {
    return null;
  }
  return raw;
}

export function resolveExplorerMarkdownVerdictCell(params: {
  offer: Pick<MerchantOffer, 'price_current' | 'availability'>;
  isBait: boolean;
  analysis: MasterProductPriceHistorySummary['byOffer'][string] | null;
  t: (
    key:
      | 'offersImplausiblyLowBadge'
      | 'offersDiscontinuedBadge'
      | 'offersUnavailableBadge'
  ) => string;
  tVerdict: VerdictTranslator;
  locale: string;
}): string {
  const { offer, isBait, analysis, t, tVerdict, locale } = params;
  if (isBait) return t('offersImplausiblyLowBadge');
  if (analysis)
    return safeDiscountVerdictCopy(tVerdict, analysis, locale).label;
  if (safeIsOfferUnavailable(offer)) {
    return readSafeOwnProp(offer, 'availability') === 'discontinued'
      ? t('offersDiscontinuedBadge')
      : t('offersUnavailableBadge');
  }
  return hasPositiveOfferPrice(readSafeOwnProp(offer, 'price_current'))
    ? tVerdict('labelNormal')
    : '-';
}

export function resolveExplorerExportVerdictCode(
  offer: Pick<MerchantOffer, 'price_current' | 'availability'>,
  isBait: boolean,
  analysis: MasterProductPriceHistorySummary['byOffer'][string] | null
): string {
  if (isBait) return 'implausibly_low';
  if (analysis) {
    const verdict = readSafeOwnProp(analysis, 'verdict');
    if (typeof verdict === 'string' && verdict) return verdict;
  }
  if (safeIsOfferUnavailable(offer)) {
    return readSafeOwnProp(offer, 'availability') === 'discontinued'
      ? 'discontinued'
      : 'out_of_stock';
  }
  return hasPositiveOfferPrice(readSafeOwnProp(offer, 'price_current'))
    ? 'normal'
    : 'insufficient_data';
}

export function computeOffersPriceSpreadAudit(
  offers: readonly MerchantOffer[],
  implausibleOfferIds?: ReadonlySet<string>
) {
  const safeOffers = collectSafeExplorerOffers(offers);
  if (safeOffers.length < 2) return null;
  const inStockOffers = safeOffers.filter(
    (o) => safeIsOfferCurrent(o) && !safeIsOfferNonNew(o)
  );
  const effectiveBaitIds =
    implausibleOfferIds ?? safeImplausiblyLowOfferIds(inStockOffers);
  const valid = inStockOffers.filter((o) => {
    const p = parseStrictOfferNumber(readSafeOwnProp(o, 'price_current'));
    return (
      p !== null &&
      p > 0 &&
      p <= MAX_VALID_VND_PRICE &&
      !isExplorerOfferImplausiblyLow(o, inStockOffers, effectiveBaitIds)
    );
  });
  if (valid.length < 2) return null;
  const sorted = [...valid].sort((a, b) => {
    const pa = parseStrictOfferNumber(readSafeOwnProp(a, 'price_current')) ?? 0;
    const pb = parseStrictOfferNumber(readSafeOwnProp(b, 'price_current')) ?? 0;
    return pa - pb;
  });
  const cheapest = sorted[0]!;
  const priciest = sorted[sorted.length - 1]!;
  const cheapestPrice =
    parseStrictOfferNumber(readSafeOwnProp(cheapest, 'price_current')) ?? 0;
  const priciestPrice =
    parseStrictOfferNumber(readSafeOwnProp(priciest, 'price_current')) ?? 0;
  const spreadVnd = Math.max(0, priciestPrice - cheapestPrice);
  if (spreadVnd <= 0 || cheapestPrice <= 0) return null;
  const spreadPct = Number(((spreadVnd / cheapestPrice) * 100).toFixed(1));
  return {
    cheapest,
    priciest,
    spreadVnd,
    spreadPct,
    platformCount: new Set(
      valid
        .map((o) => readSafeStringProp(o, 'platform').toLowerCase())
        .filter(Boolean)
    ).size,
  };
}

export type OffersMarkdownTranslatorKey =
  | 'offersImplausiblyLowBadge'
  | 'offersDiscontinuedBadge'
  | 'offersUnavailableBadge'
  | 'offersTrustBadgeNoData'
  | 'offersMdRadarPrefix'
  | 'offersMdSpreadLine';

export function buildOffersMarkdown(params: {
  readonly productName: string;
  readonly offers: readonly MerchantOffer[];
  readonly inStockOffers?: readonly Pick<
    MerchantOffer,
    'id' | 'price_current'
  >[];
  readonly implausibleOfferIds?: ReadonlySet<string>;
  readonly byOffer?: MasterProductPriceHistorySummary['byOffer'] | null;
  readonly radarSignal?: RadarSignal | null;
  readonly priceSpreadAudit?: ReturnType<typeof computeOffersPriceSpreadAudit>;
  readonly locale?: string | null;
  readonly t: (
    key: OffersMarkdownTranslatorKey,
    values?: Record<string, string | number>
  ) => string;
  readonly tVerdict: VerdictTranslator;
}): string {
  const locale = normalizeExplorerLocale(params.locale);
  const safeOffers = collectSafeExplorerOffers(params.offers);
  const resolvedInStock =
    params.inStockOffers ??
    (() => {
      const s = safeOffers.filter((o) => safeIsOfferCurrent(o));
      return s.length > 0 ? s : safeOffers;
    })();
  const resolvedImplausibleIds =
    params.implausibleOfferIds ?? safeImplausiblyLowOfferIds(resolvedInStock);
  const resolvedSpreadAudit =
    params.priceSpreadAudit === undefined
      ? computeOffersPriceSpreadAudit(safeOffers, resolvedImplausibleIds)
      : params.priceSpreadAudit;

  const headers = [
    'Platform',
    'Merchant',
    'Official Mall',
    'Trust Score',
    'Current Price (VND)',
    'Original Price (VND)',
    'Price Verdict',
  ];
  const sep = headers.map(() => '---');
  const rows = safeOffers.map((o) => {
    const merchant = readSafeMerchant(o);
    const trust = offerTrustScore(readSafeOwnProp(merchant, 'risk_score'));
    const isBait = isExplorerOfferImplausiblyLow(
      o,
      resolvedInStock,
      resolvedImplausibleIds
    );
    const analysis = resolveExplorerOfferDiscountAnalysis(
      o,
      params.byOffer,
      resolvedInStock,
      resolvedImplausibleIds
    );
    const parsedCurrentPrice = parseStrictOfferNumber(
      readSafeOwnProp(o, 'price_current')
    );
    const hasValidCurrentPrice =
      parsedCurrentPrice !== null &&
      parsedCurrentPrice > 0 &&
      parsedCurrentPrice <= MAX_VALID_VND_PRICE;
    const parsedOrigPrice = parseValidOriginalOfferPrice(
      readSafeOwnProp(o, 'price_original'),
      hasValidCurrentPrice ? parsedCurrentPrice : null
    );
    const currency = readSafeOwnProp(o, 'currency');
    const verdictCell = resolveExplorerMarkdownVerdictCell({
      offer: o,
      isBait,
      analysis,
      t: params.t,
      tVerdict: params.tVerdict,
      locale,
    });
    return [
      sanitizeOffersMarkdownCell(
        readSafeStringProp(o, 'platform').toUpperCase(),
        locale
      ),
      sanitizeOffersMarkdownCell(readSafeStringProp(merchant, 'name'), locale),
      readSafeOwnProp(merchant, 'is_official') ? 'Yes' : 'No',
      trust == null
        ? params.t('offersTrustBadgeNoData')
        : formatPercent(trust, locale),
      hasValidCurrentPrice
        ? currency === 'PCT'
          ? formatListingPrice(
              sanitizeCurrencyPriceValue(parsedCurrentPrice, currency),
              currency,
              locale
            )
          : formatPriceVnd(Math.round(parsedCurrentPrice), locale)
        : '-',
      parsedOrigPrice !== null
        ? currency === 'PCT'
          ? formatListingPrice(
              sanitizeCurrencyPriceValue(parsedOrigPrice, currency),
              currency,
              locale
            )
          : formatPriceVnd(Math.round(parsedOrigPrice), locale)
        : '-',
      sanitizeOffersMarkdownCell(verdictCell, locale),
    ];
  });

  const radarLine = params.radarSignal
    ? params.t('offersMdRadarPrefix', {
        signal: safeRadarMarkdownCell(params.radarSignal, locale),
      })
    : '';
  const spreadLine = resolvedSpreadAudit
    ? params.t('offersMdSpreadLine', {
        count: resolvedSpreadAudit.platformCount,
        spreadVnd: formatNumber(resolvedSpreadAudit.spreadVnd, locale),
        spreadPct: formatPlainPercent(resolvedSpreadAudit.spreadPct, locale),
        cheapestPlatform: sanitizeOffersMarkdownCell(
          readSafeStringProp(
            resolvedSpreadAudit.cheapest,
            'platform'
          ).toUpperCase(),
          locale
        ),
        cheapestMerchant: sanitizeOffersMarkdownCell(
          readSafeStringProp(
            readSafeMerchant(resolvedSpreadAudit.cheapest),
            'name'
          ),
          locale
        ),
        priciestPlatform: sanitizeOffersMarkdownCell(
          readSafeStringProp(
            resolvedSpreadAudit.priciest,
            'platform'
          ).toUpperCase(),
          locale
        ),
      })
    : '';

  return [
    `### 🛡️ Rate cross-store price check: ${sanitizeOffersMarkdownCell(params.productName, locale)}`,
    radarLine + spreadLine,
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

export function buildOffersCsvContent(params: {
  readonly offers: readonly MerchantOffer[];
  readonly inStockOffers?: readonly Pick<
    MerchantOffer,
    'id' | 'price_current'
  >[];
  readonly implausibleOfferIds?: ReadonlySet<string>;
  readonly byOffer?: MasterProductPriceHistorySummary['byOffer'] | null;
  readonly radarSignal?: RadarSignal | null;
}): string {
  const safeOffers = collectSafeExplorerOffers(params.offers);
  const resolvedInStock =
    params.inStockOffers ??
    (() => {
      const s = safeOffers.filter((o) => safeIsOfferCurrent(o));
      return s.length > 0 ? s : safeOffers;
    })();
  const resolvedImplausibleIds =
    params.implausibleOfferIds ?? safeImplausiblyLowOfferIds(resolvedInStock);
  const escapeCsv = escapeCsvCell;
  const headers = [
    'OfferID',
    'Platform',
    'MerchantName',
    'IsOfficialMall',
    'TrustScorePercent',
    'DosafeRiskScore',
    'CombinedRiskScore',
    'ReviewRiskScore',
    'PriceCurrentVND',
    'PriceOriginalVND',
    'PriceVerdict',
    'OfferURL',
    ...(params.radarSignal ? RADAR_CSV_HEADERS : []),
  ];
  const rows = safeOffers.map((o) => {
    const merchant = readSafeMerchant(o);
    const trust = offerTrustScore(readSafeOwnProp(merchant, 'risk_score'));
    const isBait = isExplorerOfferImplausiblyLow(
      o,
      resolvedInStock,
      resolvedImplausibleIds
    );
    const analysis = resolveExplorerOfferDiscountAnalysis(
      o,
      params.byOffer,
      resolvedInStock,
      resolvedImplausibleIds
    );
    const parsedCurrentPrice = parseStrictOfferNumber(
      readSafeOwnProp(o, 'price_current')
    );
    const hasValidCurrentPrice =
      parsedCurrentPrice !== null &&
      parsedCurrentPrice > 0 &&
      parsedCurrentPrice <= MAX_VALID_VND_PRICE;
    const parsedOrigPrice = parseValidOriginalOfferPrice(
      readSafeOwnProp(o, 'price_original'),
      hasValidCurrentPrice ? parsedCurrentPrice : null
    );
    const rawUrl = readSafeOwnProp(o, 'url');
    return [
      readSafeStringProp(o, 'id'),
      readSafeStringProp(o, 'platform'),
      readSafeStringProp(merchant, 'name'),
      readSafeOwnProp(merchant, 'is_official') ? 'true' : 'false',
      trust == null ? '' : String(trust),
      offerRiskScoreCsvCell(readSafeOwnProp(merchant, 'dosafe_risk_score')),
      offerRiskScoreCsvCell(readSafeOwnProp(merchant, 'risk_score')),
      safeHasReviewRiskEvidence(
        readSafeOwnProp(merchant, 'review_risk_breakdown')
      )
        ? offerRiskScoreCsvCell(readSafeOwnProp(merchant, 'review_risk_score'))
        : '',
      hasValidCurrentPrice ? String(Math.round(parsedCurrentPrice)) : '',
      parsedOrigPrice !== null ? String(Math.round(parsedOrigPrice)) : '',
      resolveExplorerExportVerdictCode(o, isBait, analysis),
      isSafeExternalOfferUrl(rawUrl) && typeof rawUrl === 'string'
        ? rawUrl.trim()
        : '',
      ...(params.radarSignal ? safeRadarCsvCells(params.radarSignal) : []),
    ];
  });

  return (
    '\uFEFF' +
    [
      headers.map(escapeCsv).join(','),
      ...rows.map((r) => r.map(escapeCsv).join(',')),
    ].join('\r\n')
  );
}

export function buildOffersJsonPayload(params: {
  readonly productSlug: string;
  readonly productName: string;
  readonly offers: readonly MerchantOffer[];
  readonly inStockOffers?: readonly Pick<
    MerchantOffer,
    'id' | 'price_current'
  >[];
  readonly implausibleOfferIds?: ReadonlySet<string>;
  readonly byOffer?: MasterProductPriceHistorySummary['byOffer'] | null;
  readonly radarSignal?: RadarSignal | null;
  readonly priceSpreadAudit?: ReturnType<typeof computeOffersPriceSpreadAudit>;
  readonly exportedAt?: string;
}) {
  const safeOffers = collectSafeExplorerOffers(params.offers);
  const resolvedInStock =
    params.inStockOffers ??
    (() => {
      const s = safeOffers.filter((o) => safeIsOfferCurrent(o));
      return s.length > 0 ? s : safeOffers;
    })();
  const resolvedImplausibleIds =
    params.implausibleOfferIds ?? safeImplausiblyLowOfferIds(resolvedInStock);
  const resolvedSpreadAudit =
    params.priceSpreadAudit === undefined
      ? computeOffersPriceSpreadAudit(safeOffers, resolvedImplausibleIds)
      : params.priceSpreadAudit;

  return {
    source: 'Rate Cross-Platform Offers Explorer',
    productSlug:
      typeof params.productSlug === 'string' ? params.productSlug : '',
    productName:
      typeof params.productName === 'string' ? params.productName : '',
    exportedAt:
      typeof params.exportedAt === 'string'
        ? params.exportedAt
        : new Date().toISOString(),
    offerCount: safeOffers.length,
    dealRadar: params.radarSignal
      ? safeRadarExportFields(params.radarSignal)
      : null,
    priceSpreadAudit: resolvedSpreadAudit
      ? {
          spreadVnd: resolvedSpreadAudit.spreadVnd,
          spreadPct: resolvedSpreadAudit.spreadPct,
          cheapestPlatform: readSafeStringProp(
            resolvedSpreadAudit.cheapest,
            'platform'
          ),
          cheapestMerchantName: readSafeStringProp(
            readSafeMerchant(resolvedSpreadAudit.cheapest),
            'name'
          ),
          minPriceVnd:
            parseStrictOfferNumber(
              readSafeOwnProp(resolvedSpreadAudit.cheapest, 'price_current')
            ) ?? 0,
          priciestPlatform: readSafeStringProp(
            resolvedSpreadAudit.priciest,
            'platform'
          ),
          priciestMerchantName: readSafeStringProp(
            readSafeMerchant(resolvedSpreadAudit.priciest),
            'name'
          ),
          maxPriceVnd:
            parseStrictOfferNumber(
              readSafeOwnProp(resolvedSpreadAudit.priciest, 'price_current')
            ) ?? 0,
        }
      : null,
    offers: safeOffers.map((o) => {
      const merchant = readSafeMerchant(o);
      const isBait = isExplorerOfferImplausiblyLow(
        o,
        resolvedInStock,
        resolvedImplausibleIds
      );
      const analysis = resolveExplorerOfferDiscountAnalysis(
        o,
        params.byOffer,
        resolvedInStock,
        resolvedImplausibleIds
      );
      const parsedCurrentPrice = parseStrictOfferNumber(
        readSafeOwnProp(o, 'price_current')
      );
      const hasValidCurrentPrice =
        parsedCurrentPrice !== null &&
        parsedCurrentPrice > 0 &&
        parsedCurrentPrice <= MAX_VALID_VND_PRICE;
      const parsedOrigPrice = parseValidOriginalOfferPrice(
        readSafeOwnProp(o, 'price_original'),
        hasValidCurrentPrice ? parsedCurrentPrice : null
      );
      const rawUrl = readSafeOwnProp(o, 'url');
      return {
        id: readSafeStringProp(o, 'id'),
        platform: readSafeStringProp(o, 'platform'),
        merchantName: readSafeStringProp(merchant, 'name'),
        isOfficialMall: Boolean(readSafeOwnProp(merchant, 'is_official')),
        trustScorePercent: offerTrustScore(
          readSafeOwnProp(merchant, 'risk_score')
        ),
        priceCurrentVnd: hasValidCurrentPrice
          ? Math.round(parsedCurrentPrice)
          : null,
        priceOriginalVnd:
          parsedOrigPrice !== null ? Math.round(parsedOrigPrice) : null,
        verdict: resolveExplorerExportVerdictCode(o, isBait, analysis),
        implausiblyLow: isBait,
        url:
          isSafeExternalOfferUrl(rawUrl) && typeof rawUrl === 'string'
            ? rawUrl.trim()
            : '',
      };
    }),
  };
}

function resolveOfferOriginBadgeVariant(
  origin: ProductOrigin
): NonNullable<BadgeProps['variant']> {
  if (origin === 'official_vna') return 'info';
  if (origin === 'imported') return 'warning';
  return 'secondary';
}

function resolveSellerChannelBadgeVariant(
  channel: SellerChannel
): NonNullable<BadgeProps['variant']> {
  if (channel === 'authorized_vat') return 'success';
  if (channel === 'official_mall') return 'success';
  return 'secondary';
}

export default function ProductOffersExplorer({
  productName,
  productSlug,
  offers,
  byOffer,
  radarSignal,
  storeBrandByPlatform,
  initialHighTrustOnly = false,
  initialOfficialVnaOnly = false,
}: ProductOffersExplorerProps) {
  const t = useTranslations('productDetail');
  const tVerdict = useTranslations('priceVerdict');
  const locale = useLocale();
  const [selectedPlatform, setSelectedPlatform] = useState<string>('all');
  const [officialOnly, setOfficialOnly] = useState(false);
  const [officialVnaOnly, setOfficialVnaOnly] = useState(
    initialOfficialVnaOnly
  );
  const [highTrustOnly, setHighTrustOnly] = useState(initialHighTrustOnly);
  const [sortBy, setSortBy] = useState<OfferSortKey>('price_asc');
  const [copiedOffersMd, setCopiedOffersMd] = useState(false);

  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);
  const objectUrlRevokerRef = useRef<OffersDeferredObjectUrlRevoker | null>(
    null
  );

  const clearCopyTimer = () => {
    if (copyTimerRef.current !== null) {
      try {
        clearTimeout(copyTimerRef.current);
      } catch {
        // Ignore timer cleanup errors
      }
      copyTimerRef.current = null;
    }
  };

  const getObjectUrlRevoker = (): OffersDeferredObjectUrlRevoker => {
    if (!objectUrlRevokerRef.current) {
      objectUrlRevokerRef.current = createOffersDeferredObjectUrlRevoker();
    }
    return objectUrlRevokerRef.current;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      clearCopyTimer();
      objectUrlRevokerRef.current?.flushAll();
    };
  }, []);

  const safeOffers = useMemo(() => collectSafeExplorerOffers(offers), [offers]);

  const platforms = useMemo(() => {
    const counts = new Map<string, number>();
    for (const o of safeOffers) {
      const p = readSafeStringProp(o, 'platform').toLowerCase();
      if (!p) continue;
      counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    return Array.from(counts.entries());
  }, [safeOffers]);

  // Bait-price listings far below every other store (DOS/Rate#797): labelled,
  // listed after the plausible offers and left out of the price spread. Judged
  // among the in-stock listings, as the stored min_price is (DOS/Rate#1141).
  const inStockOffers = useMemo(() => {
    const inStock = safeOffers.filter(
      (o) => safeIsOfferCurrent(o) && !safeIsOfferNonNew(o)
    );
    if (inStock.length > 0) return inStock;
    const currentAny = safeOffers.filter((o) => safeIsOfferCurrent(o));
    return currentAny.length > 0 ? currentAny : safeOffers;
  }, [safeOffers]);
  const implausibleOfferIds = useMemo(
    () => safeImplausiblyLowOfferIds(inStockOffers),
    [inStockOffers]
  );

  const priceSpreadAudit = useMemo(
    () => computeOffersPriceSpreadAudit(safeOffers, implausibleOfferIds),
    [safeOffers, implausibleOfferIds]
  );

  const filteredOffers = useMemo(() => {
    const base = safeOffers.filter((o) => {
      const merchant = readSafeMerchant(o);
      const plat = readSafeStringProp(o, 'platform').toLowerCase();
      if (selectedPlatform !== 'all' && plat !== selectedPlatform) {
        return false;
      }
      if (officialOnly && !readSafeOwnProp(merchant, 'is_official')) {
        return false;
      }
      if (
        officialVnaOnly &&
        safeDetectProductOrigin(readSafeOwnProp(o, 'title')) !== 'official_vna'
      ) {
        return false;
      }
      if (
        highTrustOnly &&
        offerRiskTone(readSafeOwnProp(merchant, 'risk_score')) !== 'good'
      ) {
        return false;
      }
      return true;
    });

    return [...base].sort((a, b) => {
      // Sold-out and stale listings keep their last price: listed last
      // (DOS/Rate#1141, #2531). Non-new/already-activated titles are also
      // pushed below current new listings (DOS/Rate#4818).
      const unavailableA = safeIsOfferCurrent(a) ? 0 : 1;
      const unavailableB = safeIsOfferCurrent(b) ? 0 : 1;
      if (unavailableA !== unavailableB) return unavailableA - unavailableB;
      const nonNewA = safeIsOfferNonNew(a) ? 1 : 0;
      const nonNewB = safeIsOfferNonNew(b) ? 1 : 0;
      if (nonNewA !== nonNewB) return nonNewA - nonNewB;
      const implausibleA = isExplorerOfferImplausiblyLow(
        a,
        inStockOffers,
        implausibleOfferIds
      )
        ? 1
        : 0;
      const implausibleB = isExplorerOfferImplausiblyLow(
        b,
        inStockOffers,
        implausibleOfferIds
      )
        ? 1
        : 0;
      if (implausibleA !== implausibleB) return implausibleA - implausibleB;
      const parsedPriceA = parseStrictOfferNumber(
        readSafeOwnProp(a, 'price_current')
      );
      const parsedPriceB = parseStrictOfferNumber(
        readSafeOwnProp(b, 'price_current')
      );
      const hasPriceA =
        parsedPriceA !== null &&
        parsedPriceA > 0 &&
        parsedPriceA <= MAX_VALID_VND_PRICE;
      const hasPriceB =
        parsedPriceB !== null &&
        parsedPriceB > 0 &&
        parsedPriceB <= MAX_VALID_VND_PRICE;
      if (hasPriceA !== hasPriceB) return hasPriceA ? -1 : 1;
      const priceDiff =
        hasPriceA && hasPriceB ? parsedPriceA - parsedPriceB : 0;
      // A seller with no score sorts after every scored one (DOS/Rate#1484).
      const trustA =
        offerTrustScore(readSafeOwnProp(readSafeMerchant(a), 'risk_score')) ??
        -1;
      const trustB =
        offerTrustScore(readSafeOwnProp(readSafeMerchant(b), 'risk_score')) ??
        -1;
      const parsedOrigA = parseValidOriginalOfferPrice(
        readSafeOwnProp(a, 'price_original'),
        hasPriceA ? parsedPriceA : null
      );
      const parsedOrigB = parseValidOriginalOfferPrice(
        readSafeOwnProp(b, 'price_original'),
        hasPriceB ? parsedPriceB : null
      );
      const discA =
        hasPriceA && parsedOrigA !== null
          ? (parsedOrigA - parsedPriceA) / parsedOrigA
          : 0;
      const discB =
        hasPriceB && parsedOrigB !== null
          ? (parsedOrigB - parsedPriceB) / parsedOrigB
          : 0;

      if (sortBy === 'trust_desc') {
        return trustB - trustA || priceDiff;
      }
      if (sortBy === 'discount_desc') {
        return discB - discA || priceDiff;
      }
      return priceDiff || trustB - trustA;
    });
  }, [
    safeOffers,
    inStockOffers,
    selectedPlatform,
    officialOnly,
    officialVnaOnly,
    highTrustOnly,
    sortBy,
    implausibleOfferIds,
  ]);

  const safeSlugFileToken = sanitizeOffersFileToken(productSlug);

  const handleCopyOffersMarkdown = async () => {
    if (filteredOffers.length === 0) return;
    await runGuardedOffersCopy(
      async () => {
        const clipboard = readSafeOffersClipboard();
        if (!clipboard) return false;
        const md = buildOffersMarkdown({
          productName,
          offers: filteredOffers,
          inStockOffers,
          implausibleOfferIds,
          byOffer,
          radarSignal,
          priceSpreadAudit,
          locale,
          t,
          tVerdict,
        });
        return writeOffersTextToClipboardWithTimeout(
          clipboard,
          md,
          OFFERS_CLIPBOARD_WRITE_TIMEOUT_MS
        );
      },
      {
        mountedRef,
        seqRef: copySeqRef,
        timerRef: copyTimerRef,
        setCopied: setCopiedOffersMd,
        clearTimer: clearCopyTimer,
        resetDelayMs: OFFERS_COPIED_MD_RESET_DELAY_MS,
      }
    );
  };

  const handleDownloadOffersCsv = () => {
    if (filteredOffers.length === 0) return;
    try {
      const csvContent = buildOffersCsvContent({
        offers: filteredOffers,
        inStockOffers,
        implausibleOfferIds,
        byOffer,
        radarSignal,
      });

      triggerOffersBlobDownload(
        csvContent,
        'text/csv;charset=utf-8;',
        `rate-offers-${safeSlugFileToken}.csv`,
        { revoker: getObjectUrlRevoker() }
      );
    } catch {
      // Ignore browser download / Blob API errors
    }
  };

  const handleDownloadOffersJson = () => {
    if (filteredOffers.length === 0) return;
    try {
      const payload = buildOffersJsonPayload({
        productSlug,
        productName,
        offers: filteredOffers,
        inStockOffers,
        implausibleOfferIds,
        byOffer,
        radarSignal,
        priceSpreadAudit,
      });
      const serialized = JSON.stringify(payload, null, 2);
      if (typeof serialized !== 'string') return;
      triggerOffersBlobDownload(
        serialized,
        'application/json;charset=utf-8;',
        `rate-offers-${safeSlugFileToken}.json`,
        { revoker: getObjectUrlRevoker() }
      );
    } catch {
      // Ignore browser download / Blob API / JSON serialization errors
    }
  };

  return (
    <div>
      {priceSpreadAudit && (
        <Card
          tone="success"
          data-testid="price-spread-audit-banner"
          className="mb-[12px] flex flex-wrap items-center justify-between gap-[8px] p-[12px]"
        >
          {(() => {
            const spreadCurrency = readSafeOwnProp(
              priceSpreadAudit.cheapest,
              'currency'
            );
            const cheapestPrice =
              parseStrictOfferNumber(
                readSafeOwnProp(priceSpreadAudit.cheapest, 'price_current')
              ) ?? 0;
            const priciestPrice =
              parseStrictOfferNumber(
                readSafeOwnProp(priceSpreadAudit.priciest, 'price_current')
              ) ?? 0;
            const cheapestPlatform = readSafeStringProp(
              priceSpreadAudit.cheapest,
              'platform'
            );
            const cheapestMerchantName = readSafeStringProp(
              readSafeMerchant(priceSpreadAudit.cheapest),
              'name'
            );
            const priciestPlatform = readSafeStringProp(
              priceSpreadAudit.priciest,
              'platform'
            );
            const fmtSpreadVal = (val: number) =>
              spreadCurrency === 'PCT'
                ? formatListingPrice(
                    sanitizeCurrencyPriceValue(val, spreadCurrency),
                    spreadCurrency,
                    locale
                  )
                : formatPriceVnd(val, locale);
            return (
              <>
                <div className="flex flex-wrap items-center gap-[8px]">
                  <Badge variant="success" className="bg-surface">
                    {t('offersSpreadBadge', {
                      count: priceSpreadAudit.platformCount,
                    })}
                  </Badge>
                  <strong className="text-[13px] text-fg-primary">
                    {t('offersSpreadSavePrefix')}{' '}
                    <span className="rate-tabular text-ink-success">
                      {fmtSpreadVal(priceSpreadAudit.spreadVnd)} (
                      {formatPercent(priceSpreadAudit.spreadPct, locale)})
                    </span>{' '}
                    {t('offersSpreadBuyAt')}{' '}
                    <span className="uppercase">{cheapestPlatform}</span> (
                    <ContentText
                      text={cheapestMerchantName}
                      locale={locale}
                    />) {t('offersSpreadInsteadOf')}{' '}
                    <span className="uppercase">{priciestPlatform}</span>
                  </strong>
                </div>
                <div className="rate-tabular text-[13px] text-fg-secondary">
                  {t('offersSpreadLowLabel')}{' '}
                  <strong className="text-ink-success">
                    {fmtSpreadVal(cheapestPrice)}
                  </strong>{' '}
                  • {t('offersSpreadHighLabel')}{' '}
                  <strong className="text-ink-danger">
                    {fmtSpreadVal(priciestPrice)}
                  </strong>
                </div>
              </>
            );
          })()}
        </Card>
      )}

      {/* Interactive Filter, Sort & Export Toolbar */}
      <Card tone="elevated" className="mb-[12px] p-[12px]">
        <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
          <div
            className="flex flex-wrap items-center gap-[4px]"
            role="group"
            aria-label={t('offersColPlatformMerchant')}
          >
            <Button
              type="button"
              variant={selectedPlatform === 'all' ? 'secondary' : 'outline'}
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={selectedPlatform === 'all'}
              onClick={() => setSelectedPlatform('all')}
            >
              {t('offersFilterAll', { count: safeOffers.length })}
            </Button>
            {platforms.map(([plat, count]) => (
              <Button
                key={plat}
                type="button"
                variant={selectedPlatform === plat ? 'primary' : 'outline'}
                size="sm"
                aria-pressed={selectedPlatform === plat}
                onClick={() => setSelectedPlatform(plat)}
                className="min-h-[44px] sm:min-h-9 uppercase"
              >
                {plat} ({count})
              </Button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-[8px]">
            <ExportMenu label={t('exportMenu')}>
              {(close) => (
                <>
                  <button
                    type="button"
                    onClick={() => void handleCopyOffersMarkdown()}
                    data-testid="copy-offers-md-btn"
                  >
                    {copiedOffersMd ? t('offersCopiedMd') : t('offersCopyMd')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      try {
                        handleDownloadOffersCsv();
                      } finally {
                        safeInvokeExplorerCallback(close);
                      }
                    }}
                    data-testid="download-offers-csv-btn"
                  >
                    {t('offersExportCsv')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      try {
                        handleDownloadOffersJson();
                      } finally {
                        safeInvokeExplorerCallback(close);
                      }
                    }}
                    data-testid="download-offers-json-btn"
                  >
                    {t('offersExportJson')}
                  </button>
                </>
              )}
            </ExportMenu>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[8px]">
          <div className="flex flex-wrap items-center gap-[8px]">
            <Button
              type="button"
              variant={officialOnly ? 'success' : 'outline-success'}
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={officialOnly}
              onClick={() => setOfficialOnly((v) => !v)}
            >
              {t('offersOfficialOnlyBtn')}
            </Button>
            <Button
              type="button"
              variant={officialVnaOnly ? 'secondary' : 'outline'}
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={officialVnaOnly}
              onClick={() => setOfficialVnaOnly((v) => !v)}
              data-testid="offers-official-vna-filter-btn"
            >
              {t('oVnaBtn')}
            </Button>
            <Button
              type="button"
              variant={highTrustOnly ? 'primary' : 'outline-primary'}
              size="sm"
              className="min-h-[44px] sm:min-h-9"
              aria-pressed={highTrustOnly}
              onClick={() => setHighTrustOnly((v) => !v)}
            >
              {t('offersHighTrustOnlyBtn')}
            </Button>
          </div>

          <div className="flex items-center gap-[8px]">
            <span className="text-[13px] text-fg-secondary">
              {t('offersSortLabel')}
            </span>
            <Select
              size="sm"
              className="min-h-[44px] sm:min-h-9 w-auto"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as OfferSortKey)}
              aria-label={t('offersSortAria')}
            >
              <option value="price_asc">{t('offersSortPriceAsc')}</option>
              <option value="trust_desc">{t('offersSortTrustDesc')}</option>
              <option value="discount_desc">
                {t('offersSortDiscountDesc')}
              </option>
            </Select>
          </div>
        </div>
      </Card>

      <div role="status" aria-live="polite" className="sr-only">
        {filteredOffers.length === 0
          ? t('offersEmptyFilterText')
          : `${t('offersTitle', { count: filteredOffers.length })}${
              sortBy === 'trust_desc'
                ? ` - ${t('offersSortTrustDesc')}`
                : sortBy === 'discount_desc'
                  ? ` - ${t('offersSortDiscountDesc')}`
                  : ''
            }`}
      </div>

      {filteredOffers.length === 0 ? (
        <Card className="p-[16px] text-center">
          <p className="mb-[8px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('offersEmptyFilterText')}
          </p>
          <Button
            type="button"
            variant="outline-primary"
            size="sm"
            className="min-h-[44px] sm:min-h-9"
            onClick={() => {
              setSelectedPlatform('all');
              setOfficialOnly(false);
              setOfficialVnaOnly(false);
              setHighTrustOnly(false);
            }}
          >
            {t('offersResetFiltersBtn')}
          </Button>
        </Card>
      ) : (
        <div
          data-slot="table-container"
          role="region"
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable table region requires keyboard focusability
          tabIndex={0}
          aria-label={t('offersTitle', { count: filteredOffers.length })}
          className={cn(
            scrollStyles.scrollFadeX,
            'overflow-x-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring'
          )}
        >
          <table className={styles.tbl}>
            <caption className="sr-only">
              {t('offersTitle', { count: filteredOffers.length })}
            </caption>
            <thead>
              <tr>
                <th scope="col" className="w-[25%]">
                  {t('offersColPlatformMerchant')}
                </th>
                <th scope="col">{t('offersColListingTitle')}</th>
                <th scope="col">{t('offersColTrustScore')}</th>
                <th scope="col">{t('offersColRecordedPrice')}</th>
                <th scope="col" className="text-right">
                  {t('offersColAuditSource')}
                </th>
              </tr>
            </thead>
            <tbody>
              {filteredOffers.map((offer, offerIdx) => {
                const merchant = readSafeMerchant(offer);
                const offerId = readSafeStringProp(offer, 'id');
                const offerPlatform = readSafeStringProp(offer, 'platform');
                const offerTitle = readSafeStringProp(offer, 'title');
                const offerCurrency = readSafeOwnProp(offer, 'currency');
                const rawPriceCurrent = readSafeOwnProp(offer, 'price_current');
                const parsedCurrentPrice =
                  parseStrictOfferNumber(rawPriceCurrent);
                const hasValidCurrentPrice =
                  parsedCurrentPrice !== null &&
                  parsedCurrentPrice > 0 &&
                  parsedCurrentPrice <= MAX_VALID_VND_PRICE;
                const parsedOrigPrice = parseValidOriginalOfferPrice(
                  readSafeOwnProp(offer, 'price_original'),
                  hasValidCurrentPrice ? parsedCurrentPrice : null
                );
                const price = hasValidCurrentPrice
                  ? offerCurrency === 'PCT'
                    ? formatListingPrice(
                        sanitizeCurrencyPriceValue(
                          parsedCurrentPrice,
                          offerCurrency
                        ),
                        offerCurrency,
                        locale
                      )
                    : formatPriceVnd(Math.round(parsedCurrentPrice), locale)
                  : '-';
                const origPrice =
                  parsedOrigPrice !== null
                    ? offerCurrency === 'PCT'
                      ? formatListingPrice(
                          sanitizeCurrencyPriceValue(
                            parsedOrigPrice,
                            offerCurrency
                          ),
                          offerCurrency,
                          locale
                        )
                      : formatPriceVnd(Math.round(parsedOrigPrice), locale)
                    : null;
                const merchantRiskScore = readSafeOwnProp(
                  merchant,
                  'risk_score'
                );
                const merchantDosafeRiskScore = readSafeOwnProp(
                  merchant,
                  'dosafe_risk_score'
                );
                const merchantReviewRiskScore = readSafeOwnProp(
                  merchant,
                  'review_risk_score'
                );
                const merchantReviewRiskBreakdown = readSafeOwnProp(
                  merchant,
                  'review_risk_breakdown'
                );
                const merchantId = readSafeStringProp(merchant, 'id');
                const merchantName = readSafeStringProp(merchant, 'name');
                const merchantIsOfficial = Boolean(
                  readSafeOwnProp(merchant, 'is_official')
                );
                const merchantBaitWarning =
                  readSafeOwnProp(merchant, 'bait_price_warning') === true;
                const rawOfferUrl = readSafeOwnProp(offer, 'url');
                const trustScore = offerTrustScore(merchantRiskScore);
                const safeOfferUrl =
                  isSafeExternalOfferUrl(rawOfferUrl) &&
                  typeof rawOfferUrl === 'string'
                    ? rawOfferUrl.trim()
                    : null;
                const trustBadgeVariant =
                  offerTrustBadgeVariant(merchantRiskScore);
                const trustBadgeText =
                  trustScore == null
                    ? t('offersTrustBadgeNoData')
                    : t('offersTrustBadge', { score: trustScore });

                const origin = safeDetectProductOrigin(offerTitle);
                const sellerChannel = safeClassifySellerChannel({
                  platform: offerPlatform,
                  isOfficial: merchantIsOfficial,
                  merchantName,
                  title: offerTitle,
                });
                const originBadgeLabel =
                  origin === 'official_vna'
                    ? t('oVna')
                    : origin === 'imported'
                      ? t('oImp')
                      : t('oUnk');
                const channelBadgeLabel =
                  sellerChannel === 'authorized_vat'
                    ? t('oVat')
                    : sellerChannel === 'official_mall'
                      ? t('offersOfficialMallBadge')
                      : t('oShop');

                const isBait = isExplorerOfferImplausiblyLow(
                  offer,
                  inStockOffers,
                  implausibleOfferIds
                );
                const discountAnalysis = resolveExplorerOfferDiscountAnalysis(
                  offer,
                  byOffer,
                  inStockOffers,
                  implausibleOfferIds
                );
                const discountVerdict = discountAnalysis
                  ? readSafeOwnProp(discountAnalysis, 'verdict')
                  : null;
                const discountBadgeVariant: NonNullable<BadgeProps['variant']> =
                  discountVerdict === 'fake_discount'
                    ? 'danger'
                    : discountVerdict === 'suspicious_discount'
                      ? 'warning'
                      : discountVerdict === 'genuine_deal'
                        ? 'success'
                        : 'secondary';
                const discountIconName: ProductUiIconName =
                  discountVerdict === 'fake_discount'
                    ? 'exclamationOctagon'
                    : discountVerdict === 'suspicious_discount'
                      ? 'exclamationTriangle'
                      : discountVerdict === 'genuine_deal'
                        ? 'checkCircle'
                        : 'barChart';

                const brandTile = resolveExplorerStoreBrandTile(
                  storeBrandByPlatform,
                  offerPlatform
                );
                const rawObservedAt = readSafeStringProp(offer, 'observed_at');
                const offerUnavailable = safeIsOfferUnavailable(offer);
                const offerAvailability = readSafeOwnProp(
                  offer,
                  'availability'
                );
                const offerStale =
                  safeIsOfferStale(offer) && rawObservedAt.length > 0;
                const displayTitle = listingTitle(offerTitle, locale);

                return (
                  <tr key={offerId || `offer-${offerIdx}`}>
                    <td
                      data-label={t('offersColPlatformMerchant')}
                      className="overflow-hidden lg:overflow-visible"
                    >
                      <div className={styles.m}>
                        {brandTile && (
                          <span
                            aria-hidden="true"
                            data-store-brand={brandTile.key}
                            className={`${styles.sl} ${brandTile.badgeClass}`}
                          >
                            {brandTile.monogram}
                          </span>
                        )}
                        <div>
                          <div className="font-semibold">
                            {merchantId ? (
                              <IntentLink
                                href={`/merchants/${merchantId}`}
                                data-slot="link"
                                className={
                                  styles.lnk
                                    ? `rate-tap-link ${styles.lnk}`
                                    : 'rate-tap-link'
                                }
                              >
                                <ContentText
                                  text={merchantName}
                                  locale={locale}
                                />
                              </IntentLink>
                            ) : (
                              <ContentText
                                text={merchantName}
                                locale={locale}
                              />
                            )}
                          </div>
                          <div className={styles.badges}>
                            <Badge
                              variant={resolveOfferOriginBadgeVariant(origin)}
                              data-testid="offer-origin-badge"
                              data-origin={origin}
                            >
                              {originBadgeLabel}
                            </Badge>
                            <Badge
                              variant={resolveSellerChannelBadgeVariant(
                                sellerChannel
                              )}
                              data-testid="offer-channel-pill"
                              data-channel={sellerChannel}
                            >
                              {channelBadgeLabel}
                            </Badge>
                            {isBait && (
                              <Badge
                                variant="danger"
                                data-testid="offer-implausibly-low"
                                title={t('offersImplausiblyLowTitle')}
                              >
                                {t('offersImplausiblyLowBadge')}
                              </Badge>
                            )}
                            {offerUnavailable && (
                              <Badge
                                variant="secondary"
                                data-testid="offer-unavailable"
                                title={t('offersUnavailableTitle')}
                              >
                                {offerAvailability === 'discontinued'
                                  ? t('offersDiscontinuedBadge')
                                  : t('offersUnavailableBadge')}
                              </Badge>
                            )}
                            {offerStale && (
                              <Badge
                                variant="secondary"
                                data-testid="offer-stale"
                                title={t('offersStaleTitle', {
                                  date: formatDate(
                                    rawObservedAt,
                                    locale,
                                    OBSERVED_ON_FORMAT
                                  ),
                                })}
                              >
                                {t('offersStaleBadge')}
                              </Badge>
                            )}
                          </div>
                          {offerStale && (
                            <div
                              className="mt-1.5 text-xs text-fg-secondary"
                              data-testid="offer-observed-on"
                            >
                              <time dateTime={rawObservedAt}>
                                {t('offersStaleObservedOn', {
                                  date: formatDate(
                                    rawObservedAt,
                                    locale,
                                    OBSERVED_ON_FORMAT
                                  ),
                                })}
                              </time>
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td
                      data-label={t('offersColListingTitle')}
                      className="overflow-hidden break-words text-fg-secondary lg:max-w-[280px] lg:overflow-visible"
                      lang={contentLang(displayTitle, locale)}
                    >
                      {displayTitle}
                    </td>
                    <td
                      data-label={t('offersColTrustScore')}
                      className="overflow-hidden lg:overflow-visible"
                    >
                      <div className={styles.trust}>
                        <div className="flex flex-wrap items-center gap-[6px]">
                          {trustScore != null && (
                            <StarRating
                              variant="single"
                              value={trustScore / 20}
                              size="sm"
                              testId="offer-seller-star"
                            />
                          )}
                          {merchantId ? (
                            <Badge variant={trustBadgeVariant} asChild>
                              <IntentLink
                                href={`/merchants/${merchantId}`}
                                title={t('offersMerchantTrustTitle')}
                              >
                                {trustBadgeText} ↗
                              </IntentLink>
                            </Badge>
                          ) : (
                            <Badge variant={trustBadgeVariant}>
                              {trustBadgeText}
                            </Badge>
                          )}
                          {merchantBaitWarning && (
                            <Badge
                              variant="warning"
                              data-testid="offer-bait-price-warning"
                            >
                              {t('offersBaitWarningTag')}
                            </Badge>
                          )}
                          {merchantId && (
                            <Badge variant="secondary" asChild>
                              <IntentLink
                                href={`/merchants/${encodeURIComponent(stripLoneSurrogates(merchantId))}?report_bait=1&product=${encodeURIComponent(stripLoneSurrogates(offerId))}${hasValidCurrentPrice ? `&price=${Math.round(parsedCurrentPrice)}` : ''}#mer-reviews`}
                                data-testid="offer-report-bait-btn"
                              >
                                {t('offersReportBaitBtn')}
                              </IntentLink>
                            </Badge>
                          )}
                        </div>
                        <div className="text-fg-secondary">
                          {/* Every label from the catalogue (DOS/Rate#1269, #4817). */}
                          {t('offersScamRiskLabel')}:{' '}
                          {merchantDosafeRiskScore != null
                            ? `${formatOfferRiskScore100(
                                merchantDosafeRiskScore
                              )}/100`
                            : t('offersDosafeNoData')}
                          {(() => {
                            let pricingRisk: ReturnType<
                              typeof resolveMerchantPricingRisk
                            > = null;
                            try {
                              pricingRisk = merchant
                                ? resolveMerchantPricingRisk(
                                    merchant as unknown as MerchantOffer['merchant']
                                  )
                                : null;
                            } catch {
                              pricingRisk = null;
                            }
                            if (pricingRisk == null) return null;
                            const pricingReason =
                              formatMerchantPricingRiskSummaryText(
                                pricingRisk,
                                locale
                              );
                            return (
                              <>
                                {' | '}
                                {t('offersPricingRiskLabel')}:{' '}
                                {formatOfferRiskScore100(pricingRisk.score)}
                                /100
                                {pricingReason ? ` (${pricingReason})` : ''}
                              </>
                            );
                          })()}
                          {' | '}
                          {t('offersCombinedRiskLabel')}:{' '}
                          {merchantRiskScore != null
                            ? `${formatOfferRiskScore100(merchantRiskScore)}/100`
                            : t('offersDosafeNoData')}
                          {' | '}
                          {t('offersReviewRiskLabel')}:{' '}
                          {/* No analysed reviews: no number (#1258). */}
                          {safeHasReviewRiskEvidence(
                            merchantReviewRiskBreakdown
                          )
                            ? `${formatOfferRiskScore100(
                                merchantReviewRiskScore
                              )}/100`
                            : t('offersReviewRiskNoData')}
                        </div>
                      </div>
                    </td>
                    <td
                      data-label={t('offersColRecordedPrice')}
                      className="overflow-hidden lg:overflow-visible"
                    >
                      <div className="rate-tabular whitespace-nowrap font-bold">
                        {price}
                      </div>
                      {origPrice && (
                        <div className="rate-tabular whitespace-nowrap text-fg-secondary line-through">
                          {origPrice}
                        </div>
                      )}
                      {discountAnalysis && (
                        <div className="mt-[4px]">
                          <Badge
                            variant={discountBadgeVariant}
                            className="whitespace-nowrap"
                            asChild
                          >
                            <a
                              href="#price-history-section"
                              title={
                                safeDiscountVerdictCopy(
                                  tVerdict,
                                  discountAnalysis,
                                  locale
                                ).explanation
                              }
                            >
                              <ProductUiIcon
                                name={discountIconName}
                                aria-hidden="true"
                              />
                              {
                                safeDiscountVerdictCopy(
                                  tVerdict,
                                  discountAnalysis,
                                  locale
                                ).label
                              }
                            </a>
                          </Badge>
                        </div>
                      )}
                    </td>
                    <td
                      data-label={t('offersColAuditSource')}
                      className="overflow-hidden text-right lg:overflow-visible"
                    >
                      {safeOfferUrl && (
                        <div className={styles.acts}>
                          <Button variant="outline-primary" size="sm" asChild>
                            <IntentLink
                              href={buildExplorerInspectHref(
                                safeOfferUrl,
                                rawPriceCurrent
                              )}
                              title={t('offersInspectBtnTitle')}
                            >
                              {t('offersInspectBtn')}
                            </IntentLink>
                          </Button>
                          <Button variant="outline" size="sm" asChild>
                            {(() => {
                              const outbound = buildAffiliateOutboundLink(
                                safeOfferUrl,
                                { placement: 'product_offers' }
                              );
                              return (
                                <a
                                  href={outbound.href}
                                  target="_blank"
                                  rel={
                                    outbound.isAffiliate
                                      ? 'noopener noreferrer sponsored'
                                      : 'noopener noreferrer'
                                  }
                                >
                                  {t('offersSourceLinkBtn')}
                                </a>
                              );
                            })()}
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
