'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  appendItem,
  forEachOwnArrayEntry,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeExternalHttpUrl,
  safeIsArray,
  sanitizeInlineText,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';

/**
 * The temporary Google Places photo bridge on a place page (DOS/Rate#3575).
 *
 * - `cover`: the one photo the server resolved while rendering the page, shown in the hero with
 *   Google's attribution (author, a link to the place on Google Maps, the "Google Maps" mark). When
 *   it fails to load the whole hero falls back to `fallback` (the chain logo or the category icon).
 * - the gallery: the rest of the photos, fetched only when the user opens it, from the same-origin
 *   route that holds the key. Nothing is kept: the photos live in this component's state.
 */

export interface GooglePhotoAttributionView {
  readonly name: string;
  readonly url: string | null;
}

export interface GooglePhotoView {
  readonly uri: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly attributions: readonly GooglePhotoAttributionView[];
}

export interface PlaceGooglePhotosLabels {
  /** The "Photo: {name}" message; `{name}` is replaced by the author's name. */
  readonly photoBy: string;
  readonly viewOnMaps: string;
  readonly source: string;
  readonly more: string;
  readonly hide: string;
  readonly loading: string;
  readonly none: string;
}

export interface PlaceGooglePhotosProps {
  readonly masterId: string;
  readonly alt: string;
  /** Null: no cover (the place has photos of its own), only the gallery button. */
  readonly cover: GooglePhotoView | null;
  readonly mapsUri: string | null;
  readonly showGallery: boolean;
  /** What the hero shows without a Google cover, or when the cover cannot load. */
  readonly children: React.ReactNode;
  readonly labels: PlaceGooglePhotosLabels;
}

export interface ParsedPlaceGooglePhotosPayload {
  readonly photos: readonly GooglePhotoView[];
  readonly mapsUri: string | null;
}

