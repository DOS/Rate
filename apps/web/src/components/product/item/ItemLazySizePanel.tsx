'use client';

import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { ProductUiIcon } from '@/components/product/ProductUiIcon';
import AiDealHuntButton from '@/components/ai/AiDealHuntButton';
import InfoTip from '@/components/elementary/InfoTip';
import PriceHistorySection from '@/components/price-history/PriceHistorySection';
import ProductOffersExplorer from '@/components/leaderboard/ProductOffersExplorer';
import ProductShareAuditButton from '@/components/leaderboard/ProductShareAuditButton';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  PriceStrip,
  PriceStripActions,
  PriceStripHeader,
  PriceStripLabel,
  PriceStripRange,
  PriceStripRow,
  PriceStripValue,
} from '@/components/ui/card';
import PriceWatchButton from '@/components/watchlist/PriceWatchButton';
import { BANK_SAVINGS_CATEGORY_SLUG } from '@/lib/savings-term';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import {
  itemSizePanelPath,
  type ItemSizePanelData,
  type ItemSizeStripContext,
} from '@/lib/item-size-panel';
import { useSelectedVariant } from './selected-variant';
import {
  formatListingPrice,
  formatNumber,
  hasListingUnitSuffix,
} from '@/lib/locale-format';
import { resolveListingPriceCurrency } from '@/lib/listing-price-currency';
import { toFormatLocale } from '@/lib/locale-format';
import type { SupportedRateLocale } from '@/lib/rate-i18n';
import { buildOfferStoreBrandMap } from '@/lib/store-brands';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  normalizeZero,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';

