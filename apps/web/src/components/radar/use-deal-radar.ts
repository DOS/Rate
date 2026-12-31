'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
} from '@/lib/client-guards';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import {
  buildRadarIndex,
  unwrapRadarPayload,
  type CrossPlatformDealRadarResponse,
  type RadarIndex,
} from '@/lib/deal-radar-client';

const RADAR_ENDPOINT = '/api/v1/rate/deals?category=all&limit=50';

export const DEAL_RADAR_FETCH_TIMEOUT_MS = 10_000;
export const MAX_DEAL_RADAR_RESPONSE_BYTES = 1_048_576;

const MAX_DEAL_RADAR_FETCH_TIMEOUT_MS = 60_000;
const MAX_CONTENT_TYPE_LENGTH = 512;
const MAX_CONTENT_LENGTH_HEADER_LENGTH = 64;
const MAX_SYNTHETIC_JSON_DEPTH = 32;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const REQUEST_TIMED_OUT = Symbol('deal_radar_request_timed_out');
const READ_ABORTED = Symbol('deal_radar_read_aborted');
const TYPED_ARRAY_BYTE_LENGTH_GETTER = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  'byteLength'
)?.get;

export interface FetchDealRadarOptions {
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

let radarRequest: Promise<CrossPlatformDealRadarResponse | null> | null = null;

function noop(): void {}

/** Reset the in-memory Deal Radar request singleton for isolated unit tests. */
export function resetDealRadarCacheForTests(): void {
  radarRequest = null;
}

function resolveFetchFn(fetchImpl: unknown): typeof globalThis.fetch | null {
  if (typeof fetchImpl === 'function') {
    return fetchImpl as typeof globalThis.fetch;
  }
  if (fetchImpl !== undefined) {
    return null;
  }
  try {
    return typeof globalThis.fetch === 'function' ? globalThis.fetch : null;
  } catch {
    return null;
  }
}

function resolveTimeoutMs(raw: unknown): number {
  if (
    typeof raw === 'number' &&
    !Object.is(raw, -0) &&
    Number.isFinite(raw) &&
    raw >= 1
  ) {
    return Math.min(Math.floor(raw), MAX_DEAL_RADAR_FETCH_TIMEOUT_MS);
  }
  return DEAL_RADAR_FETCH_TIMEOUT_MS;
}

function resolveMaxBytes(raw: unknown): number {
  if (
    typeof raw === 'number' &&
    !Object.is(raw, -0) &&
    Number.isFinite(raw) &&
    raw >= 1
  ) {
    return Math.min(Math.floor(raw), MAX_DEAL_RADAR_RESPONSE_BYTES);
  }
  return MAX_DEAL_RADAR_RESPONSE_BYTES;
}

function createAbortControllerSafe(): AbortController | null {
  try {
    return typeof AbortController === 'function' ? new AbortController() : null;
  } catch {
    return null;
  }
}

function abortControllerSafe(controller: AbortController | null): void {
  if (!controller) return;
  try {
    controller.abort();
  } catch {
    // Ignore abort errors on custom or already-aborted controllers
  }
}

function isSignalAborted(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

function safeCancelBody(res: Response): void {
  if (!res || typeof res !== 'object') return;
  try {
    cancelUnreadResponseBody(res);
  } catch {
    // Ignore body cancellation errors on malformed responses
  }
}

function isWriteOnlyDescriptor(descriptor: PropertyDescriptor): boolean {
  const hasOwnValue = Object.hasOwn(descriptor, 'value');
  const hasOwnGetter =
    Object.hasOwn(descriptor, 'get') && typeof descriptor.get === 'function';
  return !hasOwnValue && !hasOwnGetter;
}

function isOwnPropertyWriteOnly(target: object, key: string): boolean {
  try {
    if (!Object.hasOwn(target, key)) return false;
    const desc = Object.getOwnPropertyDescriptor(target, key);
    return !desc || isWriteOnlyDescriptor(desc);
  } catch {
    return true;
  }
}

function isJsonContentTypeHeader(raw: unknown): boolean {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return JSON_MEDIA_TYPE_RE.test(mediaType);
}

function isBoundedContentLengthHeader(raw: unknown, maxBytes: number): boolean {
  if (raw === null || raw === undefined) return true;
  if (typeof raw !== 'string') return false;
  if (
    raw.length > MAX_CONTENT_LENGTH_HEADER_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

function isValidRadarResponse(res: unknown, maxBytes: number): res is Response {
  if (!res || typeof res !== 'object') return false;
  try {
    if (safeIsArray(res)) return false;
    if (
      isOwnPropertyWriteOnly(res, 'ok') ||
      isOwnPropertyWriteOnly(res, 'status') ||
      isOwnPropertyWriteOnly(res, 'type') ||
      isOwnPropertyWriteOnly(res, 'headers') ||
      isOwnPropertyWriteOnly(res, 'body') ||
      isOwnPropertyWriteOnly(res, 'bodyUsed') ||
      isOwnPropertyWriteOnly(res, 'text') ||
      isOwnPropertyWriteOnly(res, 'json')
    ) {
      return false;
    }

    const candidate = res as {
      ok?: unknown;
      status?: unknown;
      type?: unknown;
      headers?: unknown;
    };

    if (candidate.ok !== true) return false;

    const resType = candidate.type;
    if (resType !== undefined) {
      if (
        typeof resType !== 'string' ||
        resType === 'opaque' ||
        resType === 'opaqueredirect' ||
        resType === 'error'
      ) {
        return false;
      }
    }

    const hasStatus = 'status' in candidate;
    const status = candidate.status;
    if (hasStatus || status !== undefined) {
      if (
        typeof status !== 'number' ||
        Object.is(status, -0) ||
        !Number.isSafeInteger(status) ||
        status < 200 ||
        status >= 300 ||
        status === 204 ||
        status === 205
      ) {
        return false;
      }
    }

    const hasHeaders = 'headers' in candidate;
    const headers = candidate.headers;
    if (hasHeaders && headers !== undefined) {
      if (!headers || typeof headers !== 'object') return false;
      const getHeader = (headers as { get?: unknown }).get;
      if (typeof getHeader !== 'function') return false;
      const contentType = (
        getHeader as (this: unknown, name: string) => unknown
      ).call(headers, 'content-type');
      if (!isJsonContentTypeHeader(contentType)) {
        return false;
      }
      const contentLength = (
        getHeader as (this: unknown, name: string) => unknown
      ).call(headers, 'content-length');
      if (!isBoundedContentLengthHeader(contentLength, maxBytes)) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

function readSafeUint8ArrayByteLength(chunk: Uint8Array): number {
  try {
    const len = TYPED_ARRAY_BYTE_LENGTH_GETTER
      ? TYPED_ARRAY_BYTE_LENGTH_GETTER.call(chunk)
      : chunk.byteLength;
    return typeof len === 'number' &&
      !Object.is(len, -0) &&
      Number.isSafeInteger(len) &&
      len >= 0
      ? len
      : -1;
  } catch {
    return -1;
  }
}

function countJsonStringUtf8BytesBounded(
  value: string,
  budget: number
): number {
  if (budget < 0 || value.length > budget) {
    return -1;
  }
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      if (
        code === 0x22 ||
        code === 0x5c ||
        code === 0x08 ||
        code === 0x0c ||
        code === 0x0a ||
        code === 0x0d ||
        code === 0x09
      ) {
        bytes += 2;
      } else if (code < 0x20) {
        bytes += 6;
      } else {
        bytes += 1;
      }
    } else if (code < 0x800) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < value.length &&
      value.charCodeAt(i + 1) >= 0xdc00 &&
      value.charCodeAt(i + 1) <= 0xdfff
    ) {
      bytes += 4;
      i += 1;
    } else {
      bytes += code >= 0xd800 && code <= 0xdfff ? 6 : 3;
    }
    if (bytes > budget) {
      return -1;
    }
  }
  return bytes;
}

function isJsonValueWithinByteLimit(root: unknown, maxBytes: number): boolean {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    return false;
  }
  let used = 0;
  const active = new WeakSet<object>();
  const add = (n: number): boolean => {
    used += n;
    return used <= maxBytes;
  };

  const walk = (value: unknown, depth: number): boolean => {
    if (depth > MAX_SYNTHETIC_JSON_DEPTH) {
      return false;
    }
    if (value === null || value === undefined) {
      return add(4);
    }
    if (typeof value === 'boolean') {
      return add(value ? 4 : 5);
    }
    if (typeof value === 'number') {
      return add(Number.isFinite(value) ? String(value).length : 4);
    }
    if (typeof value === 'string') {
      if (!add(2)) return false;
      const strBytes = countJsonStringUtf8BytesBounded(value, maxBytes - used);
      if (strBytes < 0) return false;
      return add(strBytes);
    }
    if (typeof value !== 'object') {
      return false;
    }
    if (safeIsArray(value)) {
      if (active.has(value)) return false;
      active.add(value);
      try {
        if (
          Object.getPrototypeOf(value) !== Array.prototype ||
          Object.hasOwn(value, '__proto__')
        ) {
          return false;
        }
        const len = value.length;
        if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
          return false;
        }
        if (!add(2)) return false;
        if (len > 0 && used + len * 2 - 1 > maxBytes) {
          return false;
        }
        for (let i = 0; i < len; i += 1) {
          if (i > 0 && !add(1)) return false;
          const desc = Object.getOwnPropertyDescriptor(value, String(i));
          if (!desc || isWriteOnlyDescriptor(desc)) {
            return false;
          }
          const elem = Object.hasOwn(desc, 'value')
            ? desc.value
            : desc.get!.call(value);
          if (!walk(elem, depth + 1)) {
            return false;
          }
        }
        return true;
      } catch {
        return false;
      } finally {
        active.delete(value);
      }
    }
    if (!isPlainRecord(value)) {
      return false;
    }
    try {
      if (Object.hasOwn(value, '__proto__')) {
        return false;
      }
    } catch {
      return false;
    }
    if (active.has(value)) return false;
    active.add(value);
    try {
      if (!add(2)) return false;
      const names = Object.getOwnPropertyNames(value);
      let emitted = 0;
      for (let i = 0; i < names.length; i += 1) {
        const key = names[i]!;
        if (key === '__proto__') return false;
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (!desc || isWriteOnlyDescriptor(desc)) {
          return false;
        }
        if (desc.enumerable !== true) continue;
        const propVal = Object.hasOwn(desc, 'value')
          ? desc.value
          : desc.get!.call(value);
        if (propVal === undefined) continue;
        if (emitted > 0 && !add(1)) return false;
        if (!add(3)) return false;
        const keyBytes = countJsonStringUtf8BytesBounded(key, maxBytes - used);
        if (keyBytes < 0 || !add(keyBytes)) return false;
        if (!walk(propVal, depth + 1)) return false;
        emitted += 1;
      }
      return true;
    } catch {
      return false;
    } finally {
      active.delete(value);
    }
  };

  return walk(root, 0);
}

async function readBoundedStreamJson(
  res: Response,
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal | null | undefined,
  timeoutPromise: Promise<typeof REQUEST_TIMED_OUT>
): Promise<unknown> {
  try {
    if (body.locked === true) {
      safeCancelBody(res);
      return null;
    }
  } catch {
    safeCancelBody(res);
    return null;
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    reader = body.getReader();
    if (!reader || typeof reader.read !== 'function') {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      safeCancelBody(res);
      return null;
    }
  } catch {
    cancelStreamReaderBestEffort(reader);
    releaseStreamReaderLockBestEffort(reader);
    safeCancelBody(res);
    return null;
  }

  let cancelled = false;
  const cancelOnce = (): void => {
    if (cancelled) return;
    cancelled = true;
    cancelStreamReaderBestEffort(reader);
  };

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof READ_ABORTED> = signal
    ? new Promise<typeof READ_ABORTED>((resolve) => {
        if (isSignalAborted(signal)) {
          cancelOnce();
          resolve(READ_ABORTED);
          return;
        }
        onAbort = () => {
          cancelOnce();
          resolve(READ_ABORTED);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          cancelOnce();
          resolve(READ_ABORTED);
        }
      })
    : new Promise<typeof READ_ABORTED>(noop);

  const raceStop = Promise.race([abortPromise, timeoutPromise]);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts: string[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      if (isSignalAborted(signal)) {
        cancelOnce();
        return null;
      }
      const readPromise = Promise.resolve(reader.read());
      readPromise.then(noop, noop);
      const raced = await Promise.race([readPromise, raceStop]);
      if (
        raced === READ_ABORTED ||
        raced === REQUEST_TIMED_OUT ||
        isSignalAborted(signal)
      ) {
        cancelOnce();
        return null;
      }
      if (typeof raced !== 'object' || raced === null) {
        cancelOnce();
        return null;
      }
      if (raced.done) {
        break;
      }
      const chunk = raced.value;
      let isUint8 = false;
      try {
        isUint8 = chunk instanceof Uint8Array;
      } catch {
        isUint8 = false;
      }
      if (!isUint8) {
        cancelOnce();
        return null;
      }
      const chunkLen = readSafeUint8ArrayByteLength(chunk);
      if (chunkLen < 0) {
        cancelOnce();
        return null;
      }
      totalBytes += chunkLen;
      if (totalBytes > maxBytes) {
        cancelOnce();
        return null;
      }
      if (chunkLen > 0) {
        parts.push(decoder.decode(chunk, { stream: true }));
      }
    }
    const tail = decoder.decode();
    if (tail) {
      parts.push(tail);
    }
  } catch {
    cancelOnce();
    return null;
  } finally {
    if (signal && onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore listener removal errors on custom signals
      }
    }
    releaseStreamReaderLockBestEffort(reader);
    if (cancelled) {
      let hasReaderCancel = false;
      try {
        hasReaderCancel = typeof reader?.cancel === 'function';
      } catch {
        hasReaderCancel = false;
      }
      if (!hasReaderCancel) {
        safeCancelBody(res);
      }
    }
  }