export interface PlaceGooglePhotosFetchParams {
  readonly masterId: string;
  readonly skipCover: boolean;
  readonly fallbackMapsUri: string | null;
  readonly signal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export type PlaceGooglePhotosFetchResult =
  | {
      readonly status: 'ok';
      readonly photos: readonly GooglePhotoView[];
      readonly mapsUri: string | null;
    }
  | {
      readonly status: 'error';
      readonly photos: readonly GooglePhotoView[];
      readonly mapsUri: string | null;
    }
  | {
      readonly status: 'aborted';
    };

export const MAX_GALLERY_PHOTOS = 20;
const MAX_SCANNED_GALLERY_PHOTOS = 64;
export const MAX_PHOTO_ATTRIBUTIONS = 10;
const MAX_SCANNED_PHOTO_ATTRIBUTIONS = 32;
const MAX_ATTRIBUTION_NAME_LENGTH = 120;
const MAX_GALLERY_URL_CODE_POINTS = 2_048;
export const MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES = 256 * 1024;
export const PLACE_GOOGLE_PHOTOS_TIMEOUT_MS = 10_000;
const MAX_PLACE_GOOGLE_PHOTOS_TIMEOUT_MS = 60_000;
const MAX_CONTENT_TYPE_LENGTH = 512;
const MAX_CONTENT_LENGTH_HEADER_LENGTH = 64;
const MAX_INSPECTED_RECORD_KEYS = 256;
const MAX_SYNTHETIC_JSON_DEPTH = 32;
const MAX_SYNTHETIC_JSON_NODES = 8_192;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_JSON_READ = Symbol('aborted_json_read');
const INVALID_JSON_READ = Symbol('invalid_json_read');
const FETCH_ABORTED_OR_TIMED_OUT = Symbol('place_google_photos_aborted');
const TIMEOUT_ABORT_REASON = Symbol('place_google_photos_timeout_abort');

function noop(): void {}

function isSignalAbortedSafe(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

function abortControllerBestEffort(
  controller: AbortController | null | undefined,
  reason?: unknown
): void {
  if (!controller) return;
  try {
    if (reason !== undefined) {
      controller.abort(reason);
    } else {
      controller.abort();
    }
  } catch {
    // Ignore abort errors on custom or already-aborted controllers.
  }
}

function resolvePlaceGooglePhotosTimeoutMs(
  rawTimeoutMs: number | undefined
): number {
  if (
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs >= 1
  ) {
    return Math.min(
      Math.floor(rawTimeoutMs),
      MAX_PLACE_GOOGLE_PHOTOS_TIMEOUT_MS
    );
  }
  return PLACE_GOOGLE_PHOTOS_TIMEOUT_MS;
}

function isReadablePropertyDescriptor(
  desc: PropertyDescriptor | undefined
): desc is PropertyDescriptor {
  if (!desc) return false;
  const hasValue = Object.hasOwn(desc, 'value');
  const hasGetter =
    Object.hasOwn(desc, 'get') && typeof desc.get === 'function';
  return hasValue || hasGetter;
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    if (Object.hasOwn(value, '__proto__')) {
      return false;
    }
    const keys = Reflect.ownKeys(value);
    if (keys.length > MAX_INSPECTED_RECORD_KEYS) {
      return false;
    }
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (key === undefined || key === '__proto__') {
        return false;
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!isReadablePropertyDescriptor(desc)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

type OwnPropReadResult =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false };

function readSafeOwnProp(obj: unknown, key: string): OwnPropReadResult {
  if (
    !isPlainRecord(obj) ||
    typeof key !== 'string' ||
    UNSAFE_OBJECT_KEYS.has(key.toLowerCase())
  ) {
    return { ok: false };
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    return { ok: false };
  }
  if (desc === undefined) {
    return { ok: true, value: undefined };
  }
  const hasValue = Object.hasOwn(desc, 'value');
  const hasGetter =
    Object.hasOwn(desc, 'get') && typeof desc.get === 'function';
  if (!hasValue && !hasGetter) {
    return { ok: false };
  }
  if (hasValue) {
    return { ok: true, value: desc.value };
  }
  try {
    return { ok: true, value: desc.get!.call(obj) };
  } catch {
    return { ok: true, value: undefined };
  }
}

export function isPlaceGooglePhotosJsonContentType(
  response: Pick<Response, 'headers'> | null | undefined
): boolean {
  if (
    response === null ||
    response === undefined ||
    typeof response !== 'object'
  ) {
    return false;
  }
  let raw: unknown;
  try {
    const headers = response.headers;
    if (!headers || typeof headers.get !== 'function') {
      return false;
    }
    raw = headers.get('content-type');
  } catch {
    return false;
  }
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

function isBoundedContentLengthAllowed(
  response: Response,
  maxBytes: number
): boolean {
  let raw: unknown;
  try {
    const headers = response.headers;
    if (headers === null || headers === undefined) return true;
    if (typeof headers.get !== 'function') return false;
    raw = headers.get('content-length');
  } catch {
    return false;
  }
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

function isWithinSyntheticJsonByteLimit(
  root: unknown,
  maxBytes: number
): boolean {
  const encoder = new TextEncoder();
  const ancestors: object[] = [];
  let bytes = 0;
  let nodes = 0;

  const visit = (value: unknown, depth: number): boolean => {
    nodes += 1;
    if (nodes > MAX_SYNTHETIC_JSON_NODES || depth > MAX_SYNTHETIC_JSON_DEPTH) {
      return false;
    }
    if (value === null || value === undefined) {
      bytes += 4;
      return bytes <= maxBytes;
    }
    const kind = typeof value;
    if (kind === 'boolean') {
      bytes += value ? 4 : 5;
      return bytes <= maxBytes;
    }
    if (kind === 'number') {
      bytes += Number.isFinite(value) ? String(value).length : 4;
      return bytes <= maxBytes;
    }
    if (kind === 'string') {
      const str = value as string;
      if (str.length + 2 > maxBytes - bytes) {
        return false;
      }
      bytes += encoder.encode(JSON.stringify(str)).byteLength;
      return bytes <= maxBytes;
    }
    if (kind !== 'object') {
      return false;
    }
    const obj = value as object;
    if (ancestors.includes(obj)) {
      return false;
    }
    ancestors.push(obj);
    try {
      if (safeIsArray(obj)) {
        let len: number;
        try {
          len = obj.length;
        } catch {
          return false;
        }
        if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
          return false;
        }
        bytes += 2 + (len > 1 ? len - 1 : 0);
        if (bytes > maxBytes) {
          return false;
        }
        for (let i = 0; i < len; i += 1) {
          let desc: PropertyDescriptor | undefined;
          try {
            desc = Object.getOwnPropertyDescriptor(obj, i);
          } catch {
            return false;
          }
          if (desc === undefined) {
            bytes += 4;
            if (bytes > maxBytes) return false;
            continue;
          }
          const hasValue = Object.hasOwn(desc, 'value');
          const hasGetter =
            Object.hasOwn(desc, 'get') && typeof desc.get === 'function';
          if (!hasValue && !hasGetter) {
            return false;
          }
          let elem: unknown;
          if (hasValue) {
            elem = desc.value;
          } else {
            try {
              elem = desc.get!.call(obj);
            } catch {
              elem = null;
            }
          }
          if (!visit(elem, depth + 1)) {
            return false;
          }
        }
        return true;
      }

      if (!isStrictPlainRecord(obj)) {
        return false;
      }
      let keys: string[];
      try {
        keys = Object.keys(obj);
      } catch {
        return false;
      }
      bytes += 2 + (keys.length > 1 ? keys.length - 1 : 0);
      if (bytes > maxBytes) {
        return false;
      }
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!;
        if (key === '__proto__') {
          return false;
        }
        if (key.length + 3 > maxBytes - bytes) {
          return false;
        }
        bytes += encoder.encode(JSON.stringify(key)).byteLength + 1;
        if (bytes > maxBytes) {
          return false;
        }
        let desc: PropertyDescriptor | undefined;
        try {
          desc = Object.getOwnPropertyDescriptor(obj, key);
        } catch {
          return false;
        }
        if (!isReadablePropertyDescriptor(desc)) {
          return false;
        }
        let propVal: unknown;
        if (Object.hasOwn(desc, 'value')) {
          propVal = desc.value;
        } else {
          try {
            propVal = desc.get!.call(obj);
          } catch {
            propVal = null;
          }
        }
        if (!visit(propVal, depth + 1)) {
          return false;
        }
      }
      return true;
    } finally {
      ancestors.pop();
    }
  };

  return visit(root, 0);
}

function normalizePositiveFiniteInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

function normalizePhotoAttributions(
  raw: unknown
): readonly GooglePhotoAttributionView[] {
  if (!safeIsArray(raw)) {
    return [];
  }
  const attributions: GooglePhotoAttributionView[] = [];
  forEachOwnArrayEntry(raw, MAX_SCANNED_PHOTO_ATTRIBUTIONS, (entry) => {
    if (attributions.length >= MAX_PHOTO_ATTRIBUTIONS) {
      return false;
    }
    if (!isStrictPlainRecord(entry)) {
      return;
    }
    const nameProp = readSafeOwnProp(entry, 'name');
    const urlProp = readSafeOwnProp(entry, 'url');
    if (!nameProp.ok || !urlProp.ok) {
      return;
    }
    const name = sanitizeInlineText(
      nameProp.value,
      MAX_ATTRIBUTION_NAME_LENGTH,
      true
    );
    if (!name) {
      return;
    }
    const url = safeExternalHttpUrl(urlProp.value);
    appendItem(attributions, { name, url });
  });
  return attributions;
}

/**
 * Validates and normalizes a raw `/api/v1/rate/places/:id/google-photos` JSON
 * payload using prototype-safe own-property reads. Rejects own `__proto__` and
 * write-only accessors on envelope, photo, and attribution records, deduplicates
 * photos by sanitized URI, bounds photo/attribution counts, coerces dimensions
 * to positive finite integers or `null`, and guarantees a dense `attributions`
 * array on every returned photo.
 */
export function parsePlaceGooglePhotosPayload(
  raw: unknown,
  fallbackMapsUri: string | null = null
): ParsedPlaceGooglePhotosPayload {
  const safeFallbackMapsUri = safeExternalHttpUrl(
    fallbackMapsUri,
    MAX_GALLERY_URL_CODE_POINTS
  );

  if (!isStrictPlainRecord(raw)) {
    return { photos: [], mapsUri: safeFallbackMapsUri };
  }

  const mapsUriProp = readSafeOwnProp(raw, 'mapsUri');
  const photosProp = readSafeOwnProp(raw, 'photos');
  if (!mapsUriProp.ok || !photosProp.ok) {
    return { photos: [], mapsUri: safeFallbackMapsUri };
  }

  const validatedMapsUri = safeExternalHttpUrl(
    mapsUriProp.value,
    MAX_GALLERY_URL_CODE_POINTS
  );
  const resolvedMapsUri = validatedMapsUri ?? safeFallbackMapsUri;

  const rawPhotos = photosProp.value;
  if (!safeIsArray(rawPhotos)) {
    return { photos: [], mapsUri: resolvedMapsUri };
  }

  const photos: GooglePhotoView[] = [];
  const seenUris = new Set<string>();
  forEachOwnArrayEntry(rawPhotos, MAX_SCANNED_GALLERY_PHOTOS, (entry) => {
    if (photos.length >= MAX_GALLERY_PHOTOS) {
      return false;
    }
    if (!isStrictPlainRecord(entry)) {
      return;
    }
    const uriProp = readSafeOwnProp(entry, 'uri');
    const widthProp = readSafeOwnProp(entry, 'width');
    const heightProp = readSafeOwnProp(entry, 'height');
    const attributionsProp = readSafeOwnProp(entry, 'attributions');
    if (
      !uriProp.ok ||
      !widthProp.ok ||
      !heightProp.ok ||
      !attributionsProp.ok
    ) {
      return;
    }
    const safeUri = safeExternalHttpUrl(
      uriProp.value,
      MAX_GALLERY_URL_CODE_POINTS
    );
    if (!safeUri || seenUris.has(safeUri)) {
      return;
    }
    seenUris.add(safeUri);
    const width = normalizePositiveFiniteInt(widthProp.value);
    const height = normalizePositiveFiniteInt(heightProp.value);
    const attributions = normalizePhotoAttributions(attributionsProp.value);
    appendItem(photos, {
      uri: safeUri,
      width,
      height,
      attributions,
    });
  });

  return { photos, mapsUri: resolvedMapsUri };
}

async function raceAbortableRead<T>(
  work: () => Promise<T>,
  response: Response,
  signal: AbortSignal | undefined
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  let onAbort: (() => void) | null = null;
  const abortPromise: Promise<typeof ABORTED_JSON_READ> | null = signal
    ? new Promise<typeof ABORTED_JSON_READ>((resolve) => {
        if (isSignalAbortedSafe(signal)) {
          cancelUnreadResponseBody(response);
          resolve(ABORTED_JSON_READ);
          return;
        }
        onAbort = () => {
          cancelUnreadResponseBody(response);
          resolve(ABORTED_JSON_READ);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
        } catch {
          // Ignore non-standard AbortSignal implementations.
        }
        if (isSignalAbortedSafe(signal)) {
          cancelUnreadResponseBody(response);
          resolve(ABORTED_JSON_READ);
        }
      })
    : null;

  try {
    const workPromise = Promise.resolve().then(work);
    if (abortPromise) {
      workPromise.then(noop, noop);
      const raced = await Promise.race([workPromise, abortPromise]);
      if (raced === ABORTED_JSON_READ) {
        return { aborted: true };
      }
      return { aborted: false, value: raced };
    }
    return { aborted: false, value: await workPromise };
  } finally {
    if (signal && onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore teardown failures on synthetic AbortSignal objects.
      }
    }
  }
}

async function readJsonPayloadOrCancel(
  response: Response,
  signal: AbortSignal | undefined,
  shouldAbort: () => boolean
): Promise<unknown> {
  if (shouldAbort() || isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(response);
    return ABORTED_JSON_READ;
  }

  if (
    !isBoundedContentLengthAllowed(
      response,
      MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES
    )
  ) {
    cancelUnreadResponseBody(response);
    return INVALID_JSON_READ;
  }

  try {
    if ((response as { bodyUsed?: unknown }).bodyUsed === true) {
      cancelUnreadResponseBody(response);
      return INVALID_JSON_READ;
    }
  } catch {
    cancelUnreadResponseBody(response);
    return shouldAbort() || isSignalAbortedSafe(signal)
      ? ABORTED_JSON_READ
      : INVALID_JSON_READ;
  }

  let bodyIsNullish = false;
  let hasStreamBody = false;
  try {
    const body = response.body;
    bodyIsNullish = body === null || body === undefined;
    if (!bodyIsNullish) {
      if (typeof body !== 'object') {
        cancelUnreadResponseBody(response);
        return INVALID_JSON_READ;
      }
      if ((body as { locked?: unknown }).locked === true) {
        cancelUnreadResponseBody(response);
        return INVALID_JSON_READ;
      }
      const rawGetReader = (body as { getReader?: unknown }).getReader;
      if (rawGetReader !== undefined && typeof rawGetReader !== 'function') {
        cancelUnreadResponseBody(response);
        return INVALID_JSON_READ;
      }
      hasStreamBody = typeof rawGetReader === 'function';
    }
  } catch {
    cancelUnreadResponseBody(response);
    return shouldAbort() || isSignalAbortedSafe(signal)
      ? ABORTED_JSON_READ
      : INVALID_JSON_READ;
  }

  let textFn: unknown;
  try {
    textFn = (response as { text?: unknown }).text;
  } catch {
    cancelUnreadResponseBody(response);
    return shouldAbort() || isSignalAbortedSafe(signal)
      ? ABORTED_JSON_READ
      : INVALID_JSON_READ;
  }
  const hasTextMethod = typeof textFn === 'function';

  if (hasStreamBody || (bodyIsNullish && hasTextMethod)) {
    try {
      const bounded = await readBoundedJsonResponse(
        response,
        MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES,
        signal
      );
      if (!bounded.ok) {
        cancelUnreadResponseBody(response);
        return bounded.aborted || shouldAbort() || isSignalAbortedSafe(signal)
          ? ABORTED_JSON_READ
          : INVALID_JSON_READ;
      }
      if (shouldAbort() || isSignalAbortedSafe(signal)) {
        cancelUnreadResponseBody(response);
        return ABORTED_JSON_READ;
      }
      return bounded.value;
    } catch {
      cancelUnreadResponseBody(response);
      return shouldAbort() || isSignalAbortedSafe(signal)
        ? ABORTED_JSON_READ
        : INVALID_JSON_READ;
    }
  }

  if (hasTextMethod) {
    try {
      const raced = await raceAbortableRead(
        () => (textFn as (this: Response) => Promise<unknown>).call(response),
        response,
        signal
      );
      if (raced.aborted || shouldAbort() || isSignalAbortedSafe(signal)) {
        cancelUnreadResponseBody(response);
        return ABORTED_JSON_READ;
      }
      if (typeof raced.value !== 'string') {
        cancelUnreadResponseBody(response);
        return INVALID_JSON_READ;
      }
      if (
        raced.value.length > MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES ||
        new TextEncoder().encode(raced.value).byteLength >
          MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES
      ) {
        cancelUnreadResponseBody(response);
        return INVALID_JSON_READ;
      }
      return JSON.parse(raced.value) as unknown;
    } catch {
      cancelUnreadResponseBody(response);
      return shouldAbort() || isSignalAbortedSafe(signal)
        ? ABORTED_JSON_READ
        : INVALID_JSON_READ;
    }
  }

  let jsonFn: unknown;
  try {
    jsonFn = (response as { json?: unknown }).json;
  } catch {
    cancelUnreadResponseBody(response);
    return shouldAbort() || isSignalAbortedSafe(signal)
      ? ABORTED_JSON_READ
      : INVALID_JSON_READ;
  }
  if (typeof jsonFn !== 'function') {
    cancelUnreadResponseBody(response);
    return INVALID_JSON_READ;
  }

  try {
    const raced = await raceAbortableRead(
      () => (jsonFn as (this: Response) => Promise<unknown>).call(response),
      response,
      signal
    );
    if (raced.aborted || shouldAbort() || isSignalAbortedSafe(signal)) {
      cancelUnreadResponseBody(response);
      return ABORTED_JSON_READ;
    }
    if (
      !isWithinSyntheticJsonByteLimit(
        raced.value,
        MAX_PLACE_GOOGLE_PHOTOS_RESPONSE_BYTES
      )
    ) {
      cancelUnreadResponseBody(response);
      return INVALID_JSON_READ;
    }
    return raced.value;
  } catch {
    cancelUnreadResponseBody(response);
    return shouldAbort() || isSignalAbortedSafe(signal)
      ? ABORTED_JSON_READ
      : INVALID_JSON_READ;
  }
}

/**
 * Fetches and validates the on-demand Google Photos gallery for a place.
 * Wires a linked per-request timeout `AbortController`, enforces bounded UTF-8
 * JSON reading, rejects non-2xx, 204/205, non-JSON, and malformed envelopes
 * while cancelling unread response bodies and cleanly separating genuine caller
 * aborts from internal timeouts and unsolicited `AbortError`s.
 */
export async function fetchPlaceGooglePhotosGallery(
  params: PlaceGooglePhotosFetchParams
): Promise<PlaceGooglePhotosFetchResult> {
  const safeFallbackMapsUri = safeExternalHttpUrl(
    params.fallbackMapsUri,
    MAX_GALLERY_URL_CODE_POINTS
  );
  const errorFallback: PlaceGooglePhotosFetchResult = {
    status: 'error',
    photos: [],
    mapsUri: safeFallbackMapsUri,
  };

  const isCallerAbortedOrStale = (): boolean => {
    if (isSignalAbortedSafe(params.signal)) return true;
    if (typeof params.isStale === 'function') {
      try {
        if (params.isStale()) return true;
      } catch {
        return true;
      }
    }
    return false;
  };

  if (isCallerAbortedOrStale()) {
    return { status: 'aborted' };
  }

  const requestController = new AbortController();
  let timedOut = false;
  let cleanedUp = false;
  let fetchRaceAborted = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let onCallerAbort: (() => void) | null = null;

  let resolveRace!: (value: typeof FETCH_ABORTED_OR_TIMED_OUT) => void;
  const racePromise = new Promise<typeof FETCH_ABORTED_OR_TIMED_OUT>(
    (resolve) => {
      resolveRace = resolve;
    }
  );

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (params.signal && onCallerAbort) {
      try {
        params.signal.removeEventListener('abort', onCallerAbort);
      } catch {
        // Ignore teardown failures on synthetic AbortSignal objects.
      }
      onCallerAbort = null;
    }
  };

  if (params.signal) {
    onCallerAbort = () => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      abortControllerBestEffort(requestController);
      resolveRace(FETCH_ABORTED_OR_TIMED_OUT);
    };
    try {
      params.signal.addEventListener('abort', onCallerAbort, { once: true });
    } catch {
      // Ignore non-standard AbortSignal implementations.
    }
    if (isCallerAbortedOrStale()) {
      abortControllerBestEffort(requestController);
      cleanup();
      return { status: 'aborted' };
    }
  }

