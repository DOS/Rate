'use client';

import { useEffect, useRef, useState } from 'react';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  appendItem,
  isPlainRecord,
  normalizeZero,
  safeExternalHttpUrl,
  safeIsArray,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { contentLang } from '@/lib/content-lang';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';

export const MAX_MERCHANT_OVERFLOW_RESPONSE_BYTES = 1_048_576;
export const MERCHANT_OVERFLOW_FETCH_TIMEOUT_MS = 15_000;
export const MAX_OVERFLOW_LISTINGS_ITEMS = 200;
export const MAX_OVERFLOW_PAGE_SIZE = 100;
export const MAX_OVERFLOW_TOTAL_PAGES = 10_000;

const DEFAULT_OVERFLOW_PAGE_SIZE = 10;
const MAX_OVERFLOW_MERCHANT_ID_LEN = 120;
const MAX_OVERFLOW_CONTENT_TYPE_LEN = 512;
const MAX_OVERFLOW_STREAM_CHUNKS = 10_000;
const MAX_OVERFLOW_OFFSET = 1_000_000;
const MAX_OVERFLOW_ID_LEN = 128;
const MAX_OVERFLOW_TITLE_LEN = 240;
const MAX_OVERFLOW_URL_LEN = 2_048;

const SAFE_OVERFLOW_MERCHANT_ID_RE = /^[a-zA-Z0-9._-]+$/;
const OVERFLOW_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const OVERFLOW_STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_OVERFLOW_RACE = Symbol('aborted_overflow_race');

function noopOverflow(): void {}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function hasOverflowUnsafeOwnKey(record: Record<string, unknown>): boolean {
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

function readSafeOwnPropStrict(
  record: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    if (!Object.hasOwn(record, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function isOverflowSignalAborted(
  signal: AbortSignal | null | undefined
): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

function abortControllerBestEffort(
  controller: AbortController | null | undefined
): void {
  if (!controller) return;
  try {
    controller.abort();
  } catch {
    // Ignore abort errors from custom or already-aborted controllers.
  }
}

export function abortAllMerchantOverflowControllers(
  controllers: Map<number, AbortController>
): void {
  const snapshot = Array.from(controllers.values());
  controllers.clear();
  for (let i = 0; i < snapshot.length; i += 1) {
    abortControllerBestEffort(snapshot[i]);
  }
}

export function invalidateMerchantOverflowEpoch(refs: {
  readonly epochRef: { current: number };
  readonly inFlightControllers: Map<number, AbortController>;
  readonly inFlightPages: Set<number>;
}): number {
  refs.epochRef.current += 1;
  abortAllMerchantOverflowControllers(refs.inFlightControllers);
  refs.inFlightPages.clear();
  return refs.epochRef.current;
}

async function raceOverflowWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  promise.then(noopOverflow, noopOverflow);
  if (isOverflowSignalAborted(signal)) {
    return { aborted: true };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof ABORTED_OVERFLOW_RACE>((resolve) => {
    onAbort = () => resolve(ABORTED_OVERFLOW_RACE);
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      resolve(ABORTED_OVERFLOW_RACE);
    }
  });
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === ABORTED_OVERFLOW_RACE || isOverflowSignalAborted(signal)) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  } finally {
    if (onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore listener teardown failures on custom signals.
      }
    }
  }
}

export function sanitizeOverflowMerchantId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_OVERFLOW_MERCHANT_ID_LEN ||
    trimmed === '.' ||
    trimmed.includes('..') ||
    !SAFE_OVERFLOW_MERCHANT_ID_RE.test(trimmed) ||
    UNSAFE_OBJECT_KEYS.has(trimmed.toLowerCase())
  ) {
    return null;
  }
  return trimmed;
}

export function sanitizeOverflowPageSize(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_OVERFLOW_PAGE_SIZE;
  }
  const floored = Math.floor(normalizeZero(raw));
  if (floored < 1) return DEFAULT_OVERFLOW_PAGE_SIZE;
  return Math.min(floored, MAX_OVERFLOW_PAGE_SIZE);
}

export function computeOverflowTotalPages(
  totalListings: unknown,
  pageSize: unknown
): number {
  if (
    typeof totalListings !== 'number' ||
    !Number.isFinite(totalListings) ||
    totalListings <= 0
  ) {
    return 1;
  }
  const safeSize = sanitizeOverflowPageSize(pageSize);
  const rawPages = Math.ceil(normalizeZero(totalListings) / safeSize);
  if (!Number.isFinite(rawPages) || rawPages <= 1) {
    return 1;
  }
  return Math.min(rawPages, MAX_OVERFLOW_TOTAL_PAGES);
}