const MAX_SIZE_SLUGS = 500;
const MAX_SLUG_LEN = 200;
const MAX_VARIANT_KEY_LEN = 128;
const MAX_OFFERS_LEN = 500;
const MAX_NAME_LEN = 240;
const UNSAFE_SLUG_CHARS_RE = /[/?#\\:]/;

export const MAX_SIZE_PANEL_RESPONSE_BYTES = 1_048_576;
export const SIZE_PANEL_FETCH_TIMEOUT_MS = 15_000;
export const MAX_SIZE_PANEL_IN_FLIGHT = 64;
const MAX_CONTENT_TYPE_LEN = 512;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const TIMEOUT_SENTINEL = Symbol('size_panel_timeout');

function noopSizePanel(): void {}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function hasUnsafeOwnKey(record: Record<string, unknown>): boolean {
  try {
    if (
      Object.hasOwn(record, '__proto__') ||
      Object.hasOwn(record, 'constructor') ||
      Object.hasOwn(record, 'prototype')
    ) {
      return true;
    }
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (
        typeof key === 'string' &&
        UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function isSafeVariantKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (
    !value ||
    value.length > MAX_VARIANT_KEY_LEN ||
    UNSAFE_OBJECT_KEYS.has(value)
  ) {
    return false;
  }
  return !HAS_LONE_SURROGATE_RE.test(value) && !HAS_CONTROL_CHAR_RE.test(value);
}

/**
 * Validates a variant slug before URL construction, rejecting path traversal,
 * protocol injection, URL delimiters, control chars, and lone surrogates.
 */
export function sanitizeSizePanelSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_SLUG_LEN ||
    UNSAFE_OBJECT_KEYS.has(trimmed)
  ) {
    return null;
  }
  if (
    trimmed === '.' ||
    trimmed.includes('..') ||
    UNSAFE_SLUG_CHARS_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    HAS_CONTROL_CHAR_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Extracts a safe category slug from `context.categoryPath`, blocking path
 * traversal, protocol injection, lone surrogates, and control characters.
 */
export function sanitizeSizePanelCategorySlug(categoryPath: unknown): string {
  if (typeof categoryPath !== 'string') return '';
  const stripped = sanitizeInlineText(categoryPath, 128).replace(/^\/+/, '');
  if (
    !stripped ||
    stripped === '.' ||
    stripped.includes('..') ||
    UNSAFE_SLUG_CHARS_RE.test(stripped) ||
    UNSAFE_OBJECT_KEYS.has(stripped)
  ) {
    return '';
  }
  return stripped;
}

/**
 * Extracts bounded own variant-key -> slug mappings, blocking prototype keys,
 * revoked Proxies, throwing getters, and unsafe slugs.
 */
export function extractSafeSizeSlugs(slugs: unknown): {
  keys: string[];
  map: Map<string, string>;
} {
  const keys: string[] = [];
  const map = new Map<string, string>();
  if (!isPlainRecord(slugs)) return { keys, map };

  let ownKeys: string[];
  try {
    ownKeys = Object.keys(slugs);
  } catch {
    return { keys, map };
  }

  for (let i = 0; i < ownKeys.length && keys.length < MAX_SIZE_SLUGS; i += 1) {
    const k = ownKeys[i]!;
    if (!isSafeVariantKey(k)) continue;
    const slug = sanitizeSizePanelSlug(readSafeOwnProp(slugs, k));
    if (!slug) continue;
    keys.push(k);
    map.set(k, slug);
  }
  return { keys, map };
}

function safeFiniteNonNegative(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const normalized = normalizeZero(value);
  return normalized > 0 ? normalized : 0;
}

/**
 * Validates the JSON response payload of `/api/v1/rate/item-size/[slug]` using
 * plain-object and bounded-array guards before returning `ItemSizePanelData`.
 */
export function parseSizePanelPayload(json: unknown): ItemSizePanelData | null {
  if (
    !isPlainRecord(json) ||
    hasUnsafeOwnKey(json) ||
    readSafeOwnProp(json, 'ok') !== true
  ) {
    return null;
  }
  const data = readSafeOwnProp(json, 'data');
  if (!isPlainRecord(data) || hasUnsafeOwnKey(data)) return null;

  const product = readSafeOwnProp(data, 'product');
  const stats = readSafeOwnProp(data, 'stats');
  const offers = readSafeOwnProp(data, 'offers');
  const priceHistory = readSafeOwnProp(data, 'priceHistory');
  if (
    !isPlainRecord(product) ||
    hasUnsafeOwnKey(product) ||
    !isPlainRecord(stats) ||
    hasUnsafeOwnKey(stats) ||
    !isPlainRecord(priceHistory) ||
    hasUnsafeOwnKey(priceHistory)
  ) {
    return null;
  }

  let validOffers = false;
  try {
    if (safeIsArray(offers)) {
      const offersLen = offers.length;
      if (
        typeof offersLen === 'number' &&
        Number.isSafeInteger(offersLen) &&
        offersLen >= 0 &&
        offersLen <= MAX_OFFERS_LEN
      ) {
        validOffers = true;
        for (let i = 0; i < offersLen; i += 1) {
          if (!Object.hasOwn(offers, i)) {
            validOffers = false;
            break;
          }
          const entry = offers[i];
          if (!isPlainRecord(entry) || hasUnsafeOwnKey(entry)) {
            validOffers = false;
            break;
          }
        }
      }
    }
  } catch {
    return null;
  }
  if (!validOffers) return null;

  const slug = sanitizeSizePanelSlug(readSafeOwnProp(product, 'slug'));
  const name = readSafeOwnProp(product, 'name');
  if (!slug || typeof name !== 'string') return null;

  const minPrice = readSafeOwnProp(stats, 'minPrice');
  const maxPrice = readSafeOwnProp(stats, 'maxPrice');
  const sellerCount = readSafeOwnProp(stats, 'sellerCount');
  if (
    typeof minPrice !== 'number' ||
    !Number.isFinite(minPrice) ||
    minPrice < 0 ||
    typeof maxPrice !== 'number' ||
    !Number.isFinite(maxPrice) ||
    maxPrice < 0 ||
    typeof sellerCount !== 'number' ||
    !Number.isFinite(sellerCount) ||
    sellerCount < 0
  ) {
    return null;
  }

  return data as unknown as ItemSizePanelData;
}

export function resolveSizePanelName(
  product: ItemSizePanelData['product'],
  locale: string
): string {
  if (!isPlainRecord(product)) return '';
  const displayName = sanitizeInlineText(
    readSafeOwnProp(product, 'display_name'),
    MAX_NAME_LEN
  );
  if (displayName) return displayName;

  const safeLocale = toFormatLocale(
    typeof locale === 'string' ? sanitizeInlineText(locale, 64) : 'vi'
  );
  const displayNames = readSafeOwnProp(product, 'display_names');
  if (isPlainRecord(displayNames)) {
    const localized = sanitizeInlineText(
      readSafeOwnProp(displayNames, safeLocale),
      MAX_NAME_LEN
    );
    if (localized) return localized;
  }

  return sanitizeInlineText(readSafeOwnProp(product, 'name'), MAX_NAME_LEN);
}

export type ItemSizePanelKind = 'strip' | 'history' | 'offers';

export interface LoadSizeOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

interface SizePanelTimeoutRace {
  readonly isTimedOut: () => boolean;
  readonly promise: Promise<typeof TIMEOUT_SENTINEL>;
  readonly onTimeout: (cb: () => void) => () => void;
  readonly dispose: () => void;
}

function createSizePanelTimeoutRace(timeoutMs: number): SizePanelTimeoutRace {
  let timedOut = false;
  let disposed = false;
  const listeners = new Set<() => void>();
  let resolveTimeout!: (val: typeof TIMEOUT_SENTINEL) => void;
  const promise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
    resolveTimeout = resolve;
  });

  const effectiveMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : SIZE_PANEL_FETCH_TIMEOUT_MS;

  const timer = setTimeout(() => {
    if (disposed) return;
    timedOut = true;
    for (const cb of listeners) {
      try {
        cb();
      } catch {
        // Ignore best-effort cleanup errors when the request times out.
      }
    }
    listeners.clear();
    resolveTimeout(TIMEOUT_SENTINEL);
  }, effectiveMs);

  return {
    isTimedOut: () => timedOut,
    promise,
    onTimeout: (cb: () => void) => {
      if (timedOut) {
        try {
          cb();
        } catch {
          // Ignore best-effort cleanup errors when already timed out.
        }
        return noopSizePanel;
      }
      if (disposed) return noopSizePanel;
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      listeners.clear();
    },
  };
}

async function raceWithSizePanelTimeout<T>(
  work: Promise<T>,
  timeout: SizePanelTimeoutRace
): Promise<
  { readonly timedOut: true } | { readonly timedOut: false; readonly value: T }
> {
  work.then(noopSizePanel, noopSizePanel);
  if (timeout.isTimedOut()) {
    return { timedOut: true };
  }
  const raced = await Promise.race([work, timeout.promise]);
  if (raced === TIMEOUT_SENTINEL) {
    return { timedOut: true };
  }
  return { timedOut: false, value: raced };
}

function readSafeSizePanelHeader(
  headers: unknown,
  name: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  try {
    if (headers === null || headers === undefined) {
      return { ok: true, value: null };
    }
    if (
      typeof headers !== 'object' ||
      typeof (headers as { get?: unknown }).get !== 'function'
    ) {
      return { ok: false };
    }
    const val = (headers as { get: (headerName: string) => unknown }).get(name);
    if (val === null || val === undefined) {
      return { ok: true, value: null };
    }
    return typeof val === 'string' ? { ok: true, value: val } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function hasInvalidJsonContentType(headers: unknown): boolean {
  const header = readSafeSizePanelHeader(headers, 'content-type');
  if (!header.ok) return true;
  if (header.value === null) return false;
  const raw = header.value;
  if (
    raw.length > MAX_CONTENT_TYPE_LEN ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return !JSON_MEDIA_TYPE_RE.test(mediaType);
}

function hasInvalidOrOversizedContentLength(
  headers: unknown,
  maxBytes: number
): boolean {
  const header = readSafeSizePanelHeader(headers, 'content-length');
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
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return true;
  const declared = Number(trimmed);
  return !Number.isSafeInteger(declared) || declared > maxBytes;
}

type BoundedSizePanelJsonReadResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly reason:
        | 'timeout'
        | 'too_large'
        | 'invalid_content_type'
        | 'stream_error'
        | 'invalid_json';
    };

async function readBoundedSizePanelJson(
  res: Response,
  resHeaders: unknown,
  resBody: unknown,
  resText: unknown,
  resJson: unknown,
  maxBytes: number,
  timeout: SizePanelTimeoutRace
): Promise<BoundedSizePanelJsonReadResult> {
  if (timeout.isTimedOut()) {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'timeout' };
  }
  if (hasInvalidJsonContentType(resHeaders)) {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'invalid_content_type' };
  }
  if (hasInvalidOrOversizedContentLength(resHeaders, maxBytes)) {
    cancelUnreadResponseBody(res);
    return { ok: false, reason: 'too_large' };
  }

  if (resBody != null) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const getReader = (resBody as { getReader?: unknown }).getReader;
      if (typeof getReader !== 'function') {
        cancelUnreadResponseBody(res);
        return { ok: false, reason: 'stream_error' };
      }
      reader = (
        getReader as (this: unknown) => ReadableStreamDefaultReader<Uint8Array>
      ).call(resBody);
      if (!reader || typeof reader.read !== 'function') {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(res);
        return { ok: false, reason: 'stream_error' };
      }
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(res);
      return {
        ok: false,
        reason: timeout.isTimedOut() ? 'timeout' : 'stream_error',
      };
    }

    let cancelled = false;
    const cancelOnce = (): void => {
      if (cancelled) return;
      cancelled = true;
      cancelStreamReaderBestEffort(reader);
    };
    const unsubscribeTimeout = timeout.onTimeout(cancelOnce);

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        if (timeout.isTimedOut()) {
          cancelOnce();
          return { ok: false, reason: 'timeout' };
        }
        const readPromise = Promise.resolve(reader.read());
        const raced = await raceWithSizePanelTimeout(readPromise, timeout);
        if (raced.timedOut || timeout.isTimedOut()) {
          cancelOnce();
          return { ok: false, reason: 'timeout' };
        }
        const step = raced.value;
        if (typeof step !== 'object' || step === null) {
          cancelOnce();
          return { ok: false, reason: 'stream_error' };
        }
        if (step.done) break;
        const chunk = step.value;
        if (!(chunk instanceof Uint8Array)) {
          cancelOnce();
          return { ok: false, reason: 'stream_error' };
        }
        const chunkLen = chunk.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelOnce();
          return { ok: false, reason: 'stream_error' };
        }
        totalBytes += chunkLen;
        if (totalBytes > maxBytes) {
          cancelOnce();
          return { ok: false, reason: 'too_large' };
        }
        chunks.push(chunk);
      }
    } catch {
      cancelOnce();
      return {
        ok: false,
        reason: timeout.isTimedOut() ? 'timeout' : 'stream_error',
      };
    } finally {
      unsubscribeTimeout();
      releaseStreamReaderLockBestEffort(reader);
    }

    if (timeout.isTimedOut()) {
      return { ok: false, reason: 'timeout' };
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
      decoded = new TextDecoder().decode(combined);
    } catch {
      return { ok: false, reason: 'stream_error' };
    }

    try {
      return { ok: true, value: JSON.parse(decoded) as unknown };
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
  }

  if (typeof resText === 'function') {
    const textFn = resText as (this: unknown) => Promise<string>;
    try {
      const textPromise = Promise.resolve().then(() => textFn.call(res));
      const racedText = await raceWithSizePanelTimeout(textPromise, timeout);
      if (racedText.timedOut || timeout.isTimedOut()) {
        cancelUnreadResponseBody(res);
        return { ok: false, reason: 'timeout' };
      }
      const rawText = racedText.value;
      if (typeof rawText !== 'string' || rawText.length === 0) {
        cancelUnreadResponseBody(res);
        return { ok: false, reason: 'invalid_json' };
      }
      if (rawText.length > maxBytes || utf8ByteLength(rawText) > maxBytes) {
        cancelUnreadResponseBody(res);
        return { ok: false, reason: 'too_large' };
      }
      return { ok: true, value: JSON.parse(rawText) as unknown };
    } catch {
      cancelUnreadResponseBody(res);
      return {
        ok: false,
        reason: timeout.isTimedOut() ? 'timeout' : 'invalid_json',
      };
    }
  }

  if (typeof resJson === 'function') {
    const jsonFn = resJson as (this: unknown) => Promise<unknown>;
    try {
      const jsonPromise = Promise.resolve().then(() => jsonFn.call(res));
      const racedJson = await raceWithSizePanelTimeout(jsonPromise, timeout);
      if (racedJson.timedOut || timeout.isTimedOut()) {
        cancelUnreadResponseBody(res);
        return { ok: false, reason: 'timeout' };
      }
      const parsed = racedJson.value;
      const serialized = JSON.stringify(parsed);
      if (typeof serialized !== 'string' || serialized.length === 0) {
        cancelUnreadResponseBody(res);
        return { ok: false, reason: 'invalid_json' };
      }
      if (
        serialized.length > maxBytes ||
        utf8ByteLength(serialized) > maxBytes
      ) {
        cancelUnreadResponseBody(res);
        return { ok: false, reason: 'too_large' };
      }
      return { ok: true, value: parsed };
    } catch {
      cancelUnreadResponseBody(res);
      return {
        ok: false,
        reason: timeout.isTimedOut() ? 'timeout' : 'invalid_json',
      };
    }
  }

  cancelUnreadResponseBody(res);
  return { ok: false, reason: 'stream_error' };
}