  if (isSignalAborted(signal)) {
    return null;
  }

  try {
    return JSON.parse(parts.join('')) as unknown;
  } catch {
    return null;
  }
}

async function readBoundedRadarJson(
  res: Response,
  maxBytes: number,
  signal: AbortSignal | null | undefined,
  timeoutPromise: Promise<typeof REQUEST_TIMED_OUT>
): Promise<unknown> {
  if (isSignalAborted(signal)) {
    safeCancelBody(res);
    return null;
  }

  try {
    if (res.bodyUsed === true) {
      safeCancelBody(res);
      return null;
    }
  } catch {
    safeCancelBody(res);
    return null;
  }

  let body: unknown;
  try {
    body = res.body;
  } catch {
    safeCancelBody(res);
    return null;
  }

  let hasBodyReader = false;
  if (body != null && typeof body === 'object') {
    try {
      hasBodyReader =
        typeof (body as { getReader?: unknown }).getReader === 'function';
    } catch {
      safeCancelBody(res);
      return null;
    }
  }

  if (hasBodyReader) {
    return readBoundedStreamJson(
      res,
      body as ReadableStream<Uint8Array>,
      maxBytes,
      signal,
      timeoutPromise
    );
  }

  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof READ_ABORTED> = signal
    ? new Promise<typeof READ_ABORTED>((resolve) => {
        if (isSignalAborted(signal)) {
          resolve(READ_ABORTED);
          return;
        }
        onAbort = () => resolve(READ_ABORTED);
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          resolve(READ_ABORTED);
        }
      })
    : new Promise<typeof READ_ABORTED>(noop);

  const raceStop = Promise.race([abortPromise, timeoutPromise]);

  try {
    let textFn: unknown;
    try {
      textFn = res.text;
    } catch {
      safeCancelBody(res);
      return null;
    }

    if (typeof textFn === 'function') {
      const textPromise = Promise.resolve(
        (textFn as (this: unknown) => unknown).call(res)
      );
      textPromise.then(noop, noop);
      const raced = await Promise.race([textPromise, raceStop]);
      if (
        raced === READ_ABORTED ||
        raced === REQUEST_TIMED_OUT ||
        isSignalAborted(signal) ||
        typeof raced !== 'string'
      ) {
        safeCancelBody(res);
        return null;
      }
      if (
        HAS_LONE_SURROGATE_RE.test(raced) ||
        raced.length > maxBytes ||
        new TextEncoder().encode(raced).byteLength > maxBytes
      ) {
        safeCancelBody(res);
        return null;
      }
      try {
        return JSON.parse(raced) as unknown;
      } catch {
        return null;
      }
    }

    let jsonFn: unknown;
    try {
      jsonFn = res.json;
    } catch {
      safeCancelBody(res);
      return null;
    }

    if (typeof jsonFn !== 'function') {
      safeCancelBody(res);
      return null;
    }

    const jsonPromise = Promise.resolve(
      (jsonFn as (this: unknown) => unknown).call(res)
    );
    jsonPromise.then(noop, noop);
    const raced = await Promise.race([jsonPromise, raceStop]);
    if (
      raced === READ_ABORTED ||
      raced === REQUEST_TIMED_OUT ||
      isSignalAborted(signal)
    ) {
      safeCancelBody(res);
      return null;
    }
    if (!isJsonValueWithinByteLimit(raced, maxBytes)) {
      safeCancelBody(res);
      return null;
    }
    return raced;
  } catch {
    safeCancelBody(res);
    return null;
  } finally {
    if (signal && onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore listener removal errors on custom signals
      }
    }
  }
}