  const resolvedTimeoutMs = resolvePlaceGooglePhotosTimeoutMs(params.timeoutMs);
  timerId = setTimeout(() => {
    timerId = null;
    if (cleanedUp) {
      return;
    }
    if (!isCallerAbortedOrStale()) {
      timedOut = true;
      abortControllerBestEffort(requestController, TIMEOUT_ABORT_REASON);
    } else {
      abortControllerBestEffort(requestController);
    }
    resolveRace(FETCH_ABORTED_OR_TIMED_OUT);
  }, resolvedTimeoutMs);

  try {
    const fetchFn = params.fetchImpl ?? fetch;
    const url = `/api/v1/rate/places/${encodeURIComponent(params.masterId)}/google-photos?skip=${params.skipCover ? 1 : 0}`;

    let response: Response;
    try {
      const fetchPromise = Promise.resolve().then(() =>
        fetchFn(url, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          redirect: 'error',
          signal: requestController.signal,
        })
      );
      fetchPromise.then((lateRes) => {
        if (fetchRaceAborted || timedOut || isCallerAbortedOrStale()) {
          cancelUnreadResponseBody(lateRes);
        }
      }, noop);
      const raced = await Promise.race([fetchPromise, racePromise]);
      if (raced === FETCH_ABORTED_OR_TIMED_OUT) {
        fetchRaceAborted = true;
        return isCallerAbortedOrStale() ? { status: 'aborted' } : errorFallback;
      }
      response = raced;
    } catch {
      return isCallerAbortedOrStale() ? { status: 'aborted' } : errorFallback;
    }

