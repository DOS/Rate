'use client';

import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import AiDealHuntButton from '@/components/ai/AiDealHuntButton';
import ExportMenu from '@/components/elementary/ExportMenu';
import { Button } from '@/components/ui/button';
import type ProductShareAuditButton from '@/components/leaderboard/ProductShareAuditButton';
import type ProductSpecsExportToolbar from '@/components/leaderboard/ProductSpecsExportToolbar';
import type { RadarSignal } from '@/lib/deal-radar-format';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  parseSafeDecimalNumber,
  safeIsArray,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';

export type LazyExportCurrency = 'VND' | 'PCT';

export const LAZY_CLIPBOARD_WRITE_TIMEOUT_MS = 5_000;
export const LAZY_OBJECT_URL_REVOKE_DELAY_MS = 1_000;
export const SPECS_COPIED_MD_RESET_DELAY_MS = 2_500;
export const SHARE_COPIED_MD_RESET_DELAY_MS = 2_200;
export const SHARE_COPIED_URL_RESET_DELAY_MS = 2_000;

const DEFAULT_EXPORT_FILENAME = 'rate-export.txt';
const DEFAULT_EXPORT_ORIGIN = 'https://rate.vn';
const MAX_EXPORT_FILENAME_LENGTH = 128;
const MAX_RADAR_PCT = 10_000;
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const UNSAFE_FILENAME_CHARS_RE = /[/\\:*?"<>|]+/g;
const EXPORT_FILENAME_EXT_RE = /(\.[a-z0-9]{1,8})$/i;
const UNSET = Symbol('unset');

export interface LazyClipboardWriteLike {
  readonly writeText?: (text: string) => Promise<void> | void;
}

export interface SafeLazyWindowLocationSnapshot {
  readonly href: string | null;
  readonly pathname: string | null;
  readonly search: string | null;
}

export interface LazyDownloadAnchorLike {
  href: string;
  download: string;
  rel: string;
  style?: { display?: string } | null;
  parentNode?: {
    readonly removeChild?: (node: LazyDownloadAnchorLike) => unknown;
  } | null;
  click: () => void;
  remove?: () => void;
}

export interface LazyDownloadDocumentLike {
  readonly createElement: (tag: 'a') => LazyDownloadAnchorLike;
  readonly body?: {
    readonly appendChild?: (node: LazyDownloadAnchorLike) => unknown;
    readonly removeChild?: (node: LazyDownloadAnchorLike) => unknown;
  } | null;
}

export interface DeferredObjectUrlRevoker {
  readonly schedule: (objectUrl: string) => void;
  readonly flushAll: () => void;
  readonly pendingCount: () => number;
}

export interface GuardedLazyCopyController {
  readonly mountedRef: { readonly current: boolean };
  readonly seqRef: { current: number };
  readonly timerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly setCopied: (copied: boolean) => void;
  readonly clearTimer: () => void;
  readonly resetDelayMs: number;
}

export interface GuardedLazyDownloadController {
  readonly mountedRef: { readonly current: boolean };
  readonly seqRef: { current: number };
  readonly close?: unknown;
}

export type SpecsExportModules = readonly [
  typeof import('@/components/leaderboard/ProductSpecsExportToolbar'),
  typeof import('@/lib/deal-radar-format'),
];

export type ShareAuditExportModules = readonly [
  typeof import('@/components/leaderboard/ProductShareAuditButton'),
  typeof import('@/lib/deal-radar-format'),
  typeof import('@/lib/csv-safe'),
  typeof import('@/lib/rating-display'),
];

function trimOuterFilenameEdgeChars(value: string): string {
  let start = 0;
  let end = value.length;
  while (
    start < end &&
    (value.charCodeAt(start) === 45 ||
      value.charCodeAt(start) === 46 ||
      value.charCodeAt(start) === 32)
  ) {
    start += 1;
  }
  while (
    end > start &&
    (value.charCodeAt(end - 1) === 45 ||
      value.charCodeAt(end - 1) === 46 ||
      value.charCodeAt(end - 1) === 32)
  ) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function cleanFilenameCandidate(raw: string, maxLen: number): string {
  const bounded = sliceUtf16Safe(raw, Math.max(maxLen * 4, 512));
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
    .replace(UNSAFE_FILENAME_CHARS_RE, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  const trimmed = trimOuterFilenameEdgeChars(cleaned);
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    return '';
  }
  if (trimmed.length <= maxLen) {
    return trimmed;
  }
  const extMatch = trimmed.match(EXPORT_FILENAME_EXT_RE);
  if (extMatch && extMatch[1] && extMatch[1].length < maxLen) {
    const ext = extMatch[1];
    const stemRaw = trimmed.slice(0, trimmed.length - ext.length);
    const stem = trimOuterFilenameEdgeChars(
      sliceUtf16Safe(stemRaw, maxLen - ext.length)
    );
    if (stem) {
      return `${stem}${ext}`;
    }
  }
  const sliced = trimOuterFilenameEdgeChars(sliceUtf16Safe(trimmed, maxLen));
  return sliced && sliced !== '.' && sliced !== '..' ? sliced : '';
}

export function sanitizeExportFilename(
  raw: unknown,
  fallback = DEFAULT_EXPORT_FILENAME,
  maxLen = MAX_EXPORT_FILENAME_LENGTH
): string {
  const safeMax =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen >= 8
      ? Math.min(255, Math.floor(maxLen))
      : MAX_EXPORT_FILENAME_LENGTH;
  const safeFallback =
    typeof fallback === 'string'
      ? cleanFilenameCandidate(fallback, safeMax) || DEFAULT_EXPORT_FILENAME
      : DEFAULT_EXPORT_FILENAME;
  if (typeof raw !== 'string') return safeFallback;
  return cleanFilenameCandidate(raw, safeMax) || safeFallback;
}

export function parseSafeExportDownloadUrl(rawUrl: unknown): string | null {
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
      : new URL(trimmed, DEFAULT_EXPORT_ORIGIN);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return null;
    }
    if (!isAbsolute && parsed.origin !== DEFAULT_EXPORT_ORIGIN) {
      return null;
    }
    return isAbsolute
      ? parsed.href
      : `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function normalizeLazyExportCurrency(
  value: unknown
): LazyExportCurrency {
  if (
    typeof value !== 'string' ||
    HAS_LONE_SURROGATE_RE.test(value) ||
    HAS_CONTROL_CHAR_RE.test(value)
  ) {
    return 'VND';
  }
  return value.trim().toUpperCase() === 'PCT' ? 'PCT' : 'VND';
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

export function sanitizeLazyExportRadarSignal(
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

export function serializeLazyExportJson(payload: unknown): string | null {
  try {
    const serialized = JSON.stringify(payload, null, 2);
    return typeof serialized === 'string' ? serialized : null;
  } catch {
    return null;
  }
}

export function safeInvokeClose(close: unknown): void {
  if (typeof close !== 'function') return;
  try {
    (close as () => void)();
  } catch {
    // Ignore menu close callback failures.
  }
}

function isModuleObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    Object.getPrototypeOf(value);
    return true;
  } catch {
    return false;
  }
}

function hasModuleFunctions(
  mod: unknown,
  keys: readonly string[]
): mod is Record<string, unknown> {
  if (!isModuleObject(mod)) return false;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    try {
      if (typeof mod[key] !== 'function') return false;
    } catch {
      return false;
    }
  }
  return true;
}

function hasStringArrayExport(mod: unknown, key: string): boolean {
  if (!isModuleObject(mod)) return false;
  try {
    const val = mod[key];
    if (!safeIsArray(val) || val.length > 64) return false;
    for (let i = 0; i < val.length; i += 1) {
      if (!Object.hasOwn(val, i) || typeof val[i] !== 'string') return false;
    }
    return true;
  } catch {
    return false;
  }
}

const SPECS_TOOLBAR_REQUIRED_FNS = [
  'sanitizeSpecExportText',
  'sanitizeSpecDownloadSlug',
  'buildProductSpecExportRows',
  'formatSpecsMarkdownTable',
  'buildSpecsCsvContent',
  'buildSpecsJsonPayload',
] as const;

const SPECS_RADAR_REQUIRED_FNS = ['radarMarkdownCell'] as const;

const SHARE_AUDIT_REQUIRED_FNS = [
  'buildShareAuditMarkdown',
  'sanitizeShareAuditUrl',
  'normalizeShareAuditFields',
  'sanitizeShareAuditText',
  'resolveShareAuditOgDownloadUrl',
] as const;

const SHARE_RADAR_REQUIRED_FNS = [
  'radarCsvCells',
  'radarExportFields',
] as const;

const SHARE_CSV_REQUIRED_FNS = ['escapeCsvCell'] as const;

const SHARE_RATING_REQUIRED_FNS = [
  'expertScore10ToStars5',
  'formatScoreFixed',
] as const;

export function validateSpecsExportModules(
  raw: unknown
): SpecsExportModules | null {
  if (!safeIsArray(raw)) return null;
  let toolbarMod: unknown;
  let radarMod: unknown;
  try {
    if (raw.length < 2) return null;
    toolbarMod = raw[0];
    radarMod = raw[1];
  } catch {
    return null;
  }
  if (
    !hasModuleFunctions(toolbarMod, SPECS_TOOLBAR_REQUIRED_FNS) ||
    !hasModuleFunctions(radarMod, SPECS_RADAR_REQUIRED_FNS)
  ) {
    return null;
  }
  return [
    toolbarMod as SpecsExportModules[0],
    radarMod as SpecsExportModules[1],
  ] as const;
}

export function validateShareAuditModules(
  raw: unknown
): ShareAuditExportModules | null {
  if (!safeIsArray(raw)) return null;
  let shareMod: unknown;
  let radarMod: unknown;
  let csvMod: unknown;
  let ratingMod: unknown;
  try {
    if (raw.length < 4) return null;
    shareMod = raw[0];
    radarMod = raw[1];
    csvMod = raw[2];
    ratingMod = raw[3];
  } catch {
    return null;
  }
  if (
    !hasModuleFunctions(shareMod, SHARE_AUDIT_REQUIRED_FNS) ||
    !hasModuleFunctions(radarMod, SHARE_RADAR_REQUIRED_FNS) ||
    !hasStringArrayExport(radarMod, 'RADAR_CSV_HEADERS') ||
    !hasModuleFunctions(csvMod, SHARE_CSV_REQUIRED_FNS) ||
    !hasModuleFunctions(ratingMod, SHARE_RATING_REQUIRED_FNS)
  ) {
    return null;
  }
  return [
    shareMod as ShareAuditExportModules[0],
    radarMod as ShareAuditExportModules[1],
    csvMod as ShareAuditExportModules[2],
    ratingMod as ShareAuditExportModules[3],
  ] as const;
}

export function createValidatedModuleLoader<T>(
  rawLoader: () => Promise<unknown>,
  validate: (raw: unknown) => T | null
): () => Promise<T> {
  let cached: Promise<T> | null = null;
  return () => {
    if (!cached) {
      cached = Promise.resolve()
        .then(rawLoader)
        .then((raw) => {
          const validated = validate(raw);
          if (!validated) {
            throw new Error('Malformed lazy export module');
          }
          return validated;
        })
        .catch((err) => {
          cached = null;
          throw err;
        });
    }
    return cached;
  };
}

export function readSafeLazyWindowLocation(
  winOverride: unknown = UNSET
): SafeLazyWindowLocationSnapshot {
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

export function resolveSafeCopyLinkUrl(
  rawHref: unknown,
  sanitizeUrl: (url: unknown) => unknown
): string | null {
  const validRaw = parseSafeExportDownloadUrl(rawHref);
  if (!validRaw) {
    return null;
  }
  if (typeof sanitizeUrl !== 'function') {
    return null;
  }
  let sanitized: unknown;
  try {
    sanitized = sanitizeUrl(validRaw);
  } catch {
    return null;
  }
  return parseSafeExportDownloadUrl(sanitized);
}

export function readSafeLazyClipboard(
  navOverride: unknown = UNSET
): LazyClipboardWriteLike | null {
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
    return clipboard as LazyClipboardWriteLike;
  } catch {
    return null;
  }
}

function readSafeClipboardWriteText(
  clipboard: unknown
): LazyClipboardWriteLike['writeText'] | null {
  if (!clipboard || typeof clipboard !== 'object') return null;
  try {
    const candidate = (clipboard as LazyClipboardWriteLike).writeText;
    return typeof candidate === 'function' ? candidate : null;
  } catch {
    return null;
  }
}

function normalizeClipboardTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return LAZY_CLIPBOARD_WRITE_TIMEOUT_MS;
  }
  return Math.min(30_000, Math.max(10, Math.floor(raw)));
}

function normalizeResetDelayMs(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return fallback;
  }
  return Math.min(60_000, Math.floor(raw));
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
    // Absorb late rejection if timeout wins the race.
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
          // Ignore timer cleanup errors.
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

export async function writeLazyTextToClipboardWithTimeout(
  clipboard: unknown,
  text: string,
  timeoutMs = LAZY_CLIPBOARD_WRITE_TIMEOUT_MS
): Promise<boolean> {
  if (typeof text !== 'string' || !text) return false;
  const writeTextFn = readSafeClipboardWriteText(clipboard);
  if (!writeTextFn) return false;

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

export async function runGuardedLazyCopy(
  prepareText: () => Promise<string | null>,
  controller: GuardedLazyCopyController,
  options?: {
    readonly clipboard?: unknown;
    readonly timeoutMs?: number;
  }
): Promise<boolean> {
  const seq = controller.seqRef.current + 1;
  controller.seqRef.current = seq;
  controller.clearTimer();

  let clipboard: unknown;
  let timeoutMs: unknown;
  try {
    clipboard =
      options && Object.hasOwn(options, 'clipboard')
        ? options.clipboard
        : readSafeLazyClipboard();
    timeoutMs = options?.timeoutMs;
  } catch {
    clipboard = readSafeLazyClipboard();
    timeoutMs = undefined;
  }
  if (!readSafeClipboardWriteText(clipboard)) {
    if (controller.mountedRef.current && controller.seqRef.current === seq) {
      controller.setCopied(false);
    }
    return false;
  }

  let text: string | null = null;
  try {
    const prepared = await prepareText();
    text =
      typeof prepared === 'string' && prepared.length > 0 ? prepared : null;
  } catch {
    text = null;
  }

  if (!controller.mountedRef.current || controller.seqRef.current !== seq) {
    return false;
  }
  if (!text) {
    controller.clearTimer();
    controller.setCopied(false);
    return false;
  }

  const copied = await writeLazyTextToClipboardWithTimeout(
    clipboard,
    text,
    typeof timeoutMs === 'number' ? timeoutMs : LAZY_CLIPBOARD_WRITE_TIMEOUT_MS
  );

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
  const safeDelay = normalizeResetDelayMs(
    controller.resetDelayMs,
    SPECS_COPIED_MD_RESET_DELAY_MS
  );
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

export async function runGuardedLazyDownload<TModules>(
  loadValidatedModules: () => Promise<TModules>,
  executeDownload: (modules: TModules) => boolean | void,
  controller: GuardedLazyDownloadController
): Promise<boolean> {
  const seq = controller.seqRef.current + 1;
  controller.seqRef.current = seq;
  try {
    const modules = await loadValidatedModules();
    if (!controller.mountedRef.current || controller.seqRef.current !== seq) {
      return false;
    }
    return executeDownload(modules) !== false;
  } catch {
    return false;
  } finally {
    if (controller.mountedRef.current && controller.seqRef.current === seq) {
      safeInvokeClose(controller.close);
    }
  }
}

export function createDeferredObjectUrlRevoker(options?: {
  readonly delayMs?: number;
  readonly revokeObjectURL?: (objectUrl: string) => void;
}): DeferredObjectUrlRevoker {
  const pending = new Map<ReturnType<typeof setTimeout>, string>();
  let rawDelayMs: unknown;
  let customRevoke: ((objectUrl: string) => void) | undefined;
  try {
    rawDelayMs = options?.delayMs;
    if (typeof options?.revokeObjectURL === 'function') {
      customRevoke = options.revokeObjectURL;
    }
  } catch {
    rawDelayMs = undefined;
    customRevoke = undefined;
  }
  const delayMs =
    typeof rawDelayMs === 'number' &&
    Number.isFinite(rawDelayMs) &&
    rawDelayMs >= 0
      ? Math.min(60_000, Math.floor(rawDelayMs))
      : LAZY_OBJECT_URL_REVOKE_DELAY_MS;

  const revokeNow = (objectUrl: string) => {
    try {
      if (customRevoke) {
        customRevoke(objectUrl);
      } else if (
        typeof URL !== 'undefined' &&
        typeof URL.revokeObjectURL === 'function'
      ) {
        URL.revokeObjectURL(objectUrl);
      }
    } catch {
      // Ignore revoke errors.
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
        // Ignore timer cleanup errors.
      }
      revokeNow(objectUrl);
    }
  };

  const pendingCount = () => pending.size;

  return { schedule, flushAll, pendingCount };
}

function removeAnchorSafely(
  anchor: LazyDownloadAnchorLike,
  body: NonNullable<LazyDownloadDocumentLike['body']>
): void {
  try {
    if (typeof anchor.remove === 'function') {
      anchor.remove();
    } else if (
      anchor.parentNode &&
      typeof anchor.parentNode.removeChild === 'function'
    ) {
      anchor.parentNode.removeChild(anchor);
    } else if (typeof body.removeChild === 'function') {
      body.removeChild(anchor);
    }
  } catch {
    // Ignore DOM cleanup failure.
  }
}

function hideAnchorSafely(anchor: LazyDownloadAnchorLike): void {
  try {
    if (anchor.style && typeof anchor.style === 'object') {
      anchor.style.display = 'none';
    }
  } catch {
    // Ignore read-only or hostile anchor.style.
  }
}

export function triggerTextDownload(
  filename: string,
  content: string,
  mimeType: string,
  options?: {
    readonly document?: LazyDownloadDocumentLike;
    readonly BlobCtor?: typeof Blob;
    readonly createObjectURL?: (blob: Blob) => string;
    readonly revokeObjectURL?: (objectUrl: string) => void;
    readonly revoker?: DeferredObjectUrlRevoker;
  }
): boolean {
  if (
    typeof content !== 'string' ||
    typeof mimeType !== 'string' ||
    !mimeType.trim()
  ) {
    return false;
  }
  const safeFilename = sanitizeExportFilename(
    filename,
    DEFAULT_EXPORT_FILENAME
  );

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

  let doc: LazyDownloadDocumentLike | undefined;
  let createElementFn: LazyDownloadDocumentLike['createElement'] | undefined;
  try {
    doc =
      options && Object.hasOwn(options, 'document')
        ? options.document
        : typeof document !== 'undefined'
          ? (document as unknown as LazyDownloadDocumentLike)
          : undefined;
    if (doc && typeof doc.createElement === 'function') {
      createElementFn = doc.createElement;
    }
  } catch {
    return false;
  }
  if (!doc || typeof createElementFn !== 'function') return false;

  let body: LazyDownloadDocumentLike['body'] = null;
  let appendChildFn: ((node: LazyDownloadAnchorLike) => unknown) | undefined;
  try {
    body = doc.body ?? null;
    if (body && typeof body.appendChild === 'function') {
      appendChildFn = body.appendChild;
    }
  } catch {
    return false;
  }
  if (!body || typeof appendChildFn !== 'function') return false;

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
  let anchor: LazyDownloadAnchorLike | null = null;
  let appended = false;
  let scheduledDeferredRevoke = false;
  try {
    const blob = new BlobCtor([content], { type: mimeType });
    objectUrl = createUrl(blob);
    if (typeof objectUrl !== 'string' || !objectUrl) return false;
    anchor = createElementFn.call(doc, 'a');
    if (!anchor || typeof anchor.click !== 'function') return false;
    anchor.href = objectUrl;
    anchor.download = safeFilename;
    anchor.rel = 'noopener';
    hideAnchorSafely(anchor);
    appendChildFn.call(body, anchor);
    appended = true;
    anchor.click();
    if (options?.revoker && typeof options.revoker.schedule === 'function') {
      try {
        options.revoker.schedule(objectUrl);
        scheduledDeferredRevoke = true;
      } catch {
        scheduledDeferredRevoke = false;
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && appended) {
      removeAnchorSafely(anchor, body);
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
        // Ignore revoke failure.
      }
    }
  }
}

export function triggerAnchorDownload(
  downloadUrl: unknown,
  filename: string,
  options?: {
    readonly document?: LazyDownloadDocumentLike;
  }
): boolean {
  const safeHref = parseSafeExportDownloadUrl(downloadUrl);
  if (!safeHref) return false;
  const safeFilename = sanitizeExportFilename(
    filename,
    'rate-truth-card-product-4x5.png'
  );

  let doc: LazyDownloadDocumentLike | undefined;
  let createElementFn: LazyDownloadDocumentLike['createElement'] | undefined;
  try {
    doc =
      options && Object.hasOwn(options, 'document')
        ? options.document
        : typeof document !== 'undefined'
          ? (document as unknown as LazyDownloadDocumentLike)
          : undefined;
    if (doc && typeof doc.createElement === 'function') {
      createElementFn = doc.createElement;
    }
  } catch {
    return false;
  }
  if (!doc || typeof createElementFn !== 'function') return false;

  let body: LazyDownloadDocumentLike['body'] = null;
  let appendChildFn: ((node: LazyDownloadAnchorLike) => unknown) | undefined;
  try {
    body = doc.body ?? null;
    if (body && typeof body.appendChild === 'function') {
      appendChildFn = body.appendChild;
    }
  } catch {
    return false;
  }
  if (!body || typeof appendChildFn !== 'function') return false;

  let anchor: LazyDownloadAnchorLike | null = null;
  let appended = false;
  try {
    anchor = createElementFn.call(doc, 'a');
    if (!anchor || typeof anchor.click !== 'function') return false;
    anchor.href = safeHref;
    anchor.download = safeFilename;
    anchor.rel = 'noopener';
    hideAnchorSafely(anchor);
    appendChildFn.call(body, anchor);
    appended = true;
    anchor.click();
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && appended) {
      removeAnchorSafely(anchor, body);
    }
  }
}

/**
 * Lightweight SSR-compatible shell for `ProductSpecsExportToolbar`
 * (DOS/Rate#3740). Renders the exact closed `<ExportMenu>` DOM and `data-testid`
 * triggers immediately while deferring the 795-line spec export module and
 * `@repo/shared-data/rules` spec templates until user interaction.
 */
export function LazyProductSpecsExportToolbar({
  productName,
  productSlug,
  brand,
  specifications,
  keySpecs,
  categorySlug,
  radarSignal,
  customExportRows,
}: ComponentProps<typeof ProductSpecsExportToolbar>) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
  const [copiedSpecsMd, setCopiedSpecsMd] = useState(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);
  const csvSeqRef = useRef(0);
  const jsonSeqRef = useRef(0);
  const objectUrlRevokerRef = useRef<DeferredObjectUrlRevoker | null>(null);
  const moduleLoaderRef = useRef<(() => Promise<SpecsExportModules>) | null>(
    null
  );

  const clearCopyTimer = () => {
    if (copyTimerRef.current !== null) {
      try {
        clearTimeout(copyTimerRef.current);
      } catch {
        // Ignore timer cleanup errors.
      }
      copyTimerRef.current = null;
    }
  };

  const getObjectUrlRevoker = () => {
    if (!objectUrlRevokerRef.current) {
      objectUrlRevokerRef.current = createDeferredObjectUrlRevoker();
    }
    return objectUrlRevokerRef.current;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      csvSeqRef.current += 1;
      jsonSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        try {
          clearTimeout(copyTimerRef.current);
        } catch {
          // Ignore timer cleanup errors.
        }
        copyTimerRef.current = null;
      }
      objectUrlRevokerRef.current?.flushAll();
    };
  }, []);

  const loadModules = () => {
    if (!moduleLoaderRef.current) {
      moduleLoaderRef.current = createValidatedModuleLoader(
        () =>
          Promise.all([
            import('@/components/leaderboard/ProductSpecsExportToolbar'),
            import('@/lib/deal-radar-format'),
          ]),
        validateSpecsExportModules
      );
    }
    return moduleLoaderRef.current();
  };

  const preload = () => {
    void loadModules().catch(() => {
      // Ignore speculative preload errors; click handler retries.
    });
  };

  const handleCopySpecsMarkdown = async () => {
    const safeRadarSignal = sanitizeLazyExportRadarSignal(radarSignal);
    await runGuardedLazyCopy(
      async () => {
        const [toolbarMod, radarMod] = await loadModules();
        const safeProductName = toolbarMod.sanitizeSpecExportText(
          productName,
          'Unknown',
          160
        );
        const safeBrand = toolbarMod.sanitizeSpecExportText(brand, '-', 80);
        const rows = toolbarMod.buildProductSpecExportRows(
          specifications,
          keySpecs,
          categorySlug,
          customExportRows
        );
        return toolbarMod.formatSpecsMarkdownTable(
          safeProductName,
          safeBrand,
          radarMod.radarMarkdownCell(safeRadarSignal, locale),
          rows
        );
      },
      {
        mountedRef,
        seqRef: copySeqRef,
        timerRef: copyTimerRef,
        setCopied: setCopiedSpecsMd,
        clearTimer: clearCopyTimer,
        resetDelayMs: SPECS_COPIED_MD_RESET_DELAY_MS,
      }
    );
  };

  const handleDownloadSpecsCsv = async (close: () => void) => {
    const safeRadarSignal = sanitizeLazyExportRadarSignal(radarSignal);
    await runGuardedLazyDownload(
      loadModules,
      ([toolbarMod]) => {
        const safeProductName = toolbarMod.sanitizeSpecExportText(
          productName,
          'Unknown',
          160
        );
        const safeBrand = toolbarMod.sanitizeSpecExportText(brand, '-', 80);
        const safeSlug = toolbarMod.sanitizeSpecDownloadSlug(
          productSlug,
          'product'
        );
        const rows = toolbarMod.buildProductSpecExportRows(
          specifications,
          keySpecs,
          categorySlug,
          customExportRows
        );
        const csv = toolbarMod.buildSpecsCsvContent(
          safeSlug,
          safeProductName,
          safeBrand,
          rows,
          safeRadarSignal
        );
        return triggerTextDownload(
          `rate-specs-${safeSlug}.csv`,
          csv,
          'text/csv;charset=utf-8;',
          { revoker: getObjectUrlRevoker() }
        );
      },
      {
        mountedRef,
        seqRef: csvSeqRef,
        close,
      }
    );
  };

  const handleDownloadSpecsJson = async (close: () => void) => {
    const safeRadarSignal = sanitizeLazyExportRadarSignal(radarSignal);
    await runGuardedLazyDownload(
      loadModules,
      ([toolbarMod]) => {
        const safeProductName = toolbarMod.sanitizeSpecExportText(
          productName,
          'Unknown',
          160
        );
        const safeBrand = toolbarMod.sanitizeSpecExportText(brand, '-', 80);
        const safeSlug = toolbarMod.sanitizeSpecDownloadSlug(
          productSlug,
          'product'
        );
        const payload = toolbarMod.buildSpecsJsonPayload(
          safeSlug,
          safeProductName,
          safeBrand,
          specifications,
          keySpecs,
          categorySlug,
          safeRadarSignal
        );
        const serialized = serializeLazyExportJson(payload);
        if (serialized === null) return false;
        return triggerTextDownload(
          `rate-specs-${safeSlug}.json`,
          serialized,
          'application/json;charset=utf-8;',
          { revoker: getObjectUrlRevoker() }
        );
      },
      {
        mountedRef,
        seqRef: jsonSeqRef,
        close,
      }
    );
  };

  return (
    <div
      className="flex flex-wrap items-center gap-[8px]"
      onPointerDown={preload}
      onFocus={preload}
    >
      <ExportMenu label={t('exportMenu')}>
        {(close) => (
          <>
            <button
              type="button"
              onClick={() => {
                void handleCopySpecsMarkdown();
              }}
              data-testid="copy-specs-md-btn"
            >
              {copiedSpecsMd
                ? t('specsToolbarCopiedMd')
                : t('specsToolbarCopyMd')}
            </button>
            <button
              type="button"
              onClick={() => {
                void handleDownloadSpecsCsv(close);
              }}
              data-testid="download-specs-csv-btn"
            >
              {t('specsToolbarExportCsv')}
            </button>
            <button
              type="button"
              onClick={() => {
                void handleDownloadSpecsJson(close);
              }}
              data-testid="download-specs-json-btn"
            >
              {t('specsToolbarExportJson')}
            </button>
          </>
        )}
      </ExportMenu>
    </div>
  );
}

/**
 * Lightweight SSR-compatible shell for `ProductShareAuditButton`
 * (DOS/Rate#3740). Renders the exact `<ExportMenu>` and copy-link button DOM
 * immediately while deferring Markdown/CSV/JSON/PNG share helpers until
 * interaction.
 */
export function LazyProductShareAuditButton({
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
}: ComponentProps<typeof ProductShareAuditButton>) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
  const [copiedMd, setCopiedMd] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const mountedRef = useRef(true);
  const copiedMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedUrlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyMdSeqRef = useRef(0);
  const copyUrlSeqRef = useRef(0);
  const csvSeqRef = useRef(0);
  const jsonSeqRef = useRef(0);
  const pngSeqRef = useRef(0);
  const objectUrlRevokerRef = useRef<DeferredObjectUrlRevoker | null>(null);
  const moduleLoaderRef = useRef<
    (() => Promise<ShareAuditExportModules>) | null
  >(null);

  const clearCopiedMdTimer = () => {
    if (copiedMdTimerRef.current !== null) {
      try {
        clearTimeout(copiedMdTimerRef.current);
      } catch {
        // Ignore timer cleanup errors.
      }
      copiedMdTimerRef.current = null;
    }
  };

  const clearCopiedUrlTimer = () => {
    if (copiedUrlTimerRef.current !== null) {
      try {
        clearTimeout(copiedUrlTimerRef.current);
      } catch {
        // Ignore timer cleanup errors.
      }
      copiedUrlTimerRef.current = null;
    }
  };

  const getObjectUrlRevoker = () => {
    if (!objectUrlRevokerRef.current) {
      objectUrlRevokerRef.current = createDeferredObjectUrlRevoker();
    }
    return objectUrlRevokerRef.current;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copyMdSeqRef.current += 1;
      copyUrlSeqRef.current += 1;
      csvSeqRef.current += 1;
      jsonSeqRef.current += 1;
      pngSeqRef.current += 1;
      if (copiedMdTimerRef.current !== null) {
        try {
          clearTimeout(copiedMdTimerRef.current);
        } catch {
          // Ignore timer cleanup errors.
        }
        copiedMdTimerRef.current = null;
      }
      if (copiedUrlTimerRef.current !== null) {
        try {
          clearTimeout(copiedUrlTimerRef.current);
        } catch {
          // Ignore timer cleanup errors.
        }
        copiedUrlTimerRef.current = null;
      }
      objectUrlRevokerRef.current?.flushAll();
    };
  }, []);

  const loadModules = () => {
    if (!moduleLoaderRef.current) {
      moduleLoaderRef.current = createValidatedModuleLoader(
        () =>
          Promise.all([
            import('@/components/leaderboard/ProductShareAuditButton'),
            import('@/lib/deal-radar-format'),
            import('@/lib/csv-safe'),
            import('@/lib/rating-display'),
          ]),
        validateShareAuditModules
      );
    }
    return moduleLoaderRef.current();
  };

  const preload = () => {
    void loadModules().catch(() => {
      // Ignore speculative preload errors; click handler retries.
    });
  };

  const handleCopyMarkdown = async () => {
    if (typeof window === 'undefined') return;
    const safeCurrency = normalizeLazyExportCurrency(currency);
    const safeRadarSignal = sanitizeLazyExportRadarSignal(radarSignal);
    await runGuardedLazyCopy(
      async () => {
        const [shareMod] = await loadModules();
        const loc = readSafeLazyWindowLocation();
        return shareMod.buildShareAuditMarkdown({
          name,
          brand,
          modelKey,
          userScore5,
          expertScore10,
          isAutomatedBenchmark,
          authenticReviews,
          minPriceVnd,
          currency: safeCurrency,
          categorySlug,
          offerCount,
          keySpecLine,
          radarSignal: safeRadarSignal ?? undefined,
          url: shareMod.sanitizeShareAuditUrl(loc.href ?? ''),
          locale,
          t,
        });
      },
      {
        mountedRef,
        seqRef: copyMdSeqRef,
        timerRef: copiedMdTimerRef,
        setCopied: setCopiedMd,
        clearTimer: clearCopiedMdTimer,
        resetDelayMs: SHARE_COPIED_MD_RESET_DELAY_MS,
      }
    );
  };

  const handleCopyLink = async () => {
    if (typeof window === 'undefined') return;
    await runGuardedLazyCopy(
      async () => {
        const loc = readSafeLazyWindowLocation();
        if (!parseSafeExportDownloadUrl(loc.href)) {
          return null;
        }
        const [shareMod] = await loadModules();
        return resolveSafeCopyLinkUrl(loc.href, (url) =>
          shareMod.sanitizeShareAuditUrl(url)
        );
      },
      {
        mountedRef,
        seqRef: copyUrlSeqRef,
        timerRef: copiedUrlTimerRef,
        setCopied: setCopiedUrl,
        clearTimer: clearCopiedUrlTimer,
        resetDelayMs: SHARE_COPIED_URL_RESET_DELAY_MS,
      }
    );
  };

  const handleDownloadProductCsv = async (close: () => void) => {
    if (typeof window === 'undefined') {
      safeInvokeClose(close);
      return;
    }
    const safeCurrency = normalizeLazyExportCurrency(currency);
    const safeRadarSignal = sanitizeLazyExportRadarSignal(radarSignal);
    await runGuardedLazyDownload(
      loadModules,
      ([shareMod, radarMod, csvMod, ratingMod]) => {
        const {
          safeUserScore5,
          safeExpertScore10,
          safeAuthenticReviews,
          safeMinPriceVnd,
          safeOfferCount,
          safeModelKeyToken,
        } = shareMod.normalizeShareAuditFields({
          modelKey,
          userScore5,
          expertScore10,
          authenticReviews,
          minPriceVnd,
          currency: safeCurrency,
          offerCount,
        });
        const safeName = shareMod.sanitizeShareAuditText(name, 160);
        const safeBrand = shareMod.sanitizeShareAuditText(brand, 80);
        const safeModelKey = shareMod.sanitizeShareAuditText(modelKey, 120);
        const safeKeySpecLine = keySpecLine
          ? shareMod.sanitizeShareAuditText(keySpecLine, 240)
          : '';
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
          ...(safeRadarSignal ? radarMod.RADAR_CSV_HEADERS : []),
        ];
        // Users read the CSV too: the expert score is in stars, like the page.
        const expertStars5 = ratingMod.expertScore10ToStars5(safeExpertScore10);
        const row = [
          safeName,
          safeBrand,
          safeModelKey,
          safeUserScore5 > 0
            ? ratingMod.formatScoreFixed(safeUserScore5, 2)
            : '',
          expertStars5 != null
            ? ratingMod.formatScoreFixed(expertStars5, 1)
            : '',
          safeAuthenticReviews,
          safeMinPriceVnd > 0 ? safeMinPriceVnd : '',
          safeOfferCount,
          safeKeySpecLine,
          ...(safeRadarSignal ? radarMod.radarCsvCells(safeRadarSignal) : []),
        ];
        const csvContent = `\uFEFF${headers.map((cell) => csvMod.escapeCsvCell(cell)).join(',')}\n${row.map((cell) => csvMod.escapeCsvCell(cell)).join(',')}`;
        return triggerTextDownload(
          `rate-product-${safeModelKeyToken}.csv`,
          csvContent,
          'text/csv;charset=utf-8;',
          { revoker: getObjectUrlRevoker() }
        );
      },
      {
        mountedRef,
        seqRef: csvSeqRef,
        close,
      }
    );
  };

  const handleDownloadProductJson = async (close: () => void) => {
    if (typeof window === 'undefined') {
      safeInvokeClose(close);
      return;
    }
    const safeCurrency = normalizeLazyExportCurrency(currency);
    const safeRadarSignal = sanitizeLazyExportRadarSignal(radarSignal);
    await runGuardedLazyDownload(
      loadModules,
      ([shareMod, radarMod]) => {
        const {
          safeUserScore5,
          safeExpertScore10,
          safeAuthenticReviews,
          safeMinPriceVnd,
          safeOfferCount,
          safeModelKeyToken,
        } = shareMod.normalizeShareAuditFields({
          modelKey,
          userScore5,
          expertScore10,
          authenticReviews,
          minPriceVnd,
          currency: safeCurrency,
          offerCount,
        });
        const safeName = shareMod.sanitizeShareAuditText(name, 160);
        const safeBrand = shareMod.sanitizeShareAuditText(brand, 80);
        const safeModelKey = shareMod.sanitizeShareAuditText(modelKey, 120);
        const safeKeySpecLine = keySpecLine
          ? shareMod.sanitizeShareAuditText(keySpecLine, 240)
          : '';
        const payload = {
          source: 'Rate product summary',
          exportedAt: new Date().toISOString(),
          product: {
            name: safeName,
            brand: safeBrand,
            modelKey: safeModelKey,
            userScore5: safeUserScore5 > 0 ? safeUserScore5 : null,
            expertScore10: safeExpertScore10,
            expertScoreOrigin:
              safeExpertScore10 === null
                ? null
                : expertScoreOrigin === 'external_expert' ||
                    expertScoreOrigin === 'automated_benchmark' ||
                    expertScoreOrigin === 'mixed'
                  ? expertScoreOrigin
                  : isAutomatedBenchmark
                    ? 'automated_benchmark'
                    : 'external_expert',
            authenticReviews: safeAuthenticReviews,
            currency: safeCurrency,
            minPrice: safeMinPriceVnd,
            minPriceVnd: safeMinPriceVnd,
            offerCount: safeOfferCount,
            keySpecLine: safeKeySpecLine || null,
            dealRadar: safeRadarSignal
              ? radarMod.radarExportFields(safeRadarSignal)
              : null,
          },
        };
        const serialized = serializeLazyExportJson(payload);
        if (serialized === null) return false;
        return triggerTextDownload(
          `rate-product-${safeModelKeyToken}.json`,
          serialized,
          'application/json;charset=utf-8;',
          { revoker: getObjectUrlRevoker() }
        );
      },
      {
        mountedRef,
        seqRef: jsonSeqRef,
        close,
      }
    );
  };

  const handleDownloadTruthCardPng = async (close: () => void) => {
    if (typeof window === 'undefined') {
      safeInvokeClose(close);
      return;
    }
    const safeCurrency = normalizeLazyExportCurrency(currency);
    await runGuardedLazyDownload(
      loadModules,
      ([shareMod]) => {
        const { safeModelKeyToken } = shareMod.normalizeShareAuditFields({
          modelKey,
          userScore5,
          expertScore10,
          authenticReviews,
          minPriceVnd,
          currency: safeCurrency,
          offerCount,
        });
        const loc = readSafeLazyWindowLocation();
        const downloadUrl = shareMod.resolveShareAuditOgDownloadUrl({
          slug,
          pathname: loc.pathname,
          search: loc.search,
          locale,
        });
        if (!downloadUrl) return false;
        return triggerAnchorDownload(
          downloadUrl,
          `rate-truth-card-${safeModelKeyToken}-4x5.png`
        );
      },
      {
        mountedRef,
        seqRef: pngSeqRef,
        close,
      }
    );
  };

  return (
    <div
      className="inline-flex flex-wrap items-center gap-2"
      onPointerDown={preload}
      onFocus={preload}
    >
      <ExportMenu label={t('exportMenu')}>
        {(close) => (
          <>
            <button
              type="button"
              onClick={() => {
                void handleDownloadTruthCardPng(close);
              }}
              title={t('shareAuditDownloadPngTitle')}
              data-testid="product-export-og-png-btn"
            >
              {t('shareAuditDownloadPngBtn')}
            </button>
            <button
              type="button"
              onClick={() => {
                void handleCopyMarkdown();
              }}
              title={t('shareAuditCopyMdTitle')}
            >
              {copiedMd ? t('shareAuditCopiedMdBtn') : t('shareAuditCopyMdBtn')}
            </button>
            <button
              type="button"
              onClick={() => {
                void handleDownloadProductCsv(close);
              }}
              data-testid="product-export-csv-btn"
            >
              CSV
            </button>
            <button
              type="button"
              onClick={() => {
                void handleDownloadProductJson(close);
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
        onClick={() => {
          void handleCopyLink();
        }}
        title={t('shareAuditCopyLinkTitle')}
      >
        {copiedUrl ? t('shareAuditCopiedLinkBtn') : t('shareAuditCopyLinkBtn')}
      </Button>
      <AiDealHuntButton
        productName={name}
        brand={brand}
        categorySlug={categorySlug}
        lowestVerifiedPrice={minPriceVnd}
        currency={normalizeLazyExportCurrency(currency)}
        locale={locale}
        testId="pdv-ai-deal-hunt-btn"
      />
    </div>
  );
}