export interface FetchDealRadarResult {
  readonly ok: boolean;
  readonly radar: CrossPlatformDealRadarResponse | null;
  readonly cacheable: boolean;
}

async function runDealRadarRequestWithStatus(
  fetch: typeof globalThis.fetch,
  endpoint: string,
  timeoutMs: number,
  maxBytes: number,
  externalSignal?: AbortSignal | null
): Promise<FetchDealRadarResult> {
  const controller = createAbortControllerSafe();
  let timedOut = false;
  let responseHandled = false;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let resolveTimeout: (() => void) | null = null;
  let onExternalAbort: (() => void) | null = null;

  if (externalSignal) {
    if (isSignalAborted(externalSignal)) {
      return { ok: false, radar: null, cacheable: false };
    }
    onExternalAbort = () => abortControllerSafe(controller);
    try {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    } catch {
      return { ok: false, radar: null, cacheable: false };
    }
  }

  const timeoutPromise = new Promise<typeof REQUEST_TIMED_OUT>((resolve) => {
    resolveTimeout = () => resolve(REQUEST_TIMED_OUT);
  });

  try {
    timeoutId = setTimeout(() => {
      timedOut = true;
      abortControllerSafe(controller);
      resolveTimeout?.();
    }, timeoutMs);

    const fetchPromise = Promise.resolve().then(() =>
      // Skip browser HTTP disk cache so full-page navigations never trigger
      // detached Chromium stale-while-revalidate background requests on
      // `s-maxage` responses; in-memory `radarRequest` deduplicates within a
      // page load and Vercel Edge still serves cached responses.
      fetch(endpoint, {
        redirect: 'error',
        cache: 'no-store',
        ...(controller ? { signal: controller.signal } : {}),
      })
    );

    fetchPromise.then((lateRes) => {
      if (timedOut && !responseHandled) {
        responseHandled = true;
        safeCancelBody(lateRes);
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, timeoutPromise]);
    if (
      raced === REQUEST_TIMED_OUT ||
      timedOut ||
      isSignalAborted(controller?.signal)
    ) {
      if (raced !== REQUEST_TIMED_OUT && !responseHandled) {
        responseHandled = true;
        safeCancelBody(raced);
      }
      return { ok: false, radar: null, cacheable: false };
    }

    responseHandled = true;
    if (!isValidRadarResponse(raced, maxBytes)) {
      safeCancelBody(raced);
      return { ok: false, radar: null, cacheable: false };
    }

    let cacheControl = '';
    try {
      const headers = (raced as { headers?: unknown }).headers;
      if (headers && typeof headers === 'object') {
        const getHeader = (headers as { get?: unknown }).get;
        if (typeof getHeader === 'function') {
          const val = (
            getHeader as (this: unknown, name: string) => unknown
          ).call(headers, 'cache-control');
          if (typeof val === 'string') cacheControl = val;
        }
      }
    } catch {
      cacheControl = '';
    }
    const cacheable = !cacheControl.toLowerCase().includes('no-store');

    const json = await readBoundedRadarJson(
      raced,
      maxBytes,
      controller?.signal,
      timeoutPromise
    );
    if (timedOut || isSignalAborted(controller?.signal) || json === null) {
      return { ok: false, radar: null, cacheable: false };
    }
    const radar = unwrapRadarPayload(json);
    if (radar === null) {
      return { ok: false, radar: null, cacheable: false };
    }
    return { ok: true, radar, cacheable };
  } catch {
    return { ok: false, radar: null, cacheable: false };
  } finally {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (externalSignal && onExternalAbort) {
      try {
        externalSignal.removeEventListener('abort', onExternalAbort);
      } catch {
        // Ignore listener removal errors on custom signals
      }
    }
  }
}

async function runDealRadarRequest(
  fetch: typeof globalThis.fetch,
  timeoutMs: number,
  maxBytes: number
): Promise<CrossPlatformDealRadarResponse | null> {
  const result = await runDealRadarRequestWithStatus(
    fetch,
    RADAR_ENDPOINT,
    timeoutMs,
    maxBytes
  );
  return result.radar;
}

/**
 * Fetches a category-scoped Deal Radar payload using the shared bounded,
 * timeout-guarded radar reader and surfaces whether the response is cacheable
 * (`no-store` degraded responses remain transient, DOS/Rate#7075).
 */
export function fetchDealRadarForCategory(
  categorySlug: string,
  locale: string,
  options?: FetchDealRadarOptions & { readonly signal?: AbortSignal | null }
): Promise<FetchDealRadarResult> {
  const resolvedFetch = resolveFetchFn(options?.fetchImpl);
  if (!resolvedFetch || typeof categorySlug !== 'string' || !categorySlug) {
    return Promise.resolve({ ok: false, radar: null, cacheable: false });
  }
  const safeCat = encodeURIComponent(categorySlug);
  const safeLocale = encodeURIComponent(locale || 'vi');
  const timeoutMs = resolveTimeoutMs(options?.timeoutMs);
  const maxBytes = resolveMaxBytes(options?.maxBytes);
  return runDealRadarRequestWithStatus(
    resolvedFetch,
    `/api/v1/rate/deals?cat=${safeCat}&limit=50&locale=${safeLocale}`,
    timeoutMs,
    maxBytes,
    options?.signal ?? null
  );
}

function normalizeInitialPayload(
  initial: unknown
): CrossPlatformDealRadarResponse | null {
  if (initial == null) return null;
  try {
    return unwrapRadarPayload(initial);
  } catch {
    return null;
  }
}

/** One network request per page load, shared by every client consumer. */
export function fetchDealRadar(
  options?: FetchDealRadarOptions
): Promise<CrossPlatformDealRadarResponse | null> {
  let fetchImplOpt: unknown;
  let timeoutMsOpt: unknown;
  let maxBytesOpt: unknown;

  if (options != null) {
    if (typeof options !== 'object') {
      return Promise.resolve(null);
    }
    if (
      isOwnPropertyWriteOnly(options, 'fetchImpl') ||
      isOwnPropertyWriteOnly(options, 'timeoutMs') ||
      isOwnPropertyWriteOnly(options, 'maxBytes')
    ) {
      return Promise.resolve(null);
    }
    try {
      fetchImplOpt = options.fetchImpl;
      timeoutMsOpt = options.timeoutMs;
      maxBytesOpt = options.maxBytes;
    } catch {
      return Promise.resolve(null);
    }
  }

  const resolvedFetch = resolveFetchFn(fetchImplOpt);
  if (!resolvedFetch) {
    return Promise.resolve(null);
  }

  if (!radarRequest) {
    const timeoutMs = resolveTimeoutMs(timeoutMsOpt);
    const maxBytes = resolveMaxBytes(maxBytesOpt);
    const currentRequest = runDealRadarRequest(
      resolvedFetch,
      timeoutMs,
      maxBytes
    )
      .catch(() => null)
      .then((payload) => {
        if (!payload && radarRequest === currentRequest) {
          radarRequest = null;
        }
        return payload;
      });
    radarRequest = currentRequest;
  }

  return radarRequest;
}

/**
 * Client hook returning the raw radar payload (null until loaded).
 * Pass `initial` when the server already resolved the payload.
 */
export function useDealRadarPayload(
  initial?: CrossPlatformDealRadarResponse | null
): CrossPlatformDealRadarResponse | null {
  const safeInitial = useMemo(
    () => normalizeInitialPayload(initial),
    [initial]
  );
  const [payload, setPayload] = useState<CrossPlatformDealRadarResponse | null>(
    safeInitial
  );
  useEffect(() => {
    if (safeInitial) {
      setPayload(safeInitial);
      return;
    }
    let active = true;
    void fetchDealRadar().then((p) => {
      if (active && p) setPayload(p);
    });
    return () => {
      active = false;
    };
  }, [safeInitial]);
  return payload;
}

/** Client hook returning the shared slug -> signal index. */
export function useDealRadarIndex(
  initial?: CrossPlatformDealRadarResponse | null
): RadarIndex {
  const payload = useDealRadarPayload(initial);
  return useMemo(() => {
    try {
      return buildRadarIndex(payload);
    } catch {
      return new Map();
    }
  }, [payload]);
}