export function clampOverflowPage(
  nextPage: unknown,
  totalPages: unknown
): number {
  const safeTotal =
    typeof totalPages === 'number' &&
    Number.isFinite(totalPages) &&
    totalPages >= 1
      ? Math.min(
          Math.floor(normalizeZero(totalPages)),
          MAX_OVERFLOW_TOTAL_PAGES
        )
      : 1;
  if (typeof nextPage !== 'number' || !Number.isFinite(nextPage)) {
    return 1;
  }
  const floored = Math.floor(normalizeZero(nextPage));
  if (floored < 1) return 1;
  return Math.min(floored, safeTotal);
}

export function buildMerchantOverflowApiUrl(
  merchantId: string,
  locale: string,
  offset: number,
  limit: number
): string | null {
  const cleanId = sanitizeOverflowMerchantId(merchantId);
  if (!cleanId) return null;
  if (
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > MAX_OVERFLOW_OFFSET
  ) {
    return null;
  }
  const safeLimit = sanitizeOverflowPageSize(limit);
  const cleanLocale =
    typeof locale === 'string' ? sanitizeInlineText(locale, 32) : '';
  const effectiveLocale = cleanLocale || 'vi';
  return `/api/v1/rate/merchants/${encodeURIComponent(cleanId)}?locale=${encodeURIComponent(effectiveLocale)}&offset=${normalizeZero(offset)}&limit=${safeLimit}`;
}

