'use client';

import '@/components/elementary/export-menu.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExportMenu from '@/components/elementary/ExportMenu';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  isRecordAutomatedBenchmarkOnly,
  readExpertScoreOrigin,
} from '@/lib/expert-citations';
import {
  formatListingPrice,
  formatNumber,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatExpertStarsText,
  formatScoreFixed,
  formatStarsText,
} from '@/lib/rating-display';
import type { MasterProduct } from '@/lib/rate-domain';
import {
  MAX_VALID_VND_PRICE,
  catalogRowSlug,
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
  resolveCompareEffectiveUserRating,
  resolveCompareExpertRating10,
  resolveEffectiveReviewCount,
  resolveListingPriceCurrency,
} from '@/lib/rate-domain-shell';
import {
  getRadarSignal,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  RADAR_CSV_HEADERS,
  type CrossPlatformDealRadarResponse,
  type RadarSignal,
} from '@/lib/deal-radar-client';
import { useDealRadarIndex } from '@/components/radar/use-deal-radar';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  versusHref,
} from '@/lib/item-compare';
import type { CatalogToolbarRow } from '@/lib/catalog-toolbar-row';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  setOwnProperty,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';

export const CATALOG_CLIPBOARD_WRITE_TIMEOUT_MS = 5_000;
export const CATALOG_COPIED_MD_RESET_DELAY_MS = 2_500;
export const CATALOG_OBJECT_URL_REVOKE_DELAY_MS = 1_000;

const MAX_CATALOG_TOOLBAR_PRODUCTS = 50_000;
const STRICT_CATALOG_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const SAFE_CATALOG_VERSUS_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const UNSET = Symbol('unset');
const UNSAFE_CATALOG_VERSUS_SLUG_KEYS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'na',
  'false',
  'true',
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase()),
]);

export interface CatalogClipboardWriteLike {
  readonly writeText?: (text: string) => Promise<void> | void;
}

export interface GuardedCatalogCopyController {
  readonly mountedRef: { readonly current: boolean };
  readonly seqRef: { current: number };
  readonly timerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly setCopied: (copied: boolean) => void;
  readonly clearTimer: () => void;
  readonly resetDelayMs: number;
}

export interface CatalogDownloadAnchorLike {
  href: string;
  download: string;
  rel: string;
  click: () => void;
  remove?: () => void;
}

export interface CatalogDownloadDocumentLike {
  readonly createElement: (tag: 'a') => CatalogDownloadAnchorLike;
  readonly body?: {
    readonly appendChild?: (node: CatalogDownloadAnchorLike) => unknown;
    readonly removeChild?: (node: CatalogDownloadAnchorLike) => unknown;
  } | null;
}

export interface CatalogDeferredObjectUrlRevoker {
  readonly schedule: (objectUrl: string) => void;
  readonly flushAll: () => void;
  readonly pendingCount: () => number;
}

function normalizeClipboardTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return CATALOG_CLIPBOARD_WRITE_TIMEOUT_MS;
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

export function readSafeCatalogClipboard(
  navOverride: unknown = UNSET
): CatalogClipboardWriteLike | null {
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
    return clipboard as CatalogClipboardWriteLike;
  } catch {
    return null;
  }
}