function resolveLoadSizeOptions(options: unknown): {
  readonly timeoutMs: number;
  readonly maxBytes: number;
} {
  let timeoutMs = SIZE_PANEL_FETCH_TIMEOUT_MS;
  let maxBytes = MAX_SIZE_PANEL_RESPONSE_BYTES;
  if (!isPlainRecord(options)) {
    return { timeoutMs, maxBytes };
  }
  const rawTimeout = readSafeOwnProp(options, 'timeoutMs');
  if (
    typeof rawTimeout === 'number' &&
    Number.isFinite(rawTimeout) &&
    rawTimeout > 0
  ) {
    timeoutMs = Math.floor(rawTimeout);
  }
  const rawMaxBytes = readSafeOwnProp(options, 'maxBytes');
  if (
    typeof rawMaxBytes === 'number' &&
    Number.isFinite(rawMaxBytes) &&
    rawMaxBytes >= 1
  ) {
    maxBytes = Math.min(Math.floor(rawMaxBytes), MAX_SIZE_PANEL_RESPONSE_BYTES);
  }
  return { timeoutMs, maxBytes };
}

// The request in flight per size and locale, shared by the size's three panels.
// It is dropped once settled, so a later pick reads fresh data (the route
// itself is cached for 5 minutes).
const inFlight = new Map<string, Promise<ItemSizePanelData>>();