function readSafeOverflowHeader(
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

function hasInvalidOverflowJsonContentType(headers: unknown): boolean {
  const header = readSafeOverflowHeader(headers, 'content-type');
  if (!header.ok) return true;
  if (header.value === null) return false;
  const raw = header.value;
  if (
    raw.length > MAX_OVERFLOW_CONTENT_TYPE_LEN ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return !OVERFLOW_JSON_MEDIA_TYPE_RE.test(mediaType);
}

function hasInvalidOrOversizedOverflowContentLength(
  headers: unknown,
  maxBytes: number
): boolean {
  const header = readSafeOverflowHeader(headers, 'content-length');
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
  if (!OVERFLOW_STRICT_CONTENT_LENGTH_RE.test(trimmed)) return true;
  const declared = Number(trimmed);
  return !Number.isSafeInteger(declared) || declared > maxBytes;
}

export type BoundedMerchantOverflowJsonFailureReason =
  | 'aborted'
  | 'invalid_response'
  | 'invalid_status'
  | 'invalid_content_type'
  | 'too_large'
  | 'stream_error'
  | 'invalid_json';

export type BoundedMerchantOverflowJsonResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly reason: BoundedMerchantOverflowJsonFailureReason;
      readonly aborted: boolean;
    };

/**
 * Validates HTTP status (rejecting 204/205 and non-2xx), response type,
 * redirect state, Content-Type, and Content-Length, then reads JSON within
 * `maxBytes` via streaming `body.getReader()` (with non-blocking best-effort
 * cancel/lock teardown), bounded `text()`, or size-checked `json()` fallback.
 */
export async function readBoundedMerchantOverflowJson(
  res: unknown,
  maxBytes = MAX_MERCHANT_OVERFLOW_RESPONSE_BYTES,
  signal?: AbortSignal
): Promise<BoundedMerchantOverflowJsonResult> {
  const resObj =
    res !== null && typeof res === 'object'
      ? (res as { body?: { cancel?: () => unknown } | null })
      : null;

  if (isOverflowSignalAborted(signal)) {
    cancelUnreadResponseBody(resObj);
    return { ok: false, reason: 'aborted', aborted: true };
  }

  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 1
  ) {
    cancelUnreadResponseBody(resObj);
    return { ok: false, reason: 'too_large', aborted: false };
  }
  const effectiveMaxBytes = Math.min(
    Math.floor(maxBytes),
    MAX_MERCHANT_OVERFLOW_RESPONSE_BYTES
  );

  if (resObj === null) {
    return { ok: false, reason: 'invalid_response', aborted: false };
  }

  let resOk: unknown;
  let resStatus: unknown;
  let resType: unknown;
  let resRedirected: unknown;
  let resHeaders: unknown;
  let resBody: unknown;
  let resText: unknown;
  let resJson: unknown;
  try {
    resOk = (resObj as { ok?: unknown }).ok;
    resStatus = (resObj as { status?: unknown }).status;
    resType = (resObj as { type?: unknown }).type;
    resRedirected = (resObj as { redirected?: unknown }).redirected;
    resHeaders = (resObj as { headers?: unknown }).headers;
    resBody = (resObj as { body?: unknown }).body;
    resText = (resObj as { text?: unknown }).text;
    resJson = (resObj as { json?: unknown }).json;
  } catch {
    cancelUnreadResponseBody(resObj);
    return { ok: false, reason: 'invalid_response', aborted: false };
  }

  if (resOk !== true) {
    cancelUnreadResponseBody(resObj);
    return { ok: false, reason: 'invalid_status', aborted: false };
  }

  if (
    resType !== undefined &&
    (typeof resType !== 'string' ||
      (resType !== 'basic' && resType !== 'cors' && resType !== 'default'))
  ) {
    cancelUnreadResponseBody(resObj);
    return { ok: false, reason: 'invalid_response', aborted: false };
  }

  if (resRedirected !== undefined && resRedirected !== false) {
    cancelUnreadResponseBody(resObj);
    return { ok: false, reason: 'invalid_response', aborted: false };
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
    cancelUnreadResponseBody(resObj);
    return { ok: false, reason: 'invalid_status', aborted: false };
  }

  if (hasInvalidOverflowJsonContentType(resHeaders)) {
    cancelUnreadResponseBody(resObj);
    return { ok: false, reason: 'invalid_content_type', aborted: false };
  }

  if (
    hasInvalidOrOversizedOverflowContentLength(resHeaders, effectiveMaxBytes)
  ) {
    cancelUnreadResponseBody(resObj);
    return { ok: false, reason: 'too_large', aborted: false };
  }

  if (resBody != null) {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      const getReader = (resBody as { getReader?: unknown }).getReader;
      if (typeof getReader !== 'function') {
        cancelUnreadResponseBody(resObj);
        return { ok: false, reason: 'stream_error', aborted: false };
      }
      reader = (
        getReader as (this: unknown) => ReadableStreamDefaultReader<Uint8Array>
      ).call(resBody);
      if (!reader || typeof reader.read !== 'function') {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(resObj);
        return { ok: false, reason: 'stream_error', aborted: false };
      }
    } catch {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(resObj);
      const aborted = isOverflowSignalAborted(signal);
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
    const abortPromise: Promise<typeof ABORTED_OVERFLOW_RACE> | null = signal
      ? new Promise<typeof ABORTED_OVERFLOW_RACE>((resolve) => {
          if (isOverflowSignalAborted(signal)) {
            cancelOnce();
            resolve(ABORTED_OVERFLOW_RACE);
            return;
          }
          onAbort = () => {
            cancelOnce();
            resolve(ABORTED_OVERFLOW_RACE);
          };
          try {
            signal.addEventListener('abort', onAbort, { once: true });
          } catch {
            cancelOnce();
            resolve(ABORTED_OVERFLOW_RACE);
          }
        })
      : null;

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let chunkCount = 0;
    try {
      for (;;) {
        if (isOverflowSignalAborted(signal)) {
          cancelOnce();
          return { ok: false, reason: 'aborted', aborted: true };
        }
        const readPromise = Promise.resolve(reader.read());
        if (abortPromise) {
          readPromise.then(noopOverflow, noopOverflow);
        }
        const raced = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (
          raced === ABORTED_OVERFLOW_RACE ||
          isOverflowSignalAborted(signal)
        ) {
          cancelOnce();
          return { ok: false, reason: 'aborted', aborted: true };
        }
        if (typeof raced !== 'object' || raced === null) {
          cancelOnce();
          return { ok: false, reason: 'stream_error', aborted: false };
        }
        if (raced.done) break;
        chunkCount += 1;
        if (chunkCount > MAX_OVERFLOW_STREAM_CHUNKS) {
          cancelOnce();
          return { ok: false, reason: 'stream_error', aborted: false };
        }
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
        totalBytes += chunkLen;
        if (totalBytes > effectiveMaxBytes) {
          cancelOnce();
          return { ok: false, reason: 'too_large', aborted: false };
        }
        if (chunkLen > 0) {
          chunks.push(chunk);
        }
      }
    } catch {
      cancelOnce();
      const aborted = isOverflowSignalAborted(signal);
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
          // Ignore listener teardown failures on custom signals.
        }
      }
      releaseStreamReaderLockBestEffort(reader);
    }

    if (isOverflowSignalAborted(signal)) {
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
      decoded = new TextDecoder().decode(combined);
    } catch {
      return { ok: false, reason: 'stream_error', aborted: false };
    }

    try {
      return { ok: true, value: JSON.parse(decoded) as unknown };
    } catch {
      return { ok: false, reason: 'invalid_json', aborted: false };
    }
  }

  if (typeof resText === 'function') {
    const textFn = resText as (this: unknown) => Promise<string>;
    try {
      const textPromise = Promise.resolve().then(() => textFn.call(resObj));
      const racedText = await raceOverflowWithSignal(textPromise, signal);
      if (racedText.aborted || isOverflowSignalAborted(signal)) {
        cancelUnreadResponseBody(resObj);
        return { ok: false, reason: 'aborted', aborted: true };
      }
      const rawText = racedText.value;
      if (typeof rawText !== 'string' || rawText.length === 0) {
        cancelUnreadResponseBody(resObj);
        return { ok: false, reason: 'invalid_json', aborted: false };
      }
      if (
        rawText.length > effectiveMaxBytes ||
        utf8ByteLength(rawText) > effectiveMaxBytes
      ) {
        cancelUnreadResponseBody(resObj);
        return { ok: false, reason: 'too_large', aborted: false };
      }
      return { ok: true, value: JSON.parse(rawText) as unknown };
    } catch {
      cancelUnreadResponseBody(resObj);
      const aborted = isOverflowSignalAborted(signal);
      return {
        ok: false,
        reason: aborted ? 'aborted' : 'invalid_json',
        aborted,
      };
    }
  }

  if (typeof resJson === 'function') {
    const jsonFn = resJson as (this: unknown) => Promise<unknown>;
    try {
      const jsonPromise = Promise.resolve().then(() => jsonFn.call(resObj));
      const racedJson = await raceOverflowWithSignal(jsonPromise, signal);
      if (racedJson.aborted || isOverflowSignalAborted(signal)) {
        cancelUnreadResponseBody(resObj);
        return { ok: false, reason: 'aborted', aborted: true };
      }
      const parsed = racedJson.value;
      const serialized = JSON.stringify(parsed);
      if (typeof serialized !== 'string' || serialized.length === 0) {
        cancelUnreadResponseBody(resObj);
        return { ok: false, reason: 'invalid_json', aborted: false };
      }
      if (
        serialized.length > effectiveMaxBytes ||
        utf8ByteLength(serialized) > effectiveMaxBytes
      ) {
        cancelUnreadResponseBody(resObj);
        return { ok: false, reason: 'too_large', aborted: false };
      }
      return { ok: true, value: parsed };
    } catch {
      cancelUnreadResponseBody(resObj);
      const aborted = isOverflowSignalAborted(signal);
      return {
        ok: false,
        reason: aborted ? 'aborted' : 'invalid_json',
        aborted,
      };
    }
  }

  cancelUnreadResponseBody(resObj);
  return { ok: false, reason: 'stream_error', aborted: false };
}