    if (isCallerAbortedOrStale()) {
      cancelUnreadResponseBody(response);
      return { status: 'aborted' };
    }
    if (timedOut) {
      cancelUnreadResponseBody(response);
      return errorFallback;
    }

    if (response === null || typeof response !== 'object') {
      return errorFallback;
    }

    let isOk = false;
    let statusCode: unknown = 0;
    let responseType: unknown;
    try {
      Object.getPrototypeOf(response);
      isOk = response.ok === true;
      statusCode = response.status;
      responseType = (response as { type?: unknown }).type;
    } catch {
      cancelUnreadResponseBody(response);
      return errorFallback;
    }

    if (
      responseType !== undefined &&
      (typeof responseType !== 'string' ||
        (responseType !== 'basic' &&
          responseType !== 'cors' &&
          responseType !== 'default'))
    ) {
      cancelUnreadResponseBody(response);
      return errorFallback;
    }

    if (
      !isOk ||
      typeof statusCode !== 'number' ||
      Object.is(statusCode, -0) ||
      !Number.isInteger(statusCode) ||
      statusCode < 200 ||
      statusCode >= 300 ||
      statusCode === 204 ||
      statusCode === 205 ||
      !isPlaceGooglePhotosJsonContentType(response)
    ) {
      cancelUnreadResponseBody(response);
      return errorFallback;
    }