/**
 * Loads one size's panel payload, sharing the in-flight request across the
 * three sibling panels (`strip`, `history`, `offers`) without canceling on
 * single-panel unmount.
 */
export function loadSize(
  slug: string,
  locale: string,
  options?: LoadSizeOptions
): Promise<ItemSizePanelData> {
  const safeSlug = sanitizeSizePanelSlug(slug);
  if (!safeSlug) return Promise.reject('invalid slug');
  slug = safeSlug;
  locale = typeof locale === 'string' ? sanitizeInlineText(locale, 64) : 'vi';
  const key = `${slug}\0${toFormatLocale(locale)}`;
  let load = inFlight.get(key);
  if (!load) {
    const { timeoutMs, maxBytes } = resolveLoadSizeOptions(options);
    let req: Promise<Response>;
    try {
      req = Promise.resolve(
        fetch(itemSizePanelPath(slug, locale), { redirect: 'error' })
      );
    } catch (err) {
      return Promise.reject(err);
    }

    const timeout = createSizePanelTimeoutRace(timeoutMs);
    let claimedForRead = false;
    req.then((lateRes) => {
      if (
        !claimedForRead &&
        timeout.isTimedOut() &&
        lateRes &&
        typeof lateRes === 'object'
      ) {
        cancelUnreadResponseBody(lateRes);
      }
    }, noopSizePanel);

    const created: Promise<ItemSizePanelData> = (async () => {
      const racedRes = await raceWithSizePanelTimeout(req, timeout);
      if (racedRes.timedOut) {
        return Promise.reject('timeout');
      }
      const res = racedRes.value;
      if (timeout.isTimedOut()) {
        if (res && typeof res === 'object') cancelUnreadResponseBody(res);
        return Promise.reject('timeout');
      }
      claimedForRead = true;

      if (!res || typeof res !== 'object') {
        return Promise.reject('bad response');
      }

      let resOk: unknown;
      let resStatus: unknown;
      try {
        resOk = (res as { ok?: unknown }).ok;
        resStatus = (res as { status?: unknown }).status;
      } catch {
        cancelUnreadResponseBody(res);
        return Promise.reject('bad response');
      }

      if (resOk !== true) {
        cancelUnreadResponseBody(res);
        return Promise.reject(
          typeof resStatus === 'number' && Number.isInteger(resStatus)
            ? resStatus
            : 'bad response'
        );
      }

      let resType: unknown;
      let resRedirected: unknown;
      let resHeaders: unknown;
      let resBody: unknown;
      let resText: unknown;
      let resJson: unknown;
      try {
        resType = (res as { type?: unknown }).type;
        resRedirected = (res as { redirected?: unknown }).redirected;
        resHeaders = (res as { headers?: unknown }).headers;
        resBody = (res as { body?: unknown }).body;
        resText = (res as { text?: unknown }).text;
        resJson = (res as { json?: unknown }).json;
      } catch {
        cancelUnreadResponseBody(res);
        return Promise.reject('bad response');
      }

      if (
        resType !== undefined &&
        (typeof resType !== 'string' ||
          (resType !== 'basic' && resType !== 'cors' && resType !== 'default'))
      ) {
        cancelUnreadResponseBody(res);
        return Promise.reject('invalid response type');
      }

      if (resRedirected !== undefined && resRedirected !== false) {
        cancelUnreadResponseBody(res);
        return Promise.reject('unexpected redirect');
      }

      const isMinimalLegacyMock =
        resStatus === undefined &&
        resHeaders === undefined &&
        resBody === undefined &&
        resText === undefined &&
        typeof resJson === 'function';

      const validStatus =
        isMinimalLegacyMock ||
        (typeof resStatus === 'number' &&
          Number.isInteger(resStatus) &&
          resStatus >= 200 &&
          resStatus < 300 &&
          resStatus !== 204 &&
          resStatus !== 205);

      if (!validStatus) {
        cancelUnreadResponseBody(res);
        return Promise.reject(
          typeof resStatus === 'number' && Number.isInteger(resStatus)
            ? resStatus
            : 'bad response'
        );
      }

      const readResult = await readBoundedSizePanelJson(
        res,
        resHeaders,
        resBody,
        resText,
        resJson,
        maxBytes,
        timeout
      );
      if (!readResult.ok) {
        return Promise.reject(readResult.reason);
      }

      const parsed = parseSizePanelPayload(readResult.value);
      return parsed ?? Promise.reject('no data');
    })();

    load = created;
    const settle = () => {
      timeout.dispose();
      if (inFlight.get(key) === load) {
        inFlight.delete(key);
      }
    };
    created.then(settle, settle);
    while (inFlight.size >= MAX_SIZE_PANEL_IN_FLIGHT) {
      const oldestKey = inFlight.keys().next().value;
      if (oldestKey === undefined) break;
      inFlight.delete(oldestKey);
    }
    inFlight.set(key, created);
  }
  return load;
}