export interface ApiListingItem {
  readonly id?: string;
  readonly title?: string;
  readonly price_current?: number | null;
  readonly url?: string | null;
}

/**
 * Strictly validates `{ ok: true, data: { listings: [...] } }` envelopes
 * against non-plain objects, prototype-polluted keys, sparse or oversized
 * arrays, and throwing getters, returning sanitized listing entries.
 */
export function parseMerchantOverflowListingsEnvelope(
  json: unknown
): readonly ApiListingItem[] | null {
  if (!isPlainRecord(json) || hasOverflowUnsafeOwnKey(json)) {
    return null;
  }
  const okProp = readSafeOwnPropStrict(json, 'ok');
  if (!okProp.ok || !okProp.present || okProp.value !== true) {
    return null;
  }
  const dataProp = readSafeOwnPropStrict(json, 'data');
  if (
    !dataProp.ok ||
    !dataProp.present ||
    !isPlainRecord(dataProp.value) ||
    hasOverflowUnsafeOwnKey(dataProp.value)
  ) {
    return null;
  }
  const listingsProp = readSafeOwnPropStrict(dataProp.value, 'listings');
  if (
    !listingsProp.ok ||
    !listingsProp.present ||
    !safeIsArray(listingsProp.value)
  ) {
    return null;
  }
  const rawListings = listingsProp.value;

  let len: number;
  try {
    const rawLen = rawListings.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > MAX_OVERFLOW_LISTINGS_ITEMS
    ) {
      return null;
    }
    len = rawLen;
  } catch {
    return null;
  }

  const sanitized: ApiListingItem[] = [];
  for (let i = 0; i < len; i += 1) {
    let entry: unknown;
    try {
      if (!Object.hasOwn(rawListings, i)) {
        return null;
      }
      entry = rawListings[i];
    } catch {
      return null;
    }
    if (!isPlainRecord(entry) || hasOverflowUnsafeOwnKey(entry)) {
      return null;
    }

    const idProp = readSafeOwnPropStrict(entry, 'id');
    const titleProp = readSafeOwnPropStrict(entry, 'title');
    const priceProp = readSafeOwnPropStrict(entry, 'price_current');
    const urlProp = readSafeOwnPropStrict(entry, 'url');
    if (!idProp.ok || !titleProp.ok || !priceProp.ok || !urlProp.ok) {
      return null;
    }

    const cleanId =
      typeof idProp.value === 'string'
        ? sanitizeInlineText(idProp.value, MAX_OVERFLOW_ID_LEN)
        : '';
    const cleanTitle =
      typeof titleProp.value === 'string'
        ? sanitizeInlineText(titleProp.value, MAX_OVERFLOW_TITLE_LEN, true)
        : '';
    const cleanPrice =
      typeof priceProp.value === 'number' && Number.isFinite(priceProp.value)
        ? normalizeZero(priceProp.value)
        : null;
    const cleanUrl = safeExternalHttpUrl(urlProp.value, MAX_OVERFLOW_URL_LEN);

    const item: ApiListingItem = {
      ...(cleanId ? { id: cleanId } : {}),
      ...(cleanTitle ? { title: cleanTitle } : {}),
      price_current: cleanPrice,
      url: cleanUrl,
    };
    appendItem(sanitized, item);
  }

  return sanitized;
}