    const rawBody = await readJsonPayloadOrCancel(
      response,
      requestController.signal,
      isCallerAbortedOrStale
    );
    if (isCallerAbortedOrStale()) {
      return { status: 'aborted' };
    }
    if (timedOut) {
      return errorFallback;
    }
    if (rawBody === ABORTED_JSON_READ) {
      return errorFallback;
    }
    if (rawBody === INVALID_JSON_READ || !isStrictPlainRecord(rawBody)) {
      return errorFallback;
    }

    const mapsUriProp = readSafeOwnProp(rawBody, 'mapsUri');
    const photosProp = readSafeOwnProp(rawBody, 'photos');
    if (!mapsUriProp.ok || !photosProp.ok || !safeIsArray(photosProp.value)) {
      return errorFallback;
    }

    const parsed = parsePlaceGooglePhotosPayload(rawBody, safeFallbackMapsUri);
    return {
      status: 'ok',
      photos: parsed.photos,
      mapsUri: parsed.mapsUri,
    };
  } finally {
    cleanup();
  }
}

export const loadPlaceGooglePhotosGallery = fetchPlaceGooglePhotosGallery;

function Attribution({
  photo,
  mapsUri,
  labels,
}: {
  readonly photo: GooglePhotoView;
  readonly mapsUri: string | null;
  readonly labels: PlaceGooglePhotosLabels;
}) {
  // "Photo: {name}": the text around the placeholder, with every author in between as a link.
  const marker = labels.photoBy.indexOf('{name}');
  const before =
    marker === -1 ? labels.photoBy : labels.photoBy.slice(0, marker);
  const after =
    marker === -1 ? '' : labels.photoBy.slice(marker + '{name}'.length);
  const authors = safeIsArray(photo.attributions) ? photo.attributions : [];
  const safeMapsUri = safeExternalHttpUrl(mapsUri);
  return (
    <p className="mt-[6px]! mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
      {authors.length > 0 && (
        <>
          {before}
          {authors.map((author, i) => {
            const safeAuthorUrl = safeExternalHttpUrl(author.url);
            return (
              <React.Fragment key={`${author.name}-${i}`}>
                {i > 0 && ', '}
                {safeAuthorUrl ? (
                  <a
                    href={safeAuthorUrl}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    data-slot="link"
                    className="text-fg-secondary underline hover:text-fg-primary"
                  >
                    {author.name}
                  </a>
                ) : (
                  <span>{author.name}</span>
                )}
              </React.Fragment>
            );
          })}
          {after}
          {' · '}
        </>
      )}
      {safeMapsUri ? (
        <a
          href={safeMapsUri}
          target="_blank"
          rel="noopener noreferrer nofollow"
          data-slot="link"
          aria-label={labels.viewOnMaps}
          className="text-fg-secondary underline hover:text-fg-primary"
        >
          {labels.source}
        </a>
      ) : (
        <span>{labels.source}</span>
      )}
    </p>
  );
}