export interface SizePanelFetchState {
  readonly slug?: string;
  readonly locale?: SupportedRateLocale;
  readonly attempt?: number;
  readonly data: ItemSizePanelData | null;
  readonly failed: boolean;
}

export function resolveSizePanelState(
  state: SizePanelFetchState,
  slug: string | undefined,
  resolvedLocale: SupportedRateLocale,
  attempt: number
): {
  data: ItemSizePanelData | null;
  failed: boolean;
} {
  if (state.slug === slug && state.locale === resolvedLocale) {
    if (state.attempt === attempt) {
      return { data: state.data, failed: state.failed };
    }
  }
  return { data: null, failed: false };
}

function useSizePanel(
  slug: string | undefined,
  attempt: number,
  locale: string
): {
  data: ItemSizePanelData | null;
  failed: boolean;
} {
  const resolvedLocale: SupportedRateLocale = toFormatLocale(locale);
  const [state, setState] = useState<SizePanelFetchState>({
    data: null,
    failed: false,
  });
  useEffect(() => {
    if (!slug) return;
    let live = true;
    loadSize(slug, resolvedLocale).then(
      (data) =>
        live &&
        setState({
          slug,
          locale: resolvedLocale,
          attempt,
          data,
          failed: false,
        }),
      () =>
        live &&
        setState({
          slug,
          locale: resolvedLocale,
          attempt,
          data: null,
          failed: true,
        })
    );
    return () => {
      live = false;
    };
  }, [slug, attempt, resolvedLocale]);
  return resolveSizePanelState(state, slug, resolvedLocale, attempt);
}