export interface MerchantListingsOverflowProps {
  readonly merchantId: string;
  readonly locale: string;
  readonly totalListings: number;
  readonly pageSize: number;
  readonly navAriaLabel: string;
  readonly prevLabel: string;
  readonly nextLabel: string;
  readonly verifySourceLabel: string;
  readonly summaryTemplate: string;
  readonly loadErrorLabel?: string;
  readonly retryLabel?: string;
}

export function resolveOverflowErrorCopy(
  locale: string,
  loadErrorLabel?: string,
  retryLabel?: string
): { readonly loadError: string; readonly retry: string } {
  const isEn = locale === 'en';
  const cleanLoadError =
    typeof loadErrorLabel === 'string' ? loadErrorLabel.trim() : '';
  const cleanRetry = typeof retryLabel === 'string' ? retryLabel.trim() : '';
  return {
    loadError:
      cleanLoadError ||
      (isEn
        ? 'Could not load this page of listings.'
        : 'Không thể tải trang sản phẩm này.'),
    retry: cleanRetry || (isEn ? 'Try again' : 'Thử lại'),
  };
}

export interface OverflowNavigationDeps {
  readonly merchantId: string;
  readonly locale: string;
  readonly totalPages: number;
  readonly pageSize: number;
  readonly pages: Readonly<Record<number, readonly ApiListingItem[]>>;
  readonly loadingPage: number | null;
  readonly inFlightPages: Set<number>;
  readonly inFlightControllers?: Map<number, AbortController>;
  readonly mountedRef?: { readonly current: boolean };
  readonly epochRef?: { readonly current: number };
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly setPage: (page: number) => void;
  readonly setLoadingPage: (
    updater: number | null | ((cur: number | null) => number | null)
  ) => void;
  readonly setPages: (
    updater: (
      prev: Readonly<Record<number, readonly ApiListingItem[]>>
    ) => Readonly<Record<number, readonly ApiListingItem[]>>
  ) => void;
  readonly setFailedPages: (
    updater: (
      prev: Readonly<Record<number, boolean>>
    ) => Readonly<Record<number, boolean>>
  ) => void;
  readonly fetchImpl?: typeof fetch;
}