function GooglePhotoImage({
  photo,
  alt,
  priority,
  onFailed,
  className,
}: {
  readonly photo: GooglePhotoView;
  readonly alt: string;
  readonly priority?: boolean;
  readonly onFailed: () => void;
  readonly className?: string;
}) {
  const ref = useRef<HTMLImageElement>(null);
  // A server-rendered <img> can fail before React attaches onError: check once mounted.
  useEffect(() => {
    const img = ref.current;
    if (img && img.complete && img.naturalWidth === 0) onFailed();
  }, [onFailed]);
  return (
    <img
      ref={ref}
      src={photo.uri}
      alt={alt}
      width={photo.width ?? undefined}
      height={photo.height ?? undefined}
      loading={priority ? 'eager' : 'lazy'}
      fetchPriority={priority ? 'high' : undefined}
      decoding="async"
      referrerPolicy="no-referrer"
      onError={onFailed}
      className={className}
    />
  );
}

type GalleryState =
  | { readonly status: 'closed' }
  | { readonly status: 'loading' }
  | {
      readonly status: 'open';
      readonly photos: readonly GooglePhotoView[];
      readonly mapsUri: string | null;
    };

export default function PlaceGooglePhotos({
  masterId,
  alt,
  cover,
  mapsUri,
  showGallery,
  children,
  labels,
}: PlaceGooglePhotosProps) {
  const [coverFailed, setCoverFailed] = useState(false);
  const [gallery, setGallery] = useState<GalleryState>({ status: 'closed' });
  const [failedUris, setFailedUris] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const prevMasterIdRef = useRef(masterId);

  useEffect(() => {
    mountedRef.current = true;
    if (prevMasterIdRef.current !== masterId) {
      prevMasterIdRef.current = masterId;
      setCoverFailed(false);
      setGallery({ status: 'closed' });
      setFailedUris(new Set());
    }
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      inFlightRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [masterId]);

  const safeCoverUri = cover ? safeExternalHttpUrl(cover.uri, 2_048) : null;
  const showCover = cover !== null && safeCoverUri !== null && !coverFailed;

  const closeGallery = () => {
    requestSeqRef.current += 1;
    inFlightRef.current = false;
    abortRef.current?.abort();
    abortRef.current = null;
    setGallery({ status: 'closed' });
  };

  const openGallery = async () => {
    if (inFlightRef.current) {
      return;
    }
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    inFlightRef.current = true;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setGallery({ status: 'loading' });

    const isStale = () =>
      !mountedRef.current ||
      requestSeqRef.current !== seq ||
      controller.signal.aborted;

    try {
      const result = await fetchPlaceGooglePhotosGallery({
        masterId,
        skipCover: showCover,
        fallbackMapsUri: mapsUri,
        signal: controller.signal,
        isStale,
      });

      if (result.status === 'aborted' || isStale()) {
        return;
      }

      setGallery({
        status: 'open',
        photos: result.photos,
        mapsUri: result.mapsUri,
      });
    } catch {
      if (isStale()) {
        return;
      }
      setGallery({
        status: 'open',
        photos: [],
        mapsUri: safeExternalHttpUrl(mapsUri, MAX_GALLERY_URL_CODE_POINTS),
      });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (requestSeqRef.current === seq) {
        inFlightRef.current = false;
      }
    }
  };

  const visiblePhotos =
    gallery.status === 'open'
      ? gallery.photos.flatMap((p) => {
          if (!p || typeof p !== 'object') return [];
          const safeUri = safeExternalHttpUrl(p.uri, 2_048);
          if (!safeUri || failedUris.has(safeUri)) return [];
          return [{ ...p, uri: safeUri }];
        })
      : [];

  return (
    <div className="min-w-0">
      {showCover && cover && safeCoverUri ? (
        <>
          <div className="rate-pdv-media is-cover relative flex flex-none items-center justify-center overflow-hidden md:flex-1">
            <GooglePhotoImage
              photo={{ ...cover, uri: safeCoverUri }}
              alt={alt}
              priority
              onFailed={() => setCoverFailed(true)}
              className="h-full w-full object-cover"
            />
          </div>
          <Attribution photo={cover} mapsUri={mapsUri} labels={labels} />
        </>
      ) : (
        children
      )}
      {showGallery && (
        <div className="mt-[8px]">
          {gallery.status === 'closed' && (
            <button
              type="button"
              onClick={() => void openGallery()}
              className="cursor-pointer border-none bg-[transparent] p-[0px] text-[13px] text-fg-secondary underline hover:text-fg-primary"
            >
              {labels.more}
            </button>
          )}
          {gallery.status === 'loading' && (
            <div>
              <p
                role="status"
                className="m-[0px] text-[13px] text-fg-secondary"
              >
                {labels.loading}
              </p>
              <button
                type="button"
                onClick={closeGallery}
                className="mt-[6px] cursor-pointer border-none bg-[transparent] p-[0px] text-[13px] text-fg-secondary underline hover:text-fg-primary"
              >
                {labels.hide}
              </button>
            </div>
          )}
          {gallery.status === 'open' && (
            <div>
              {visiblePhotos.length === 0 ? (
                <p
                  role="status"
                  className="m-[0px] text-[13px] text-fg-secondary"
                >
                  {labels.none}
                </p>
              ) : (
                <ul className="m-[0px] grid list-none grid-cols-2 gap-[8px] p-[0px]">
                  {visiblePhotos.map((photo) => (
                    <li key={photo.uri} className="min-w-0">
                      <GooglePhotoImage
                        photo={photo}
                        alt={alt}
                        onFailed={() =>
                          setFailedUris((prev) => new Set(prev).add(photo.uri))
                        }
                        className="h-auto w-full rounded-[8px]"
                      />
                      <Attribution
                        photo={photo}
                        mapsUri={gallery.mapsUri}
                        labels={labels}
                      />
                    </li>
                  ))}
                </ul>
              )}
              <button
                type="button"
                onClick={closeGallery}
                className="mt-[6px] cursor-pointer border-none bg-[transparent] p-[0px] text-[13px] text-fg-secondary underline hover:text-fg-primary"
              >
                {labels.hide}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