export async function writeCatalogTextToClipboardWithTimeout(
  clipboard: unknown,
  text: string,
  timeoutMs = CATALOG_CLIPBOARD_WRITE_TIMEOUT_MS
): Promise<boolean> {
  if (typeof text !== 'string' || !text) return false;
  if (!clipboard || typeof clipboard !== 'object') return false;
  let writeTextFn: CatalogClipboardWriteLike['writeText'];
  try {
    const candidate = (clipboard as CatalogClipboardWriteLike).writeText;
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

export async function runGuardedCatalogCopy(
  performCopy: () => Promise<boolean>,
  controller: GuardedCatalogCopyController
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
      : CATALOG_COPIED_MD_RESET_DELAY_MS;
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

export function createCatalogDeferredObjectUrlRevoker(options?: {
  readonly delayMs?: number;
  readonly revokeObjectURL?: (objectUrl: string) => void;
}): CatalogDeferredObjectUrlRevoker {
  const pending = new Map<ReturnType<typeof setTimeout>, string>();
  const delayMs =
    typeof options?.delayMs === 'number' &&
    Number.isFinite(options.delayMs) &&
    options.delayMs >= 0
      ? Math.min(60_000, Math.floor(options.delayMs))
      : CATALOG_OBJECT_URL_REVOKE_DELAY_MS;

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

export function triggerCatalogBlobDownload(
  content: string,
  mimeType: string,
  filename: string,
  options?: {
    readonly document?: CatalogDownloadDocumentLike;
    readonly BlobCtor?: typeof Blob;
    readonly createObjectURL?: (blob: Blob) => string;
    readonly revokeObjectURL?: (objectUrl: string) => void;
    readonly revoker?: CatalogDeferredObjectUrlRevoker;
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

  let doc: CatalogDownloadDocumentLike | undefined;
  let createElementFn: CatalogDownloadDocumentLike['createElement'] | undefined;
  try {
    doc =
      options && Object.hasOwn(options, 'document')
        ? options.document
        : typeof document !== 'undefined'
          ? (document as unknown as CatalogDownloadDocumentLike)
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

  let body: CatalogDownloadDocumentLike['body'] = null;
  let appendChildFn: ((node: CatalogDownloadAnchorLike) => unknown) | undefined;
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
  let anchor: CatalogDownloadAnchorLike | null = null;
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

function readSafeCatalogRowSlug(row: unknown): string {
  const raw = readSafeOwnProp(row, 'slug');
  return typeof raw === 'string' ? raw : '';
}

function safeCatalogRowSlug(row: unknown): string {
  if (!isPlainRecord(row)) return '';
  try {
    return catalogRowSlug(row as { slug: string; item_slug?: string });
  } catch {
    return '';
  }
}

function safeResolveUserRating(p: CatalogToolbarRow): number {
  if (!isPlainRecord(p)) return 0;
  try {
    const value = resolveCompareEffectiveUserRating(p);
    return typeof value === 'number' && Number.isFinite(value) && value > 0
      ? value
      : 0;
  } catch {
    return 0;
  }
}

function safeResolveExpertRating10(p: CatalogToolbarRow): number | null {
  if (!isPlainRecord(p)) return null;
  try {
    return resolveCompareExpertRating10(p);
  } catch {
    return null;
  }
}

function safeResolveEffectiveReviewCount(p: CatalogToolbarRow): number {
  if (!isPlainRecord(p)) return 0;
  try {
    return resolveEffectiveReviewCount(p);
  } catch {
    return 0;
  }
}

function safeIsAutomatedBenchmarkOnly(p: CatalogToolbarRow): boolean {
  if (!isPlainRecord(p)) return false;
  try {
    return isRecordAutomatedBenchmarkOnly(p);
  } catch {
    return false;
  }
}

function safeReadExpertScoreOrigin(p: CatalogToolbarRow) {
  if (!isPlainRecord(p)) return null;
  try {
    return readExpertScoreOrigin(p);
  } catch {
    return null;
  }
}

function safeGetMasterProductCategorySlug(p: CatalogToolbarRow): string {
  if (!isPlainRecord(p)) return 'smartphones';
  try {
    return getMasterProductCategorySlug(p);
  } catch {
    return 'smartphones';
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

function safeCallRadarFor(
  radarFor: unknown,
  slug: string
): RadarSignal | null | undefined {
  if (typeof radarFor !== 'function' || !slug) return null;
  try {
    return (radarFor as (s: string) => RadarSignal | null | undefined)(slug);
  } catch {
    return null;
  }
}

function safeCatalogTranslate<K extends string>(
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

function normalizeCatalogLocale(rawLocale: unknown): string {
  if (typeof rawLocale !== 'string') return 'vi';
  const cleaned = stripLoneSurrogates(rawLocale)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  return cleaned || 'vi';
}

export function collectSafeCatalogProducts(
  products: unknown
): CatalogToolbarRow[] {
  const out: CatalogToolbarRow[] = [];
  forEachOwnArrayEntry(products, MAX_CATALOG_TOOLBAR_PRODUCTS, (entry) => {
    if (isPlainRecord(entry)) {
      out.push(entry as unknown as CatalogToolbarRow);
    }
  });
  return out;
}

function isSafeCatalogVersusSlug(slug: unknown): slug is string {
  return (
    typeof slug === 'string' &&
    SAFE_CATALOG_VERSUS_SLUG_RE.test(slug) &&
    !slug.includes('..') &&
    !slug.endsWith('.') &&
    !(slug in Object.prototype) &&
    !UNSAFE_CATALOG_VERSUS_SLUG_KEYS.has(slug.toLowerCase())
  );
}

export function lookupCatalogOwnSlug(
  map: Readonly<Record<string, string>> | null | undefined,
  slug: string
): string | undefined {
  if (!isPlainRecord(map) || typeof slug !== 'string' || !slug) {
    return undefined;
  }
  try {
    if (!Object.hasOwn(map, slug)) return undefined;
    const val = map[slug];
    return typeof val === 'string' && val ? val : undefined;
  } catch {
    return undefined;
  }
}

function setCatalogOwnSlug(
  map: Record<string, string>,
  slug: string,
  value: string
): void {
  setOwnProperty(map, slug, value);
}

function resolveCatalogVersusSideSlug(
  slug: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  if (typeof slug !== 'string' || !slug) return '';
  const mapped = lookupCatalogOwnSlug(itemSlugBySlug, slug);
  return isSafeCatalogVersusSlug(mapped) &&
    !mapped.toLowerCase().includes('-vs-')
    ? mapped
    : slug;
}

function canBeCatalogVersusSide(
  slug: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (typeof slug !== 'string' || !slug) return false;
  if (
    lookupCatalogOwnSlug(itemSlugBySlug, slug)?.toLowerCase().includes('-vs-')
  ) {
    return false;
  }
  const side = resolveCatalogVersusSideSlug(slug, itemSlugBySlug);
  return isSafeCatalogVersusSlug(side) && !side.toLowerCase().includes('-vs-');
}

export function isValidCatalogVersusPair(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (
    typeof slugA !== 'string' ||
    typeof slugB !== 'string' ||
    !slugA ||
    !slugB ||
    slugA.toLowerCase() === slugB.toLowerCase()
  ) {
    return false;
  }
  if (
    !canBeCatalogVersusSide(slugA, itemSlugBySlug) ||
    !canBeCatalogVersusSide(slugB, itemSlugBySlug)
  ) {
    return false;
  }
  const rawItemA = lookupCatalogOwnSlug(itemSlugBySlug, slugA);
  const rawItemB = lookupCatalogOwnSlug(itemSlugBySlug, slugB);
  if (
    rawItemA &&
    rawItemB &&
    rawItemA.toLowerCase() === rawItemB.toLowerCase()
  ) {
    return false;
  }
  const sideA = resolveCatalogVersusSideSlug(slugA, itemSlugBySlug);
  const sideB = resolveCatalogVersusSideSlug(slugB, itemSlugBySlug);
  if (sideA.toLowerCase() === sideB.toLowerCase()) return false;
  const [first, second] = canonicalVersusOrder(sideA, sideB);
  return isParseableVersusPair(first, second);
}

interface VersusCandidateEntry {
  readonly product: CatalogToolbarRow;
  readonly slug: string;
  readonly slugLower: string;
  readonly sideLower: string;
  readonly rawItemLower: string;
  readonly endsWithVs: boolean;
}

interface TwoCoordWitnessSlice {
  readonly core: VersusCandidateEntry[];
  readonly usedA: Set<string>;
  readonly usedB: Set<string>;
  readonly byA: Map<string, { hasEmpty: boolean; bValues: Set<string> }>;
  readonly byB: Map<string, Set<string>>;
}

function collectPoolVersusWitnesses(
  pool: readonly VersusCandidateEntry[]
): VersusCandidateEntry[] {
  if (pool.length === 0) return [];

  const core0: VersusCandidateEntry[] = [];
  const slugs0 = new Set<string>();
  const sides0 = new Set<string>();
  const rawItems0 = new Set<string>();

  for (let i = 0; i < pool.length; i += 1) {
    const item = pool[i]!;
    if (
      !slugs0.has(item.slugLower) &&
      !sides0.has(item.sideLower) &&
      (!item.rawItemLower || !rawItems0.has(item.rawItemLower))
    ) {
      core0.push(item);
      slugs0.add(item.slugLower);
      sides0.add(item.sideLower);
      if (item.rawItemLower) rawItems0.add(item.rawItemLower);
      if (core0.length === 4) {
        return core0;
      }
    }
  }

  const witnesses = new Set<VersusCandidateEntry>(core0);

  const makeSlice = (): TwoCoordWitnessSlice => ({
    core: [],
    usedA: new Set<string>(),
    usedB: new Set<string>(),
    byA: new Map(),
    byB: new Map(),
  });

  const addToSlice = (
    slice: TwoCoordWitnessSlice,
    item: VersusCandidateEntry,
    coordA: string,
    coordB: string,
    coordBCanBeEmpty: boolean
  ): void => {
    if (slice.core.length >= 3) return;
    const aDistinct = !slice.usedA.has(coordA);
    const bDistinct = (coordBCanBeEmpty && !coordB) || !slice.usedB.has(coordB);
    if (aDistinct && bDistinct) {
      slice.core.push(item);
      slice.usedA.add(coordA);
      if (coordB) slice.usedB.add(coordB);
      witnesses.add(item);
      return;
    }
    if (slice.usedA.has(coordA)) {
      let bucket = slice.byA.get(coordA);
      if (!bucket) {
        bucket = { hasEmpty: false, bValues: new Set<string>() };
        slice.byA.set(coordA, bucket);
      }
      if (coordBCanBeEmpty && !coordB) {
        if (!bucket.hasEmpty) {
          bucket.hasEmpty = true;
          witnesses.add(item);
        }
      } else if (bucket.bValues.size < 2 && !bucket.bValues.has(coordB)) {
        bucket.bValues.add(coordB);
        witnesses.add(item);
      }
    }
    if (coordB && slice.usedB.has(coordB)) {
      let aValues = slice.byB.get(coordB);
      if (!aValues) {
        aValues = new Set<string>();
        slice.byB.set(coordB, aValues);
      }
      if (aValues.size < 2 && !aValues.has(coordA)) {
        aValues.add(coordA);
        witnesses.add(item);
      }
    }
  };

  const slugSlices = new Map<string, TwoCoordWitnessSlice>();
  for (const s of slugs0) slugSlices.set(s, makeSlice());
  const sideSlices = new Map<string, TwoCoordWitnessSlice>();
  for (const d of sides0) sideSlices.set(d, makeSlice());
  const rawItemSlices = new Map<string, TwoCoordWitnessSlice>();
  for (const r of rawItems0) rawItemSlices.set(r, makeSlice());

  for (let i = 0; i < pool.length; i += 1) {
    const item = pool[i]!;
    const sSlice = slugSlices.get(item.slugLower);
    if (sSlice) {
      addToSlice(sSlice, item, item.sideLower, item.rawItemLower, true);
    }
    const dSlice = sideSlices.get(item.sideLower);
    if (dSlice) {
      addToSlice(dSlice, item, item.slugLower, item.rawItemLower, true);
    }
    if (item.rawItemLower) {
      const rSlice = rawItemSlices.get(item.rawItemLower);
      if (rSlice) {
        addToSlice(rSlice, item, item.slugLower, item.sideLower, false);
      }
    }
  }

  return Array.from(witnesses);
}

export function filterValidCatalogVersusCandidates(
  products: readonly CatalogToolbarRow[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): CatalogToolbarRow[] {
  const safeProducts = collectSafeCatalogProducts(products);
  const valid: CatalogToolbarRow[] = [];
  for (let i = 0; i < safeProducts.length; i += 1) {
    const p = safeProducts[i]!;
    const slug = readSafeCatalogRowSlug(p);
    if (slug && canBeCatalogVersusSide(slug, itemSlugBySlug)) {
      valid.push(p);
    }
  }
  return valid;
}

export function filterSelectableCatalogProductsA(
  validCandidates: readonly CatalogToolbarRow[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): CatalogToolbarRow[] {
  const safeCandidates = collectSafeCatalogProducts(validCandidates);
  if (safeCandidates.length < 2) return [];

  const entries: VersusCandidateEntry[] = [];
  const nonVsEntries: VersusCandidateEntry[] = [];

  for (let i = 0; i < safeCandidates.length; i += 1) {
    const product = safeCandidates[i]!;
    const slug = readSafeCatalogRowSlug(product);
    if (!slug || !canBeCatalogVersusSide(slug, itemSlugBySlug)) continue;
    const rawItem = lookupCatalogOwnSlug(itemSlugBySlug, slug);
    const side = resolveCatalogVersusSideSlug(slug, itemSlugBySlug);
    const sideLower = side.toLowerCase();
    const entry: VersusCandidateEntry = {
      product,
      slug,
      slugLower: slug.toLowerCase(),
      sideLower,
      rawItemLower: rawItem ? rawItem.toLowerCase() : '',
      endsWithVs: sideLower.endsWith('-vs'),
    };
    entries.push(entry);
    if (!entry.endsWithVs) {
      nonVsEntries.push(entry);
    }
  }

  if (entries.length < 2 || nonVsEntries.length === 0) return [];

  const allWitnesses = collectPoolVersusWitnesses(entries);
  const nonVsWitnesses = collectPoolVersusWitnesses(nonVsEntries);

  const selectable: CatalogToolbarRow[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entryA = entries[i]!;
    const pool = entryA.endsWithVs ? nonVsWitnesses : allWitnesses;
    let hasPartner = false;
    for (let j = 0; j < pool.length; j += 1) {
      const entryB = pool[j]!;
      if (isValidCatalogVersusPair(entryA.slug, entryB.slug, itemSlugBySlug)) {
        hasPartner = true;
        break;
      }
    }
    if (hasPartner) {
      selectable.push(entryA.product);
    }
  }
  return selectable;
}

export function sanitizeCatalogToolbarText(
  value: unknown,
  fallback = '',
  maxLen = 160
): string {
  const safeFallback =
    typeof fallback === 'string' ? stripLoneSurrogates(fallback) : '';
  if (typeof value !== 'string') return safeFallback;
  const safeMaxLen =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.floor(maxLen)
      : 160;
  const cleaned = stripLoneSurrogates(value)
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\|/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return safeFallback;
  return cleaned.length > safeMaxLen
    ? sliceUtf16Safe(cleaned, safeMaxLen)
    : cleaned;
}

export function sanitizeCatalogPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let num: number;
  if (typeof value === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(value) || HAS_CONTROL_CHAR_RE.test(value)) {
      return 0;
    }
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

export function sanitizeCatalogCount(value: unknown): number {
  let num: number | null;
  if (typeof value === 'string') {
    if (HAS_LONE_SURROGATE_RE.test(value) || HAS_CONTROL_CHAR_RE.test(value)) {
      return 0;
    }
    const trimmed = value.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      !STRICT_CATALOG_DECIMAL_RE.test(trimmed)
    ) {
      return 0;
    }
    num = parseSafeDecimalNumber(trimmed);
  } else if (typeof value === 'number') {
    num = parseSafeDecimalNumber(value);
  } else {
    return 0;
  }
  if (num === null || !Number.isFinite(num) || num <= 0) return 0;
  return Math.min(10_000_000, Math.round(num));
}

function trimOuterDownloadSlugPunctuation(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end) {
    const ch = value.charCodeAt(start);
    if (ch !== 45 && ch !== 46) break;
    start += 1;
  }
  while (end > start) {
    const ch = value.charCodeAt(end - 1);
    if (ch !== 45 && ch !== 46) break;
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function normalizeDownloadSlugToken(raw: string): string {
  const normalized = stripLoneSurrogates(raw)
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/-{2,}/g, '-');
  const sliced = trimOuterDownloadSlugPunctuation(normalized).slice(0, 80);
  const slug = trimOuterDownloadSlugPunctuation(sliced);
  if (
    !slug ||
    slug.includes('..') ||
    slug.startsWith('.') ||
    slug.endsWith('.')
  ) {
    return '';
  }
  return slug;
}

export function sanitizeCatalogDownloadSlug(
  value: unknown,
  fallback = 'catalog'
): string {
  const safeFallback =
    typeof fallback === 'string'
      ? normalizeDownloadSlugToken(fallback) || 'catalog'
      : 'catalog';
  if (typeof value !== 'string') return safeFallback;
  const slug = normalizeDownloadSlugToken(value);
  return slug || safeFallback;
}

export function resolveCatalogExportSlug(
  p: { slug: string; item_slug?: string },
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  const slug = readSafeCatalogRowSlug(p);
  const mapped = slug ? lookupCatalogOwnSlug(itemSlugBySlug, slug) : undefined;
  const raw = mapped || safeCatalogRowSlug(p);
  return sanitizeCatalogToolbarText(raw, '', 120);
}

export function buildCatalogJsonProductEntry(
  p: CatalogToolbarRow,
  rank: number,
  signal: RadarSignal | null | undefined,
  itemSlugBySlug?: Readonly<Record<string, string>> | null,
  fallbackCategorySlug?: string | null
) {
  const rawUser = safeResolveUserRating(p);
  const expertScore10 = safeResolveExpertRating10(p);
  const expertScoreOrigin = safeReadExpertScoreOrigin(p);
  const currency = resolveCatalogExportCurrency(p, fallbackCategorySlug);
  const minPrice = sanitizeCatalogPriceVnd(
    readSafeOwnProp(p, 'min_price'),
    currency
  );
  return {
    rank,
    slug: resolveCatalogExportSlug(p, itemSlugBySlug),
    name: sanitizeCatalogToolbarText(readSafeOwnProp(p, 'name'), 'Unknown'),
    brand: sanitizeCatalogToolbarText(readSafeOwnProp(p, 'brand'), '', 80),
    userRating: rawUser > 0 ? rawUser : null,
    ratingScore5: rawUser > 0 ? displayedScore5(rawUser) : null,
    expertRating: expertScore10,
    ...(expertScoreOrigin ? { expertScoreOrigin } : {}),
    currency,
    minPrice,
    minPriceVnd: minPrice,
    dealRadar: safeRadarExportFields(signal),
  };
}

export function buildCatalogItemSlugMap(
  products: readonly CatalogToolbarRow[],
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): Record<string, string> {
  const map: Record<string, string> = {};
  if (isPlainRecord(itemSlugBySlug)) {
    let keys: string[] = [];
    try {
      keys = Object.keys(itemSlugBySlug);
    } catch {
      keys = [];
    }
    for (let i = 0; i < keys.length; i += 1) {
      const slug = keys[i]!;
      if (!slug || UNSAFE_OBJECT_KEYS.has(slug.toLowerCase())) continue;
      const itemSlug = readSafeOwnProp(itemSlugBySlug, slug);
      if (typeof itemSlug === 'string' && itemSlug) {
        const cleanItemSlug = stripLoneSurrogates(itemSlug);
        if (cleanItemSlug) {
          setCatalogOwnSlug(map, slug, cleanItemSlug);
        }
      }
    }
  }
  const safeProducts = collectSafeCatalogProducts(products);
  for (let i = 0; i < safeProducts.length; i += 1) {
    const p = safeProducts[i]!;
    const slug = readSafeCatalogRowSlug(p);
    if (!slug || HAS_LONE_SURROGATE_RE.test(slug)) continue;
    const rowSlug = safeCatalogRowSlug(p);
    if (rowSlug && rowSlug !== slug && !Object.hasOwn(map, slug)) {
      setCatalogOwnSlug(map, slug, rowSlug);
    }
  }
  return map;
}

export type CatalogExportCurrencyMode = 'VND' | 'PCT' | 'MIXED';

function resolveExplicitMasterCategorySlug(
  p: Pick<MasterProduct, 'category_id' | 'metadata' | 'specifications'>
): string | null {
  if (!isPlainRecord(p)) return null;
  const rawMeta = readSafeOwnProp(p, 'metadata');
  const meta = isPlainRecord(rawMeta) ? rawMeta : null;
  const rawSpecs = readSafeOwnProp(p, 'specifications');
  const specs = isPlainRecord(rawSpecs) ? rawSpecs : null;
  const candidates = [
    meta ? readSafeOwnProp(meta, 'category_slug') : undefined,
    specs ? readSafeOwnProp(specs, 'category_slug') : undefined,
    readSafeOwnProp(p, 'category_id'),
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (typeof candidate !== 'string') continue;
    const cleaned = stripLoneSurrogates(candidate)
      .replace(CONTROL_CHARS_RE, '')
      .trim()
      .toLowerCase();
    if (isCanonicalCategorySlug(cleaned)) return cleaned;
  }
  return null;
}

function resolveCatalogExportCurrency(
  p: Pick<
    MasterProduct,
    'slug' | 'name' | 'model' | 'category_id' | 'metadata' | 'specifications'
  >,
  fallbackCategorySlug?: string | null
): 'VND' | 'PCT' {
  if (!isPlainRecord(p)) {
    if (fallbackCategorySlug) {
      try {
        return resolveListingPriceCurrency({
          categorySlug: fallbackCategorySlug,
        });
      } catch {
        return 'VND';
      }
    }
    return 'VND';
  }
  let direct: 'VND' | 'PCT' = 'VND';
  try {
    direct = resolveListingPriceCurrency({ master: p });
  } catch {
    direct = 'VND';
  }
  if (direct === 'PCT') return 'PCT';
  const rawMeta = readSafeOwnProp(p, 'metadata');
  const meta = isPlainRecord(rawMeta) ? rawMeta : null;
  const rawMetaCurrency = meta ? readSafeOwnProp(meta, 'currency') : undefined;
  const hasExplicitCurrency =
    typeof rawMetaCurrency === 'string' && rawMetaCurrency.trim().length > 0;
  const hasExplicitMasterCategory = Boolean(
    hasExplicitCurrency || resolveExplicitMasterCategorySlug(p)
  );
  if (!hasExplicitMasterCategory && fallbackCategorySlug) {
    try {
      return resolveListingPriceCurrency({
        categorySlug: fallbackCategorySlug,
        master: p,
      });
    } catch {
      return direct;
    }
  }
  return direct;
}

export function resolveCatalogCsvCurrencyMode(
  products: readonly CatalogToolbarRow[],
  fallbackCategorySlug?: string | null
): CatalogExportCurrencyMode {
  const safeProducts = collectSafeCatalogProducts(products);
  if (safeProducts.length === 0) {
    if (!fallbackCategorySlug) return 'VND';
    try {
      return resolveListingPriceCurrency({
        categorySlug: fallbackCategorySlug,
      });
    } catch {
      return 'VND';
    }
  }
  let hasVnd = false;
  let hasPct = false;
  for (let i = 0; i < safeProducts.length; i += 1) {
    const p = safeProducts[i]!;
    const cur = resolveCatalogExportCurrency(p, fallbackCategorySlug);
    if (cur === 'PCT') hasPct = true;
    else hasVnd = true;
    if (hasVnd && hasPct) return 'MIXED';
  }
  return hasPct ? 'PCT' : 'VND';
}

export function buildCatalogCsvHeaders(
  currencyMode: CatalogExportCurrencyMode = 'VND',
  options?: { readonly isAutomatedBenchmarkOnly?: boolean }
): string[] {
  const minPriceHeader =
    currencyMode === 'PCT'
      ? 'MinPricePCT'
      : currencyMode === 'MIXED'
        ? 'MinPrice'
        : 'MinPriceVND';
  const maxPriceHeader =
    currencyMode === 'PCT'
      ? 'MaxPricePCT'
      : currencyMode === 'MIXED'
        ? 'MaxPrice'
        : 'MaxPriceVND';
  return [
    'Rank',
    'Slug',
    'Name',
    'Brand',
    'Category',
    'UserRating5',
    options?.isAutomatedBenchmarkOnly
      ? 'AutomatedBenchmarkRating5'
      : 'ExpertRating5',
    'AuthenticReviewCount',
    'MerchantCount',
    minPriceHeader,
    maxPriceHeader,
    ...RADAR_CSV_HEADERS,
    'PriceCurrency',
  ];
}

export function buildCatalogCsvRow(
  p: CatalogToolbarRow,
  rank: number,
  safeCategorySlug: string,
  radar: RadarSignal | null | undefined,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string[] {
  const rawUser = safeResolveUserRating(p);
  const userRating = rawUser > 0 ? rawUser : null;
  const expertStars5 = expertScore10ToStars5(safeResolveExpertRating10(p));
  const currency = resolveCatalogExportCurrency(p, safeCategorySlug);
  const minPrice = sanitizeCatalogPriceVnd(
    readSafeOwnProp(p, 'min_price'),
    currency
  );
  const maxPrice = sanitizeCatalogPriceVnd(
    readSafeOwnProp(p, 'max_price'),
    currency
  );
  return [
    String(rank),
    resolveCatalogExportSlug(p, itemSlugBySlug),
    sanitizeCatalogToolbarText(readSafeOwnProp(p, 'name'), 'Unknown'),
    sanitizeCatalogToolbarText(readSafeOwnProp(p, 'brand'), '', 80),
    safeCategorySlug,
    userRating != null ? formatScoreFixed(displayedScore5(userRating), 1) : '',
    expertStars5 != null ? formatScoreFixed(expertStars5, 1) : '',
    String(sanitizeCatalogCount(safeResolveEffectiveReviewCount(p))),
    String(sanitizeCatalogCount(readSafeOwnProp(p, 'merchant_count'))),
    minPrice > 0 ? String(minPrice) : '',
    maxPrice > 0 ? String(maxPrice) : '',
    ...safeRadarCsvCells(radar),
    currency,
  ];
}

export type CatalogMarkdownKey =
  | 'toolbar.mdTitle'
  | 'toolbar.mdColModel'
  | 'toolbar.mdColBrand'
  | 'toolbar.mdColUserRating'
  | 'toolbar.mdColExpertScore'
  | 'toolbar.mdColAutomatedBenchmarkScore'
  | 'toolbar.mdColAuthenticReviews'
  | 'toolbar.mdColMinPrice'
  | 'toolbar.mdColPriceSignal'
  | 'toolbar.unratedText';

export function formatCatalogMarkdownPriceHeader(
  rawVndHeader: string,
  currencyMode: CatalogExportCurrencyMode
): string {
  if (currencyMode === 'VND') return rawVndHeader;
  const trimmed = rawVndHeader.trim();
  const base =
    trimmed.replace(/(?<!\s)\s*\((?:VND|VNĐ)\)$/i, '').trim() || rawVndHeader;
  return currencyMode === 'PCT' ? `${base} (PCT)` : base;
}

export function buildCatalogMarkdown(
  products: readonly CatalogToolbarRow[],
  categoryTitle: string,
  radarFor: (slug: string) => RadarSignal | null | undefined,
  locale: string,
  t: (
    key: CatalogMarkdownKey,
    values?: Record<string, string | number>
  ) => string,
  fallbackCategorySlug?: string | null
): string {
  const safeProducts = collectSafeCatalogProducts(products);
  const safeLocale = normalizeCatalogLocale(locale);
  const safeTitle = sanitizeCatalogToolbarText(
    categoryTitle,
    'smartphones',
    120
  );
  const currencyMode = resolveCatalogCsvCurrencyMode(
    safeProducts,
    fallbackCategorySlug
  );
  const minPriceHeader = formatCatalogMarkdownPriceHeader(
    sanitizeCatalogToolbarText(
      safeCatalogTranslate(
        t,
        'toolbar.mdColMinPrice',
        undefined,
        'Min price (VND)'
      ),
      'Min price (VND)'
    ),
    currencyMode
  );
  const expertScoredRows = safeProducts.filter(
    (p) => safeResolveExpertRating10(p) != null
  );
  const allAutomatedBenchmark =
    expertScoredRows.length > 0 &&
    expertScoredRows.every((p) => safeIsAutomatedBenchmarkOnly(p));
  const headers = [
    '#',
    sanitizeCatalogToolbarText(
      safeCatalogTranslate(t, 'toolbar.mdColModel', undefined, 'Item'),
      'Item'
    ),
    sanitizeCatalogToolbarText(
      safeCatalogTranslate(t, 'toolbar.mdColBrand', undefined, 'Brand'),
      'Brand'
    ),
    sanitizeCatalogToolbarText(
      safeCatalogTranslate(
        t,
        'toolbar.mdColUserRating',
        undefined,
        'User rating (/5.0)'
      ),
      'User rating (/5.0)'
    ),
    sanitizeCatalogToolbarText(
      allAutomatedBenchmark
        ? safeCatalogTranslate(
            t,
            'toolbar.mdColAutomatedBenchmarkScore',
            undefined,
            'Automated benchmark score (5-star scale)'
          )
        : safeCatalogTranslate(
            t,
            'toolbar.mdColExpertScore',
            undefined,
            'Expert score (5-star scale)'
          ),
      allAutomatedBenchmark
        ? 'Automated benchmark score (5-star scale)'
        : 'Expert score (5-star scale)'
    ),
    sanitizeCatalogToolbarText(
      safeCatalogTranslate(
        t,
        'toolbar.mdColAuthenticReviews',
        undefined,
        'Authentic reviews'
      ),
      'Authentic reviews'
    ),
    minPriceHeader,
    sanitizeCatalogToolbarText(
      safeCatalogTranslate(
        t,
        'toolbar.mdColPriceSignal',
        undefined,
        'Price signal'
      ),
      'Price signal'
    ),
  ];
  const sep = headers.map(() => '---');
  const unratedText = safeCatalogTranslate(
    t,
    'toolbar.unratedText',
    undefined,
    '-'
  );
  const cleanFallback =
    typeof fallbackCategorySlug === 'string'
      ? stripLoneSurrogates(fallbackCategorySlug)
          .replace(CONTROL_CHARS_RE, '')
          .trim()
          .toLowerCase()
      : '';
  const rows = safeProducts.map((p, idx) => {
    const rawUser = safeResolveUserRating(p);
    const userRating = rawUser > 0 ? rawUser : null;
    const expertScore10 = safeResolveExpertRating10(p);
    const rowSlug = readSafeCatalogRowSlug(p);
    const radar = safeCallRadarFor(radarFor, rowSlug);
    const productCategorySlug =
      resolveExplicitMasterCategorySlug(p) ||
      (isCanonicalCategorySlug(cleanFallback)
        ? cleanFallback
        : safeGetMasterProductCategorySlug(p));
    const currency = resolveCatalogExportCurrency(p, fallbackCategorySlug);
    const minPrice = sanitizeCatalogPriceVnd(
      readSafeOwnProp(p, 'min_price'),
      currency
    );
    const authReviews = sanitizeCatalogCount(
      safeResolveEffectiveReviewCount(p)
    );
    return [
      String(idx + 1),
      sanitizeCatalogToolbarText(readSafeOwnProp(p, 'name'), 'Unknown'),
      sanitizeCatalogToolbarText(readSafeOwnProp(p, 'brand'), '-', 80),
      userRating != null
        ? formatStarsText(displayedScore5(userRating), safeLocale)
        : unratedText,
      formatExpertStarsText(expertScore10, safeLocale) ?? unratedText,
      formatNumber(authReviews, safeLocale),
      minPrice > 0
        ? formatListingPrice(minPrice, currency, safeLocale, {
            categorySlug: productCategorySlug,
          })
        : '-',
      safeRadarMarkdownCell(radar, safeLocale),
    ];
  });

  return [
    safeCatalogTranslate(
      t,
      'toolbar.mdTitle',
      { title: safeTitle, count: safeProducts.length },
      `### ${safeTitle} (${safeProducts.length})`
    ),
    '',
    `| ${headers.join(' | ')} |`,
    `| ${sep.join(' | ')} |`,
    ...rows.map((r) => `| ${r.join(' | ')} |`),
  ].join('\n');
}

interface CategoryCatalogToolbarProps {
  readonly categorySlug: string;
  readonly categoryTitle: string;
  readonly products: readonly CatalogToolbarRow[];
  readonly dealRadar?: CrossPlatformDealRadarResponse | null;
  readonly itemSlugBySlug?: Readonly<Record<string, string>>;
}

export default function CategoryCatalogToolbar({
  categorySlug,
  categoryTitle,
  products,
  dealRadar,
  itemSlugBySlug,
}: CategoryCatalogToolbarProps) {
  const t = useTranslations('catalog');
  const locale = normalizeCatalogLocale(useLocale());
  const [slugA, setSlugA] = useState<string>('');
  const [slugB, setSlugB] = useState<string>('');
  const [copiedCatalogMd, setCopiedCatalogMd] = useState(false);

  const mountedRef = useRef(true);
  const copiedMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedMdSeqRef = useRef(0);
  const objectUrlRevokerRef = useRef<CatalogDeferredObjectUrlRevoker | null>(
    null
  );

  const clearCopiedMdTimer = () => {
    if (copiedMdTimerRef.current !== null) {
      clearTimeout(copiedMdTimerRef.current);
      copiedMdTimerRef.current = null;
    }
  };

  const getObjectUrlRevoker = () => {
    if (objectUrlRevokerRef.current === null) {
      objectUrlRevokerRef.current = createCatalogDeferredObjectUrlRevoker();
    }
    return objectUrlRevokerRef.current;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copiedMdSeqRef.current += 1;
      clearCopiedMdTimer();
      objectUrlRevokerRef.current?.flushAll();
    };
  }, []);

  const radarIndex = useDealRadarIndex(dealRadar);
  const radarFor = (slug: string): RadarSignal | null | undefined => {
    if (!slug) return null;
    try {
      return getRadarSignal(radarIndex, slug);
    } catch {
      return null;
    }
  };

  const safeProducts = useMemo(
    () => collectSafeCatalogProducts(products),
    [products]
  );

  const safeCategorySlug = sanitizeCatalogDownloadSlug(
    categorySlug,
    'smartphones'
  );
  const safeCategoryTitle = sanitizeCatalogToolbarText(
    categoryTitle,
    safeCategorySlug,
    120
  );

  const resolvedItemSlugBySlug = useMemo(
    () => buildCatalogItemSlugMap(safeProducts, itemSlugBySlug),
    [safeProducts, itemSlugBySlug]
  );

  const validCandidates = useMemo(
    () =>
      filterValidCatalogVersusCandidates(safeProducts, resolvedItemSlugBySlug),
    [safeProducts, resolvedItemSlugBySlug]
  );

  const selectableProductsA = useMemo(
    () =>
      filterSelectableCatalogProductsA(validCandidates, resolvedItemSlugBySlug),
    [validCandidates, resolvedItemSlugBySlug]
  );

  const effectiveSlugA = useMemo(() => {
    if (
      slugA &&
      selectableProductsA.some((p) => readSafeCatalogRowSlug(p) === slugA)
    ) {
      return slugA;
    }
    const first = selectableProductsA[0];
    return first ? readSafeCatalogRowSlug(first) : '';
  }, [slugA, selectableProductsA]);

  const selectableProductsB = useMemo(() => {
    if (!effectiveSlugA) return [];
    return validCandidates.filter((p) => {
      const candidateSlug = readSafeCatalogRowSlug(p);
      return (
        candidateSlug !== '' &&
        isValidCatalogVersusPair(
          effectiveSlugA,
          candidateSlug,
          resolvedItemSlugBySlug
        )
      );
    });
  }, [effectiveSlugA, validCandidates, resolvedItemSlugBySlug]);

  const effectiveSlugB = useMemo(() => {
    if (
      slugB &&
      selectableProductsB.some((p) => readSafeCatalogRowSlug(p) === slugB)
    ) {
      return slugB;
    }
    const first = selectableProductsB[0];
    return first ? readSafeCatalogRowSlug(first) : '';
  }, [slugB, selectableProductsB]);

  const handleCopyCatalogMarkdown = async () => {
    if (safeProducts.length === 0) return;
    await runGuardedCatalogCopy(
      async () => {
        const clipboard = readSafeCatalogClipboard();
        if (!clipboard) return false;
        let md: string;
        try {
          md = buildCatalogMarkdown(
            safeProducts,
            safeCategoryTitle,
            radarFor,
            locale,
            t,
            safeCategorySlug
          );
        } catch {
          return false;
        }
        if (!md) return false;
        return writeCatalogTextToClipboardWithTimeout(clipboard, md);
      },
      {
        mountedRef,
        seqRef: copiedMdSeqRef,
        timerRef: copiedMdTimerRef,
        setCopied: setCopiedCatalogMd,
        clearTimer: clearCopiedMdTimer,
        resetDelayMs: CATALOG_COPIED_MD_RESET_DELAY_MS,
      }
    );
  };

  const handleDownloadCatalogCsv = () => {
    if (safeProducts.length === 0) return;
    try {
      const expertScored = safeProducts.filter(
        (p) => safeResolveExpertRating10(p) !== null
      );
      const allAutomated =
        expertScored.length > 0 &&
        expertScored.every((p) => safeIsAutomatedBenchmarkOnly(p));
      const headers = buildCatalogCsvHeaders(
        resolveCatalogCsvCurrencyMode(safeProducts, safeCategorySlug),
        { isAutomatedBenchmarkOnly: allAutomated }
      );
      const rows = safeProducts.map((p, idx) =>
        buildCatalogCsvRow(
          p,
          idx + 1,
          safeCategorySlug,
          radarFor(readSafeCatalogRowSlug(p)),
          resolvedItemSlugBySlug
        )
      );

      const csvContent =
        '\uFEFF' +
        [
          headers.map(escapeCsvCell).join(','),
          ...rows.map((r) => r.map(escapeCsvCell).join(',')),
        ].join('\r\n');

      triggerCatalogBlobDownload(
        csvContent,
        'text/csv;charset=utf-8;',
        `rate-catalog-${safeCategorySlug}.csv`,
        { revoker: getObjectUrlRevoker() }
      );
    } catch {
      // Ignore browser download / Blob API errors
    }
  };

  const handleDownloadCategoryJson = () => {
    if (safeProducts.length === 0) return;
    try {
      const payload = {
        source: 'Rate Category Catalog',
        categorySlug: safeCategorySlug,
        categoryTitle: safeCategoryTitle,
        exportedAt: new Date().toISOString(),
        productCount: safeProducts.length,
        products: safeProducts.map((p, idx) =>
          buildCatalogJsonProductEntry(
            p,
            idx + 1,
            radarFor(readSafeCatalogRowSlug(p)),
            resolvedItemSlugBySlug,
            safeCategorySlug
          )
        ),
      };
      const serialized = JSON.stringify(payload, null, 2);
      if (typeof serialized !== 'string') return;
      triggerCatalogBlobDownload(
        serialized,
        'application/json;charset=utf-8;',
        `rate-catalog-${safeCategorySlug}.json`,
        { revoker: getObjectUrlRevoker() }
      );
    } catch {
      // Ignore browser download / Blob API / JSON serialization errors
    }
  };

  if (safeProducts.length === 0) return null;

  return (
    <Card className="rate-catalog-toolbar mb-[16px] px-[16px] py-[14px]">
      <div className="flex flex-wrap items-center justify-between gap-x-[8px] gap-y-[12px]">
        {effectiveSlugA &&
        effectiveSlugB &&
        isValidCatalogVersusPair(
          effectiveSlugA,
          effectiveSlugB,
          resolvedItemSlugBySlug
        ) ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-[8px]">
            <span className="text-[14px] font-semibold text-fg-primary">
              {t('toolbar.quick1v1Label', { title: safeCategoryTitle })}
            </span>
            <Select
              size="sm"
              className="w-auto max-w-[190px] text-[14px]"
              value={effectiveSlugA}
              onChange={(e) => setSlugA(e.target.value)}
              aria-label={t('toolbar.selectDeviceAAria')}
            >
              {selectableProductsA.map((p) => {
                const optionSlug = readSafeCatalogRowSlug(p);
                const rawName = readSafeOwnProp(p, 'name');
                return (
                  <option key={optionSlug} value={optionSlug}>
                    {typeof rawName === 'string' ? rawName : ''}
                  </option>
                );
              })}
            </Select>
            <span
              className="text-[var(--rate-text-min)] font-bold text-fg-muted uppercase"
              aria-hidden="true"
            >
              vs
            </span>
            <Select
              size="sm"
              className="w-auto max-w-[190px] text-[14px]"
              value={effectiveSlugB}
              onChange={(e) => setSlugB(e.target.value)}
              aria-label={t('toolbar.selectDeviceBAria')}
            >
              {selectableProductsB.map((p) => {
                const optionSlug = readSafeCatalogRowSlug(p);
                const rawName = readSafeOwnProp(p, 'name');
                return (
                  <option key={optionSlug} value={optionSlug}>
                    {typeof rawName === 'string' ? rawName : ''}
                  </option>
                );
              })}
            </Select>
            <Button variant="primary" size="sm" asChild>
              <IntentLink
                href={versusHref(
                  effectiveSlugA,
                  effectiveSlugB,
                  resolvedItemSlugBySlug
                )}
                data-testid="catalog-1v1-go-btn"
              >
                {t('toolbar.versusGoBtn')}
              </IntentLink>
            </Button>
          </div>
        ) : (
          <div />
        )}

        <ExportMenu label={t('toolbar.exportMenu')} className="ml-auto">
          {(close) => (
            <>
              <button
                type="button"
                onClick={handleCopyCatalogMarkdown}
                data-testid="copy-catalog-md-btn"
              >
                {copiedCatalogMd
                  ? t('toolbar.copiedMdBtn')
                  : t('toolbar.copyMdBtn')}
              </button>
              <button
                type="button"
                onClick={() => {
                  handleDownloadCatalogCsv();
                  close();
                }}
                data-testid="download-catalog-csv-btn"
              >
                {t('toolbar.exportCsvBtn')}
              </button>
              <button
                type="button"
                onClick={() => {
                  handleDownloadCategoryJson();
                  close();
                }}
                data-testid="download-catalog-json-btn"
              >
                {t('toolbar.exportJsonBtn')}
              </button>
            </>
          )}
        </ExportMenu>
      </div>
    </Card>
  );
}