export async function navigateMerchantOverflowPage(
  nextPage: number,
  deps: OverflowNavigationDeps
): Promise<'cached' | 'in-flight' | 'loaded' | 'failed' | 'aborted'> {
  if (deps.mountedRef && !deps.mountedRef.current) {
    return 'aborted';
  }

  const capturedEpoch = deps.epochRef ? deps.epochRef.current : 0;
  const clamped = clampOverflowPage(nextPage, deps.totalPages);
  const safePageSize = sanitizeOverflowPageSize(deps.pageSize);
  deps.setPage(clamped);

  if (clamped === 1 || Object.hasOwn(deps.pages, clamped)) {
    deps.setLoadingPage(null);
    return 'cached';
  }

  const controllers = deps.inFlightControllers;
  if (deps.inFlightPages.has(clamped) || Boolean(controllers?.has(clamped))) {
    deps.setLoadingPage(clamped);
    return 'in-flight';
  }

  const start = (clamped - 1) * safePageSize;
  const url = buildMerchantOverflowApiUrl(
    deps.merchantId,
    deps.locale,
    start,
    safePageSize
  );
  if (!url) {
    deps.setFailedPages((prev) => ({ ...prev, [clamped]: true }));
    deps.setLoadingPage((cur) => (cur === clamped ? null : cur));
    return 'failed';
  }

  const controller = new AbortController();
  deps.inFlightPages.add(clamped);
  controllers?.set(clamped, controller);

  deps.setFailedPages((prev) => {
    if (!Object.hasOwn(prev, clamped) || !prev[clamped]) return prev;
    const next = { ...prev };
    delete next[clamped];
    return next;
  });
  deps.setLoadingPage(clamped);

  const effectiveTimeoutMs =
    typeof deps.timeoutMs === 'number' &&
    Number.isFinite(deps.timeoutMs) &&
    deps.timeoutMs > 0
      ? Math.floor(deps.timeoutMs)
      : MERCHANT_OVERFLOW_FETCH_TIMEOUT_MS;
  const effectiveMaxBytes =
    typeof deps.maxBytes === 'number' &&
    Number.isFinite(deps.maxBytes) &&
    deps.maxBytes >= 1
      ? Math.min(
          Math.floor(deps.maxBytes),
          MAX_MERCHANT_OVERFLOW_RESPONSE_BYTES
        )
      : MAX_MERCHANT_OVERFLOW_RESPONSE_BYTES;

  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    abortControllerBestEffort(controller);
  }, effectiveTimeoutMs);

  const isSameEpoch = (): boolean =>
    !deps.epochRef || deps.epochRef.current === capturedEpoch;
  const isSameController = (): boolean =>
    !controllers || controllers.get(clamped) === controller;
  const isMounted = (): boolean =>
    !deps.mountedRef || deps.mountedRef.current === true;
  const isStaleContext = (): boolean =>
    !isMounted() || !isSameEpoch() || !isSameController();

  let claimedForRead = false;

  try {
    const fetchFn = deps.fetchImpl ?? fetch;
    const fetchPromise = Promise.resolve(
      fetchFn(url, { redirect: 'error', signal: controller.signal })
    );
    fetchPromise.then((lateRes) => {
      if (
        !claimedForRead &&
        (timedOut ||
          isOverflowSignalAborted(controller.signal) ||
          isStaleContext()) &&
        lateRes !== null &&
        typeof lateRes === 'object'
      ) {
        cancelUnreadResponseBody(lateRes);
      }
    }, noopOverflow);

    const racedFetch = await raceOverflowWithSignal(
      fetchPromise,
      controller.signal
    );
    if (isStaleContext()) {
      if (!racedFetch.aborted) {
        cancelUnreadResponseBody(racedFetch.value);
      }
      return 'aborted';
    }
    if (racedFetch.aborted || isOverflowSignalAborted(controller.signal)) {
      if (!racedFetch.aborted) {
        cancelUnreadResponseBody(racedFetch.value);
      }
      if (timedOut) {
        deps.setFailedPages((prev) => ({ ...prev, [clamped]: true }));
        return 'failed';
      }
      return 'aborted';
    }

    claimedForRead = true;
    const res = racedFetch.value;
    const readResult = await readBoundedMerchantOverflowJson(
      res,
      effectiveMaxBytes,
      controller.signal
    );
    if (isStaleContext()) {
      return 'aborted';
    }
    if (!readResult.ok) {
      if (readResult.aborted && !timedOut) {
        return 'aborted';
      }
      deps.setFailedPages((prev) => ({ ...prev, [clamped]: true }));
      return 'failed';
    }

    const items = parseMerchantOverflowListingsEnvelope(readResult.value);
    if (isStaleContext()) {
      return 'aborted';
    }
    if (items !== null) {
      deps.setFailedPages((prev) => {
        if (!Object.hasOwn(prev, clamped) || !prev[clamped]) return prev;
        const next = { ...prev };
        delete next[clamped];
        return next;
      });
      deps.setPages((prev) => ({ ...prev, [clamped]: items }));
      return 'loaded';
    }

    deps.setFailedPages((prev) => ({ ...prev, [clamped]: true }));
    return 'failed';
  } catch {
    if (isStaleContext()) {
      return 'aborted';
    }
    if (!timedOut && isOverflowSignalAborted(controller.signal)) {
      return 'aborted';
    }
    // Keep page 1 SSR rows intact and show an inline retry control on failure.
    deps.setFailedPages((prev) => ({ ...prev, [clamped]: true }));
    return 'failed';
  } finally {
    clearTimeout(timeoutId);
    const sameEpoch = isSameEpoch();
    const sameController = isSameController();
    const canUpdateUi = isMounted() && sameEpoch && sameController;
    if (sameEpoch && sameController) {
      controllers?.delete(clamped);
      deps.inFlightPages.delete(clamped);
    }
    if (canUpdateUi) {
      deps.setLoadingPage((cur) => (cur === clamped ? null : cur));
    }
  }
}