/** The price strip of one size, as the server renders it on the variant page. */
export function ItemSizePriceStrip({
  data,
  context,
}: {
  data: ItemSizePanelData;
  context: ItemSizeStripContext;
}) {
  const t = useTranslations('productDetail');
  const tSale = useTranslations('saleState');
  const locale = useLocale();
  const { stats, priceHistory, product } = data;
  const minPrice = safeFiniteNonNegative(stats?.minPrice);
  const maxPrice = safeFiniteNonNegative(stats?.maxPrice);
  const sellerCount = Math.trunc(safeFiniteNonNegative(stats?.sellerCount));
  const lowestEverPrice = safeFiniteNonNegative(priceHistory?.lowestEverPrice);
  const categorySlug = sanitizeSizePanelCategorySlug(context?.categoryPath);
  // A deposit has no price drop to wait for (DOS/Rate#7223).
  const isSavings = categorySlug === BANK_SAVINGS_CATEGORY_SLUG;
  const priceFormatOptions = {
    categorySlug,
    priceUnit: context?.priceUnit,
  };
  const effectiveCurrency = resolveListingPriceCurrency({
    categorySlug,
    offers: data.offers,
  });
  return (
    <PriceStrip>
      <PriceStripHeader>
        {sellerCount > 0 && (
          <PriceStripLabel>
            <span className="inline-flex flex-wrap items-center gap-[6px]">
              <span>{t('priceReferenceLabel', { count: sellerCount })}</span>
              <InfoTip
                label={t('verifiedPriceInfoLabel')}
                text={t('verifiedPriceInfo')}
                testId="pdv-verified-price-info"
              />
            </span>
          </PriceStripLabel>
        )}
        <PriceStripRow>
          <PriceStripValue>
            {minPrice > 0 ? (
              formatListingPrice(
                minPrice,
                effectiveCurrency,
                locale,
                priceFormatOptions
              )
            ) : data.saleStateKey ? (
              <span data-sale-state={data.saleState}>
                {tSale(data.saleStateKey)}
              </span>
            ) : (
              t('priceNoneInStock')
            )}
          </PriceStripValue>
          {minPrice > 0 && minPrice !== maxPrice && maxPrice > 0 && (
            <PriceStripRange>
              ~{' '}
              {formatListingPrice(
                maxPrice,
                effectiveCurrency,
                locale,
                priceFormatOptions
              )}
            </PriceStripRange>
          )}
          {!isSavings && lowestEverPrice > 0 && (
            <Badge variant="success">
              {hasListingUnitSuffix(
                effectiveCurrency,
                categorySlug,
                context?.priceUnit
              )
                ? t('allTimeLowBadgeCurrency', {
                    price: formatListingPrice(
                      lowestEverPrice,
                      effectiveCurrency,
                      locale,
                      priceFormatOptions
                    ),
                  })
                : t('allTimeLowBadge', {
                    price: formatNumber(lowestEverPrice, locale),
                  })}
            </Badge>
          )}
        </PriceStripRow>
      </PriceStripHeader>
      <PriceStripActions>
        {!isSavings && minPrice > 0 && (
          <PriceWatchButton
            slug={product.slug}
            name={resolveSizePanelName(product, locale)}
            brand={product.brand}
            categoryPath={context.categoryPath}
            thumbnail={product.image}
            currentMinPrice={minPrice}
            currency={effectiveCurrency}
            priceUnit={context.priceUnit}
            size="sm"
          />
        )}
        <Button variant="outline" size="sm" asChild>
          <a href="#pdv-price-history">
            {t('auditPriceBtn', { count: data.offers.length })}
          </a>
        </Button>
        <ProductShareAuditButton
          slug={product.slug}
          name={resolveSizePanelName(product, locale)}
          brand={product.brand}
          modelKey={product.model_key}
          userScore5={context.userScore5}
          expertScore10={context.expertScore10}
          isAutomatedBenchmark={context.isAutomatedBenchmark}
          expertScoreOrigin={context.expertScoreOrigin}
          authenticReviews={context.authenticReviews}
          minPriceVnd={minPrice}
          currency={effectiveCurrency}
          categorySlug={categorySlug}
          offerCount={sellerCount}
          keySpecLine={context.keySpecLine}
          radarSignal={data.radarSignal}
        />
        <AiDealHuntButton
          productName={resolveSizePanelName(product, locale)}
          brand={product.brand}
          categorySlug={categorySlug}
          lowestVerifiedPrice={minPrice}
          currency={effectiveCurrency}
          locale={locale}
          testId="pdv-ai-deal-hunt-btn"
        />
      </PriceStripActions>
    </PriceStrip>
  );
}