export function MerchantListingsOverflowErrorBanner({
  loadError,
  retry,
  onRetry,
}: {
  readonly loadError: string;
  readonly retry: string;
  readonly onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      data-testid="merchant-listings-overflow-error"
      className="flex flex-wrap items-center justify-between gap-[10px] rounded-[8px] border border-solid border-border-subtle bg-elevated px-[12px] py-[8px] text-[13px] text-fg-secondary"
    >
      <span>{loadError}</span>
      <button
        type="button"
        onClick={onRetry}
        data-testid="merchant-listings-overflow-retry"
        className="inline-flex min-h-[44px] shrink-0 cursor-pointer items-center rounded-[6px] border border-solid border-border-subtle bg-surface px-[10px] py-[4px] text-[12.5px] font-semibold text-fg-primary transition-colors hover:bg-elevated focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:min-h-[28px]"
      >
        {retry}
      </button>
    </div>
  );
}

function buildWindow(current: number, total: number): number[] {
  if (total <= 5) {
    return Array.from({ length: total }, (_, idx) => idx + 1);
  }
  const start = Math.max(1, Math.min(current - 1, total - 2));
  const end = Math.min(total, start + 2);
  const pages = new Set<number>([1, total]);
  for (let p = start; p <= end; p += 1) pages.add(p);
  return Array.from(pages).sort((a, b) => a - b);
}

function formatPrice(value: number | null | undefined, locale: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return '-';
  }
  const fmtLocale = locale === 'en' ? 'en-US' : 'vi-VN';
  return `${new Intl.NumberFormat(fmtLocale).format(Math.round(value))} ₫`;
}

/**
 * Lightweight on-demand pager for merchants with >10 listings so `/merchants/[id]`
 * stays ISR-cached (`revalidate = 300`, no `searchParams`) and keeps SSR HTML compact.
 */
export default function MerchantListingsOverflow({
  merchantId,
  locale,
  totalListings,
  pageSize,
  navAriaLabel,
  prevLabel,
  nextLabel,
  verifySourceLabel,
  summaryTemplate,
  loadErrorLabel,
  retryLabel,
}: MerchantListingsOverflowProps) {
  const safePageSize = sanitizeOverflowPageSize(pageSize);
  const totalPages = computeOverflowTotalPages(totalListings, safePageSize);
  const contextKey = `${typeof merchantId === 'string' ? merchantId : ''}\0${typeof locale === 'string' ? locale : ''}\0${safePageSize}`;

  const [page, setPage] = useState(1);
  const [pages, setPages] = useState<
    Readonly<Record<number, readonly ApiListingItem[]>>
  >({});
  const [loadingPage, setLoadingPage] = useState<number | null>(null);
  const [failedPages, setFailedPages] = useState<
    Readonly<Record<number, boolean>>
  >({});
  const inFlightPagesRef = useRef<Set<number>>(new Set());
  const inFlightControllersRef = useRef<Map<number, AbortController>>(
    new Map()
  );
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const prevContextKeyRef = useRef(contextKey);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const controllers = inFlightControllersRef.current;
    const inFlight = inFlightPagesRef.current;
    if (prevContextKeyRef.current !== contextKey) {
      prevContextKeyRef.current = contextKey;
      setPage(1);
      setPages({});
      setLoadingPage(null);
      setFailedPages({});
    }
    return () => {
      invalidateMerchantOverflowEpoch({
        epochRef,
        inFlightControllers: controllers,
        inFlightPages: inFlight,
      });
    };
  }, [contextKey]);

  if (totalPages <= 1) return null;

  const currentPage = clampOverflowPage(page, totalPages);

  function goToPage(nextPage: number) {
    return navigateMerchantOverflowPage(nextPage, {
      merchantId,
      locale,
      totalPages,
      pageSize: safePageSize,
      pages,
      loadingPage,
      inFlightPages: inFlightPagesRef.current,
      inFlightControllers: inFlightControllersRef.current,
      mountedRef,
      epochRef,
      setPage,
      setLoadingPage,
      setPages,
      setFailedPages,
    });
  }

  const pageNumbers = buildWindow(currentPage, totalPages);
  const summaryText = summaryTemplate
    .replace('{page}', String(currentPage))
    .replace('{totalPages}', String(totalPages))
    .replace('{total}', String(totalListings));

  const pageItems =
    currentPage > 1 && Object.hasOwn(pages, currentPage)
      ? (pages[currentPage] ?? [])
      : [];
  const loading = loadingPage === currentPage;
  const hasError =
    currentPage > 1 &&
    !loading &&
    !Object.hasOwn(pages, currentPage) &&
    Object.hasOwn(failedPages, currentPage) &&
    Boolean(failedPages[currentPage]);
  const errorCopy = resolveOverflowErrorCopy(
    locale,
    loadErrorLabel,
    retryLabel
  );

  return (
    <div>
      {currentPage > 1 && (
        <div className="mt-[12px] flex flex-col gap-[8px]">
          {loading ? (
            <div className={styles.emptyLine}>...</div>
          ) : hasError ? (
            <MerchantListingsOverflowErrorBanner
              loadError={errorCopy.loadError}
              retry={errorCopy.retry}
              onRetry={() => void goToPage(currentPage)}
            />
          ) : (
            pageItems.map((item, idx) => {
              const safeUrl = safeExternalHttpUrl(item.url, 2_048);
              return (
                <div
                  key={item.id ?? `p-${currentPage}-${idx}`}
                  className="flex items-center justify-between gap-[10px] rounded-[8px] border border-solid border-border-subtle bg-elevated px-[12px] py-[8px] text-[13px]"
                >
                  <span
                    className="min-w-0 flex-1 truncate font-medium text-fg-primary"
                    lang={contentLang(item.title, locale)}
                  >
                    {item.title || '-'}
                  </span>
                  <strong className="rate-tabular shrink-0 whitespace-nowrap text-fg-primary">
                    {formatPrice(item.price_current, locale)}
                  </strong>
                  {safeUrl ? (
                    <a
                      href={safeUrl}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="inline-flex min-h-[44px] shrink-0 items-center whitespace-nowrap text-[12.5px] font-semibold text-ink-primary no-underline hover:underline sm:min-h-[24px]"
                    >
                      {verifySourceLabel}
                    </a>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      )}

      <nav
        aria-label={navAriaLabel}
        className={styles.pager}
        data-testid="merchant-listings-pagination"
      >
        <span>{summaryText}</span>
        <div className={styles.pagerBtns}>
          {currentPage > 1 && (
            <button
              type="button"
              onClick={() => void goToPage(currentPage - 1)}
              className={styles.pagerBtn}
              aria-label={prevLabel}
            >
              ←
            </button>
          )}
          {pageNumbers.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => void goToPage(p)}
              className={
                p === currentPage
                  ? `${styles.pagerBtn} ${styles.pagerActive}`
                  : styles.pagerBtn
              }
              aria-current={p === currentPage ? 'page' : undefined}
            >
              {p}
            </button>
          ))}
          {currentPage < totalPages && (
            <button
              type="button"
              onClick={() => void goToPage(currentPage + 1)}
              className={styles.pagerBtn}
              aria-label={nextLabel}
            >
              →
            </button>
          )}
        </div>
      </nav>
    </div>
  );
}