/** The offer table of one size, as the server renders it on the variant page. */
export function ItemSizeOffers({ data }: { data: ItemSizePanelData }) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
  const displayName = resolveSizePanelName(data.product, locale);
  return (
    <>
      <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
        <div>
          <span className="rate-eyebrow mb-[4px] text-fg-secondary!">
            {t('offersEyebrow')}
          </span>
          <h2 className="mt-[0px]! mb-[0px]! flex items-center gap-[8px] text-[22px]! leading-[1.35]! font-bold! text-fg-primary!">
            <ProductUiIcon name="shieldCheck" aria-hidden="true" />{' '}
            {t('offersTitle', { count: data.offers.length })}
          </h2>
        </div>
        <Badge variant="secondary">{t('offersMedianBadge')}</Badge>
      </div>
      {data.offers.length === 0 ? (
        <p className="mb-[0px]! text-[14px]! leading-[1.5]! text-fg-secondary!">
          {t('noOffersYet')}
        </p>
      ) : (
        <ProductOffersExplorer
          productName={displayName}
          productSlug={data.product.slug}
          offers={data.offers}
          byOffer={data.priceHistory.byOffer}
          radarSignal={data.radarSignal}
          storeBrandByPlatform={buildOfferStoreBrandMap(data.offers)}
        />
      )}
    </>
  );
}

function renderSize(
  kind: ItemSizePanelKind,
  data: ItemSizePanelData,
  context: ItemSizeStripContext
): ReactNode {
  if (kind === 'strip')
    return <ItemSizePriceStrip data={data} context={context} />;
  if (kind === 'offers') return <ItemSizeOffers data={data} />;
  return <ItemSizePriceHistory data={data} context={context} />;
}

function ItemSizePriceHistory({
  data,
  context,
}: {
  data: ItemSizePanelData;
  context: ItemSizeStripContext;
}) {
  const locale = useLocale();
  const categorySlug = sanitizeSizePanelCategorySlug(context?.categoryPath);
  const minPrice = safeFiniteNonNegative(data.stats?.minPrice);
  const effectiveCurrency = resolveListingPriceCurrency({
    categorySlug,
    offers: data.offers,
  });
  return (
    <PriceHistorySection
      productName={resolveSizePanelName(data.product, locale)}
      categorySlug={categorySlug}
      currency={effectiveCurrency}
      // Its "current lowest" is the size's "from" price (DOS/Rate#1141).
      history={{
        ...data.priceHistory,
        currentMinPrice: minPrice > 0 ? minPrice : null,
      }}
      radarSignal={data.radarSignal}
      offers={data.offers}
    />
  );
}

/**
 * One panel slot of an Item with many sizes (DOS/Rate#1285): the default size
 * comes server-rendered; another size is loaded when it is picked and shown
 * with the same components. Keyed per size, so no panel state carries over.
 */
export default function ItemLazySizePanel({
  kind,
  defaultKey,
  defaultNode,
  slugs,
  context,
}: {
  kind: ItemSizePanelKind;
  defaultKey: string;
  defaultNode: ReactNode;
  /** variant_key to variant slug, every size of the Item. */
  slugs: Record<string, string>;
  context: ItemSizeStripContext;
}) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
  const safeDefault = isSafeVariantKey(defaultKey) ? defaultKey : '';
  const { keys: safeKeys, map: safeSlugMap } = extractSafeSizeSlugs(slugs);
  const selected = useSelectedVariant(safeKeys, safeDefault);
  const lazy = selected !== safeDefault;
  const [attempt, setAttempt] = useState(0);
  const { data, failed } = useSizePanel(
    lazy ? safeSlugMap.get(selected) : undefined,
    attempt,
    locale
  );
  if (!lazy) return <Fragment key={safeDefault}>{defaultNode}</Fragment>;
  if (data) {
    return (
      <Fragment key={selected}>{renderSize(kind, data, context)}</Fragment>
    );
  }
  return (
    <div
      key={selected}
      className={kind === 'strip' ? 'mb-[8px]' : 'py-[24px]'}
      aria-busy={!failed}
      role={failed ? 'alert' : undefined}
    >
      <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
        {failed ? t('sizePanelLoadFailed') : t('sizePanelLoading')}
        {failed && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-[8px]"
            onClick={() => setAttempt((n) => n + 1)}
          >
            {t('sizePanelRetry')}
          </Button>
        )}
      </p>
    </div>
  );
}
