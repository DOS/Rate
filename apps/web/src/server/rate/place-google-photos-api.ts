/**
 * The gallery endpoint of the Google photo bridge (DOS/Rate#3575): the photos after the cover, loaded
 * only when a user opens the gallery on a place page. The client sends a place's master id, never a
 * Google place id: the server reads the place id, decides whether the bridge applies to this place
 * (fewer than three own photos) and calls Google, so the route cannot be used to spend the key on
 * any other place. Nothing from Google is stored, and the answer is not cacheable, because a
 * `photoUri` is short lived.
 */
import './server-only';
import { NextResponse } from 'next/server';
import {
  appendItem,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  safeIsError,
  sanitizeInlineText,
  sanitizeLoneSurrogates,
  setOwnProperty,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import { createLogger } from '@/lib/logger';
import {
  countStoredPlacePhotos,
  googleMapsPlaceUrl,
  planGoogleBridgeForCounts,
} from '@/lib/place-photo-bridge';
import {
  getPlacePhotosSummaryResult,
  getRateClient,
  type PlacePhotosSummaryResult,
} from '@/lib/rate-api';
import {
  BoundedSlidingWindowRateLimiter,
  buildRateLimitHeaders,
  extractClientRateLimitKey,
  type RateLimitCheckResult,
} from './api-handler';
import {
  GALLERY_PHOTO_COUNT,
  googlePlacesPhotos,
  type GooglePlacePhotoSet,
} from './google-places-photos';

export { GALLERY_PHOTO_COUNT };
import { getPlaceGooglePlaceId } from './place-google-id';

const log = createLogger('place-google-photos-api');
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSTGREST_STATUS_STR_RE = /^(?:0|[1-5]\d{2})$/;
const HTTP_ORIGIN_PREFIX_RE = /^https?:\/\//i;
const MAX_STORED_IMAGES = 1_000;
const MAX_REQUEST_URL_LENGTH = 8_192;
const MAX_QUERY_PARAMS = 64;
const MAX_PROTO_DEPTH = 32;
const MAX_GALLERY_PHOTOS = 16;
const MAX_PHOTO_ATTRIBUTIONS = 16;
const MAX_MAPS_URI_LENGTH = 2_048;
const MAX_ATTRIBUTION_NAME_LENGTH = 256;
const GOOGLE_GALLERY_MAX_REQUESTS = 12;
const GOOGLE_GALLERY_WINDOW_SECONDS = 60;

function buildNullProtoHeaders(
  entries: Record<string, string>
): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  const keys = Object.keys(entries);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!key) continue;
    const val = entries[key];
    if (typeof val === 'string') {
      setOwnProperty(out, key, val);
    }
  }
  return out;
}

const NO_STORE_HEADERS: Readonly<Record<string, string>> = Object.freeze(
  buildNullProtoHeaders({
    'Cache-Control': 'private, no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
  })
);

function buildNoStoreHeaders(): Record<string, string> {
  return buildNullProtoHeaders(NO_STORE_HEADERS);
}

function buildNullProtoResponseInit(
  status: number,
  headers: Record<string, string>
): ResponseInit {
  const init = Object.create(null) as Record<string, unknown>;
  setOwnProperty(init, 'status', status);
  setOwnProperty(init, 'headers', headers);
  return init as ResponseInit;
}

function buildNullProtoErrorBody(
  error: string,
  code?: string
): Record<string, unknown> {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'ok', false);
  if (code !== undefined) {
    setOwnProperty(body, 'code', sanitizeLoneSurrogates(code));
  }
  setOwnProperty(body, 'error', sanitizeLoneSurrogates(error));
  return body;
}

function buildNotFoundResponse(): NextResponse {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'error', 'Not found');
  return NextResponse.json(
    body,
    buildNullProtoResponseInit(404, buildNoStoreHeaders())
  );
}

function buildInvalidQueryResponse(): NextResponse {
  return NextResponse.json(
    buildNullProtoErrorBody('Invalid request URL', 'INVALID_QUERY'),
    buildNullProtoResponseInit(400, buildNoStoreHeaders())
  );
}

function buildGalleryResponse(
  photos: unknown[],
  mapsUri: string | null
): NextResponse {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'photos', photos);
  setOwnProperty(body, 'mapsUri', mapsUri);
  return NextResponse.json(
    body,
    buildNullProtoResponseInit(200, buildNoStoreHeaders())
  );
}

function buildGalleryRateLimitResponse(rateLimit?: {
  readonly limit?: number;
  readonly resetSeconds?: number;
}): NextResponse {
  const safeLimit =
    typeof rateLimit?.limit === 'number' &&
    Number.isFinite(rateLimit.limit) &&
    rateLimit.limit >= 1
      ? Math.min(100_000, Math.trunc(rateLimit.limit))
      : GOOGLE_GALLERY_MAX_REQUESTS;
  const effectiveResetSeconds =
    typeof rateLimit?.resetSeconds === 'number' &&
    Number.isFinite(rateLimit.resetSeconds) &&
    rateLimit.resetSeconds >= 1
      ? Math.min(86_400, Math.trunc(rateLimit.resetSeconds))
      : GOOGLE_GALLERY_WINDOW_SECONDS;
  const rlHeaders = buildRateLimitHeaders({
    limit: safeLimit,
    remaining: 0,
    resetSeconds: effectiveResetSeconds,
  });

  const headers = buildNoStoreHeaders();
  setOwnProperty(headers, 'RateLimit-Limit', rlHeaders['RateLimit-Limit']);
  setOwnProperty(
    headers,
    'RateLimit-Remaining',
    rlHeaders['RateLimit-Remaining']
  );
  setOwnProperty(headers, 'RateLimit-Reset', rlHeaders['RateLimit-Reset']);
  setOwnProperty(
    headers,
    'RateLimit-Policy',
    `${safeLimit};w=${GOOGLE_GALLERY_WINDOW_SECONDS}`
  );
  setOwnProperty(headers, 'Retry-After', String(effectiveResetSeconds));
  setOwnProperty(
    headers,
    'Access-Control-Expose-Headers',
    'Retry-After, RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, RateLimit-Policy'
  );

  return NextResponse.json(
    buildNullProtoErrorBody(
      'Rate limit exceeded. Maximum 12 gallery opens per minute.',
      'RATE_LIMIT_EXCEEDED'
    ),
    buildNullProtoResponseInit(429, headers)
  );
}

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  let cur: object | null = obj;
  let depth = 0;
  while (cur !== null && cur !== Object.prototype && depth < MAX_PROTO_DEPTH) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
    depth += 1;
  }
  return false;
}

function isMalformedRawUrl(rawUrl: string): boolean {
  if (
    rawUrl.length === 0 ||
    rawUrl.length > MAX_REQUEST_URL_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(rawUrl) ||
    HAS_LONE_SURROGATE_RE.test(rawUrl)
  ) {
    return true;
  }
  const trimmed = rawUrl.trim();
  return (
    trimmed.length === 0 ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    rawUrl.startsWith('\\') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/\\') ||
    trimmed.startsWith('\\')
  );
}

function parseBoundedUrl(rawUrl: string): URL | null {
  if (isMalformedRawUrl(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  const isRelative = trimmed.startsWith('/');
  if (!isRelative && !HTTP_ORIGIN_PREFIX_RE.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = isRelative
      ? new URL(trimmed, 'https://rate.vn')
      : new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    (isRelative && parsed.origin !== 'https://rate.vn')
  ) {
    return null;
  }
  return parsed;
}

function copyBoundedSearchParams(
  rawParams: unknown
):
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' }
  | { readonly kind: 'unreadable' } {
  if (
    rawParams === null ||
    typeof rawParams !== 'object' ||
    safeIsArray(rawParams)
  ) {
    return { kind: 'unreadable' };
  }
  let hasEntries = false;
  try {
    hasEntries = hasNonObjectProtoProp(rawParams, 'entries');
  } catch {
    return { kind: 'unreadable' };
  }
  if (!hasEntries) {
    return { kind: 'unreadable' };
  }
  let entriesFn: unknown;
  try {
    entriesFn = (rawParams as { entries?: unknown }).entries;
  } catch {
    return { kind: 'unreadable' };
  }
  if (typeof entriesFn !== 'function') {
    return { kind: 'unreadable' };
  }

  const clean = new URLSearchParams();
  let count = 0;
  let totalChars = 0;
  try {
    const iterator = (entriesFn as (this: unknown) => Iterable<unknown>).call(
      rawParams
    );
    if (
      iterator === null ||
      iterator === undefined ||
      typeof (iterator as { [Symbol.iterator]?: unknown })[Symbol.iterator] !==
        'function'
    ) {
      return { kind: 'unreadable' };
    }
    for (const entry of iterator) {
      count += 1;
      if (count > MAX_QUERY_PARAMS) {
        return { kind: 'invalid_url' };
      }
      if (
        !safeIsArray(entry) ||
        entry.length < 2 ||
        !Object.hasOwn(entry, 0) ||
        !Object.hasOwn(entry, 1)
      ) {
        return { kind: 'unreadable' };
      }
      const rawKey = entry[0];
      const rawVal = entry[1];
      if (typeof rawKey !== 'string' || typeof rawVal !== 'string') {
        return { kind: 'invalid_url' };
      }
      if (
        HAS_CONTROL_CHAR_RE.test(rawKey) ||
        HAS_CONTROL_CHAR_RE.test(rawVal) ||
        HAS_LONE_SURROGATE_RE.test(rawKey) ||
        HAS_LONE_SURROGATE_RE.test(rawVal)
      ) {
        return { kind: 'invalid_url' };
      }
      totalChars += rawKey.length + rawVal.length + 2;
      if (totalChars > MAX_REQUEST_URL_LENGTH) {
        return { kind: 'invalid_url' };
      }
      if (!rawKey || UNSAFE_OBJECT_KEYS.has(rawKey.toLowerCase())) continue;
      URLSearchParams.prototype.append.call(clean, rawKey, rawVal);
    }
  } catch {
    return { kind: 'unreadable' };
  }
  return { kind: 'ok', params: clean };
}

type SearchParamsResult =
  | { readonly kind: 'ok'; readonly params: URLSearchParams }
  | { readonly kind: 'invalid_url' };

function safeGetSearchParams(request: unknown): SearchParamsResult {
  if (
    request === undefined ||
    request === null ||
    typeof request !== 'object' ||
    safeIsArray(request)
  ) {
    return { kind: 'invalid_url' };
  }

  try {
    const hasNextUrl = hasNonObjectProtoProp(request, 'nextUrl');
    let nextUrlParams: URLSearchParams | null = null;
    let validatedHref: string | null = null;

    if (hasNextUrl) {
      const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
      if (nextUrl !== undefined) {
        if (
          nextUrl === null ||
          typeof nextUrl !== 'object' ||
          safeIsArray(nextUrl)
        ) {
          return { kind: 'invalid_url' };
        }
        let parsedHrefParams: URLSearchParams | null = null;
        try {
          if (hasNonObjectProtoProp(nextUrl, 'href')) {
            const href = (nextUrl as { href?: unknown }).href;
            if (href !== undefined) {
              if (typeof href !== 'string') {
                return { kind: 'invalid_url' };
              }
              const parsedHref = parseBoundedUrl(href);
              if (parsedHref === null) {
                return { kind: 'invalid_url' };
              }
              const copiedHref = copyBoundedSearchParams(
                parsedHref.searchParams
              );
              if (copiedHref.kind !== 'ok') {
                return { kind: 'invalid_url' };
              }
              validatedHref = href;
              parsedHrefParams = copiedHref.params;
            }
          }
        } catch {
          // Continue to searchParams or request.url fallback if nextUrl.href throws.
        }
        try {
          if (hasNonObjectProtoProp(nextUrl, 'searchParams')) {
            const rawSp = (nextUrl as { searchParams?: unknown }).searchParams;
            if (rawSp !== undefined) {
              const copied = copyBoundedSearchParams(rawSp);
              if (copied.kind === 'invalid_url') {
                return copied;
              }
              if (copied.kind === 'ok') {
                nextUrlParams = copied.params;
              }
            }
          }
        } catch {
          // Fall back to parsedHrefParams or request.url below.
        }
        if (nextUrlParams === null && parsedHrefParams !== null) {
          nextUrlParams = parsedHrefParams;
        }
      }
    }

    if (hasNonObjectProtoProp(request, 'url')) {
      const rawUrl = (request as { url?: unknown }).url;
      if (rawUrl !== undefined) {
        if (typeof rawUrl !== 'string') {
          return { kind: 'invalid_url' };
        }
        if (validatedHref !== null && rawUrl === validatedHref) {
          return {
            kind: 'ok',
            params: nextUrlParams ?? new URLSearchParams(),
          };
        }
        const parsed = parseBoundedUrl(rawUrl);
        if (!parsed) {
          return { kind: 'invalid_url' };
        }
        const copied = copyBoundedSearchParams(parsed.searchParams);
        if (copied.kind !== 'ok') {
          return { kind: 'invalid_url' };
        }
        return nextUrlParams !== null
          ? { kind: 'ok', params: nextUrlParams }
          : copied;
      }
    }

    if (nextUrlParams !== null) {
      return { kind: 'ok', params: nextUrlParams };
    }

    return { kind: 'invalid_url' };
  } catch (err) {
    log.warn('gallery request url parse failed', {
      message: sanitizeErrorMessage(err),
    });
    return { kind: 'invalid_url' };
  }
}

function safeRequestHeaders(request: unknown): Headers {
  if (request === null || typeof request !== 'object' || safeIsArray(request)) {
    throw new TypeError('Invalid request object');
  }
  if (!hasNonObjectProtoProp(request, 'headers')) {
    return new Headers();
  }
  const headers = (request as { headers?: unknown }).headers;
  if (
    headers !== null &&
    typeof headers === 'object' &&
    !safeIsArray(headers) &&
    hasNonObjectProtoProp(headers, 'get') &&
    typeof (headers as { get?: unknown }).get === 'function'
  ) {
    return headers as Headers;
  }
  return new Headers();
}

type SafeOwnPropRead =
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false };

function safeIsAccessiblePlainRecord(
  value: unknown
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    if (Object.hasOwn(value, '__proto__')) {
      return false;
    }
    Reflect.ownKeys(value);
    return true;
  } catch {
    return false;
  }
}

function safeReadOwnProp(
  obj: Record<string, unknown>,
  key: string
): SafeOwnPropRead {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? obj[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parsePostgrestStatus(raw: unknown): {
  readonly ok: boolean;
  readonly status: number | null;
} {
  if (raw === undefined) {
    return { ok: true, status: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || Object.is(raw, -0)) {
      return { ok: false, status: null };
    }
    if (raw === 0) {
      return { ok: true, status: 0 };
    }
    if (!Number.isInteger(raw) || raw < 100 || raw >= 600) {
      return { ok: false, status: null };
    }
    return { ok: true, status: raw };
  }
  if (typeof raw === 'string') {
    if (
      raw.length === 0 ||
      raw.length > 16 ||
      HAS_CONTROL_CHAR_RE.test(raw) ||
      HAS_LONE_SURROGATE_RE.test(raw)
    ) {
      return { ok: false, status: null };
    }
    const trimmed = raw.trim();
    if (!POSTGREST_STATUS_STR_RE.test(trimmed)) {
      return { ok: false, status: null };
    }
    return { ok: true, status: Number(trimmed) };
  }
  return { ok: false, status: null };
}

function isValidPostgrestDataStatus(status: number | null): boolean {
  if (status === null) return true;
  return status >= 200 && status <= 299 && status !== 204 && status !== 205;
}

function sanitizeErrorMessage(raw: unknown): string {
  if (typeof raw === 'string') {
    return sanitizeInlineText(raw, 200, true) || 'unknown';
  }
  if (safeIsError(raw)) {
    try {
      return sanitizeInlineText(raw.message, 200, true) || 'unknown';
    } catch {
      return 'unknown';
    }
  }
  if (safeIsAccessiblePlainRecord(raw)) {
    const msgProp = safeReadOwnProp(raw, 'message');
    if (msgProp.ok && msgProp.present && typeof msgProp.value === 'string') {
      return sanitizeInlineText(msgProp.value, 200, true) || 'unknown';
    }
  }
  return 'unknown';
}

function readSafeStoredImages(
  row: Record<string, unknown>
): readonly unknown[] {
  const imagesProp = safeReadOwnProp(row, 'images');
  if (!imagesProp.ok) {
    throw new Error('gallery place images property unreadable');
  }
  if (
    !imagesProp.present ||
    imagesProp.value === null ||
    imagesProp.value === undefined
  ) {
    return [];
  }
  if (!safeIsArray(imagesProp.value)) {
    throw new Error('gallery place images must be an array');
  }
  const rawImages = imagesProp.value;
  let len: number;
  try {
    len = rawImages.length;
  } catch {
    throw new Error('gallery place images length unreadable');
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error('gallery place images length invalid');
  }
  const boundedLen = Math.min(len, MAX_STORED_IMAGES);
  const safeImages: unknown[] = [];
  for (let i = 0; i < boundedLen; i += 1) {
    const key = String(i);
    try {
      if (Object.hasOwn(rawImages, key)) {
        appendItem(safeImages, rawImages[i]);
      }
    } catch {
      throw new Error('gallery place images entry unreadable');
    }
  }
  return safeImages;
}

function readSafeStoredMetadata(row: Record<string, unknown>): unknown {
  const metadataProp = safeReadOwnProp(row, 'metadata');
  if (!metadataProp.ok) {
    throw new Error('gallery place metadata property unreadable');
  }
  if (
    !metadataProp.present ||
    metadataProp.value === null ||
    metadataProp.value === undefined
  ) {
    return undefined;
  }
  if (!safeIsAccessiblePlainRecord(metadataProp.value)) {
    throw new Error('gallery place metadata must be a plain record');
  }
  const imageSourceProp = safeReadOwnProp(metadataProp.value, 'image_source');
  if (!imageSourceProp.ok) {
    throw new Error('gallery place metadata image_source unreadable');
  }
  if (
    !imageSourceProp.present ||
    imageSourceProp.value === null ||
    imageSourceProp.value === undefined
  ) {
    return undefined;
  }
  if (!safeIsAccessiblePlainRecord(imageSourceProp.value)) {
    return undefined;
  }
  const kindProp = safeReadOwnProp(imageSourceProp.value, 'kind');
  const urlProp = safeReadOwnProp(imageSourceProp.value, 'url');
  if (!kindProp.ok || !urlProp.ok) {
    throw new Error('gallery place metadata image_source fields unreadable');
  }
  const cleanSource = Object.create(null) as Record<string, unknown>;
  if (kindProp.present) {
    setOwnProperty(cleanSource, 'kind', kindProp.value);
  }
  if (urlProp.present) {
    setOwnProperty(cleanSource, 'url', urlProp.value);
  }
  const cleanMeta = Object.create(null) as Record<string, unknown>;
  setOwnProperty(cleanMeta, 'image_source', cleanSource);
  return cleanMeta;
}

function parseApprovedPhotoCount(rawResult: unknown): number {
  if (!safeIsAccessiblePlainRecord(rawResult)) {
    throw new Error('gallery place photos summary returned malformed result');
  }
  const degradedProp = safeReadOwnProp(rawResult, 'degraded');
  const summaryProp = safeReadOwnProp(rawResult, 'summary');
  if (
    !degradedProp.ok ||
    !summaryProp.ok ||
    !degradedProp.present ||
    typeof degradedProp.value !== 'boolean'
  ) {
    throw new Error('gallery place photos summary missing degraded flag');
  }
  if (degradedProp.value) {
    throw new Error('gallery place photos summary degraded');
  }
  if (!summaryProp.present || !safeIsAccessiblePlainRecord(summaryProp.value)) {
    throw new Error('gallery place photos summary missing summary record');
  }
  const countProp = safeReadOwnProp(summaryProp.value, 'ownPhotoCount');
  if (
    !countProp.ok ||
    !countProp.present ||
    typeof countProp.value !== 'number' ||
    !Number.isSafeInteger(countProp.value) ||
    countProp.value < 0
  ) {
    throw new Error('gallery place photos summary invalid ownPhotoCount');
  }
  return countProp.value;
}

/** 12 gallery opens per client and minute is far above what a person does. */
export const googleGalleryRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: GOOGLE_GALLERY_WINDOW_SECONDS * 1_000,
  maxRequests: GOOGLE_GALLERY_MAX_REQUESTS,
  maxBuckets: 5_000,
});

export interface GalleryPlace {
  readonly googlePlaceId: string | null;
  /** Stored pictures minus a logo stand-in, and approved uploads: the same two counts the page uses. */
  readonly storedPhotoCount: number;
  readonly approvedPhotoCount: number;
}

export interface LoadGalleryPlaceClient {
  from(table: 'master_products'): {
    select(columns: string): {
      eq(
        column: 'id',
        value: string
      ): {
        eq(
          column: 'status',
          value: 'published'
        ): {
          eq(
            column: 'entity_type',
            value: 'place'
          ): {
            maybeSingle(): PromiseLike<{
              data: unknown;
              error: { message?: string } | null;
              status?: number | string | null;
            }>;
          };
        };
      };
    };
  };
}

export interface LoadGalleryPlaceOptions {
  readonly client?: LoadGalleryPlaceClient;
  readonly getPlacePhotosSummaryResult?: (
    placeId: string
  ) => Promise<PlacePhotosSummaryResult>;
  readonly getPlaceGooglePlaceId?: (masterId: string) => Promise<string | null>;
}

export interface GalleryDeps {
  readonly loadPlace: (masterId: string) => Promise<GalleryPlace | null>;
  readonly fetchPhotos: (
    googlePlaceId: string,
    options: { skip: number; count: number }
  ) => Promise<GooglePlacePhotoSet | null>;
  readonly allow: (clientKey: string) => boolean;
  readonly checkRateLimit?: (clientKey: string) => RateLimitCheckResult;
}

interface ResolvedLoadGalleryPlaceOptions {
  readonly client: LoadGalleryPlaceClient;
  readonly readPhotosSummary: (
    placeId: string
  ) => Promise<PlacePhotosSummaryResult>;
  readonly readGooglePlaceId: (masterId: string) => Promise<string | null>;
}

function resolveLoadGalleryPlaceOptions(
  options: unknown
): ResolvedLoadGalleryPlaceOptions {
  if (options === undefined) {
    return {
      client: getRateClient() as unknown as LoadGalleryPlaceClient,
      readPhotosSummary: getPlacePhotosSummaryResult,
      readGooglePlaceId: getPlaceGooglePlaceId,
    };
  }
  if (!safeIsAccessiblePlainRecord(options)) {
    log.warn('gallery place options malformed');
    throw new Error('gallery place options malformed');
  }

  const clientProp = safeReadOwnProp(options, 'client');
  const summaryProp = safeReadOwnProp(options, 'getPlacePhotosSummaryResult');
  const googleIdProp = safeReadOwnProp(options, 'getPlaceGooglePlaceId');
  if (!clientProp.ok || !summaryProp.ok || !googleIdProp.ok) {
    log.warn('gallery place options unreadable');
    throw new Error('gallery place options unreadable');
  }

  let client: LoadGalleryPlaceClient;
  if (clientProp.present && clientProp.value !== undefined) {
    if (
      clientProp.value === null ||
      typeof clientProp.value !== 'object' ||
      safeIsArray(clientProp.value) ||
      !hasNonObjectProtoProp(clientProp.value, 'from')
    ) {
      log.warn('gallery place options client invalid');
      throw new Error('gallery place options client invalid');
    }
    client = clientProp.value as LoadGalleryPlaceClient;
  } else {
    client = getRateClient() as unknown as LoadGalleryPlaceClient;
  }

  let readPhotosSummary: (placeId: string) => Promise<PlacePhotosSummaryResult>;
  if (summaryProp.present && summaryProp.value !== undefined) {
    if (typeof summaryProp.value !== 'function') {
      log.warn('gallery place options getPlacePhotosSummaryResult invalid');
      throw new Error(
        'gallery place options getPlacePhotosSummaryResult invalid'
      );
    }
    readPhotosSummary = summaryProp.value as (
      placeId: string
    ) => Promise<PlacePhotosSummaryResult>;
  } else {
    readPhotosSummary = getPlacePhotosSummaryResult;
  }

  let readGooglePlaceId: (masterId: string) => Promise<string | null>;
  if (googleIdProp.present && googleIdProp.value !== undefined) {
    if (typeof googleIdProp.value !== 'function') {
      log.warn('gallery place options getPlaceGooglePlaceId invalid');
      throw new Error('gallery place options getPlaceGooglePlaceId invalid');
    }
    readGooglePlaceId = googleIdProp.value as (
      masterId: string
    ) => Promise<string | null>;
  } else {
    readGooglePlaceId = getPlaceGooglePlaceId;
  }

  return { client, readPhotosSummary, readGooglePlaceId };
}

/**
 * A published place's own photo count and Google place id; null ONLY when the place is genuinely
 * absent or not published. Throws on PostgREST outages, malformed envelopes, or degraded
 * `place_photos` reads so the gallery route fails open with an empty 200 and zero Google API calls.
 */
export async function loadGalleryPlace(
  masterId: string,
  options?: LoadGalleryPlaceOptions
): Promise<GalleryPlace | null> {
  if (
    typeof masterId !== 'string' ||
    HAS_CONTROL_CHAR_RE.test(masterId) ||
    HAS_LONE_SURROGATE_RE.test(masterId) ||
    !UUID_RE.test(masterId)
  ) {
    return null;
  }

  const { client, readPhotosSummary, readGooglePlaceId } =
    resolveLoadGalleryPlaceOptions(options);
  const rawResponse: unknown = await client
    .from('master_products')
    .select('id, status, entity_type, images, metadata')
    .eq('id', masterId)
    .eq('status', 'published')
    .eq('entity_type', 'place')
    .maybeSingle();

  if (!safeIsAccessiblePlainRecord(rawResponse)) {
    log.warn('gallery place read returned malformed envelope');
    throw new Error('gallery place read returned malformed envelope');
  }

  const statusProp = safeReadOwnProp(rawResponse, 'status');
  const errorProp = safeReadOwnProp(rawResponse, 'error');
  const dataProp = safeReadOwnProp(rawResponse, 'data');
  if (!statusProp.ok || !errorProp.ok || !dataProp.ok) {
    log.warn('gallery place read returned unreadable envelope');
    throw new Error('gallery place read returned unreadable envelope');
  }

  if (!dataProp.present && !errorProp.present) {
    log.warn('gallery place read returned empty envelope');
    throw new Error('gallery place read returned empty envelope');
  }

  const parsedStatus = parsePostgrestStatus(
    statusProp.present ? statusProp.value : undefined
  );
  if (!parsedStatus.ok || !isValidPostgrestDataStatus(parsedStatus.status)) {
    log.warn('gallery place read returned failure status', {
      status: parsedStatus.ok ? parsedStatus.status : 'invalid',
    });
    throw new Error(
      `gallery place read failed with status ${parsedStatus.ok ? String(parsedStatus.status) : 'invalid'}`
    );
  }

  const rawError = errorProp.present ? errorProp.value : null;
  if (rawError !== null && rawError !== undefined) {
    const message = sanitizeErrorMessage(rawError);
    log.warn('gallery place read failed', {
      message,
      status: parsedStatus.status,
    });
    throw new Error(`gallery place read failed: ${message}`);
  }

  if (!dataProp.present) {
    log.warn('gallery place read missing data property');
    throw new Error('gallery place read missing data property');
  }

  if (dataProp.value === null) {
    return null;
  }

  if (!safeIsAccessiblePlainRecord(dataProp.value)) {
    log.warn('gallery place read returned malformed row');
    throw new Error('gallery place read returned malformed row');
  }

  const row = dataProp.value;
  const idProp = safeReadOwnProp(row, 'id');
  if (
    !idProp.ok ||
    !idProp.present ||
    typeof idProp.value !== 'string' ||
    idProp.value.trim().toLowerCase() !== masterId.toLowerCase()
  ) {
    log.warn('gallery place row missing valid id');
    throw new Error('gallery place row missing valid id');
  }

  const safeImages = readSafeStoredImages(row);
  const safeMetadata = readSafeStoredMetadata(row);
  let storedPhotoCount: number;
  try {
    storedPhotoCount = countStoredPlacePhotos({
      images: safeImages,
      metadata: safeMetadata,
    });
  } catch (err) {
    const message = sanitizeErrorMessage(err);
    log.warn('gallery place stored photo count failed', { message });
    throw new Error(`gallery place stored photo count failed: ${message}`);
  }

  // Approved reviewer and owner uploads count as the place's own photos (DOS/Rate#3576).
  // Fail closed when `place_photos` is degraded or throws so outages never bypass the >= 3 quota guard.
  let uploadsResult: unknown;
  try {
    uploadsResult = await readPhotosSummary(masterId);
  } catch (err) {
    const message = sanitizeErrorMessage(err);
    log.warn('gallery place photos summary read threw', { message });
    throw new Error(`gallery place photos summary read failed: ${message}`);
  }
  const approvedPhotoCount = parseApprovedPhotoCount(uploadsResult);

  let rawGooglePlaceId: unknown;
  try {
    rawGooglePlaceId = await readGooglePlaceId(masterId);
  } catch (err) {
    const message = sanitizeErrorMessage(err);
    log.warn('gallery place google id read threw', { message });
    throw new Error(`gallery place google id read failed: ${message}`);
  }
  const googlePlaceId =
    typeof rawGooglePlaceId === 'string' &&
    rawGooglePlaceId.length > 0 &&
    !HAS_CONTROL_CHAR_RE.test(rawGooglePlaceId) &&
    !HAS_LONE_SURROGATE_RE.test(rawGooglePlaceId)
      ? rawGooglePlaceId
      : null;

  return {
    storedPhotoCount,
    approvedPhotoCount,
    googlePlaceId,
  };
}

function createDefaultDeps(): GalleryDeps {
  const deps = Object.create(null) as Record<string, unknown>;
  setOwnProperty(deps, 'loadPlace', (masterId: string) =>
    loadGalleryPlace(masterId)
  );
  setOwnProperty(
    deps,
    'fetchPhotos',
    (id: string, options: { skip: number; count: number }) =>
      googlePlacesPhotos.fetchPlacePhotos(id, {
        ...options,
        timeoutMs: 4_000,
        budget: 'gallery',
      })
  );
  setOwnProperty(deps, 'allow', (key: string) =>
    googleGalleryRateLimiter.allow(key)
  );
  setOwnProperty(deps, 'checkRateLimit', (key: string) =>
    googleGalleryRateLimiter.check(key)
  );
  return deps as unknown as GalleryDeps;
}

const defaultDeps: GalleryDeps = createDefaultDeps();

interface ResolvedGalleryDeps {
  readonly loadPlace: (masterId: string) => Promise<GalleryPlace | null>;
  readonly fetchPhotos: (
    googlePlaceId: string,
    options: { skip: number; count: number }
  ) => Promise<GooglePlacePhotoSet | null>;
  readonly allow: ((clientKey: string) => boolean) | null;
  readonly checkRateLimit: ((clientKey: string) => RateLimitCheckResult) | null;
}

function resolveGalleryDeps(rawDeps: unknown): ResolvedGalleryDeps | null {
  if (!safeIsAccessiblePlainRecord(rawDeps)) {
    log.warn('gallery deps malformed');
    return null;
  }
  const loadPlaceProp = safeReadOwnProp(rawDeps, 'loadPlace');
  const fetchPhotosProp = safeReadOwnProp(rawDeps, 'fetchPhotos');
  const allowProp = safeReadOwnProp(rawDeps, 'allow');
  const checkProp = safeReadOwnProp(rawDeps, 'checkRateLimit');
  if (
    !loadPlaceProp.ok ||
    !fetchPhotosProp.ok ||
    !allowProp.ok ||
    !checkProp.ok
  ) {
    log.warn('gallery deps unreadable');
    return null;
  }
  if (
    !loadPlaceProp.present ||
    typeof loadPlaceProp.value !== 'function' ||
    !fetchPhotosProp.present ||
    typeof fetchPhotosProp.value !== 'function'
  ) {
    log.warn('gallery deps missing required handlers');
    return null;
  }
  const hasCheck = checkProp.present && checkProp.value !== undefined;
  const hasAllow = allowProp.present && allowProp.value !== undefined;
  if (hasCheck && typeof checkProp.value !== 'function') {
    log.warn('gallery deps checkRateLimit invalid');
    return null;
  }
  if (hasAllow && typeof allowProp.value !== 'function') {
    log.warn('gallery deps allow invalid');
    return null;
  }
  if (!hasCheck && !hasAllow) {
    log.warn('gallery deps missing rate limit handler');
    return null;
  }
  return {
    loadPlace: loadPlaceProp.value as GalleryDeps['loadPlace'],
    fetchPhotos: fetchPhotosProp.value as GalleryDeps['fetchPhotos'],
    allow: hasAllow ? (allowProp.value as GalleryDeps['allow']) : null,
    checkRateLimit: hasCheck
      ? (checkProp.value as NonNullable<GalleryDeps['checkRateLimit']>)
      : null,
  };
}

function parseSafeRateLimitCheckResult(raw: unknown): {
  readonly allowed: boolean;
  readonly limit: number;
  readonly resetSeconds: number;
} | null {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return null;
  }
  const allowedProp = safeReadOwnProp(raw, 'allowed');
  const limitProp = safeReadOwnProp(raw, 'limit');
  const resetProp = safeReadOwnProp(raw, 'resetSeconds');
  if (
    !allowedProp.ok ||
    !limitProp.ok ||
    !resetProp.ok ||
    !allowedProp.present ||
    typeof allowedProp.value !== 'boolean'
  ) {
    return null;
  }
  const limit =
    limitProp.present &&
    typeof limitProp.value === 'number' &&
    Number.isFinite(limitProp.value) &&
    limitProp.value >= 1
      ? Math.min(100_000, Math.trunc(limitProp.value))
      : GOOGLE_GALLERY_MAX_REQUESTS;
  const resetSeconds =
    resetProp.present &&
    typeof resetProp.value === 'number' &&
    Number.isFinite(resetProp.value) &&
    resetProp.value >= 1
      ? Math.min(86_400, Math.trunc(resetProp.value))
      : GOOGLE_GALLERY_WINDOW_SECONDS;
  return {
    allowed: allowedProp.value,
    limit,
    resetSeconds,
  };
}

function parseSafeGalleryPlace(rawPlace: unknown): GalleryPlace | null {
  if (!safeIsAccessiblePlainRecord(rawPlace)) {
    return null;
  }
  const googlePlaceIdProp = safeReadOwnProp(rawPlace, 'googlePlaceId');
  const storedCountProp = safeReadOwnProp(rawPlace, 'storedPhotoCount');
  const approvedCountProp = safeReadOwnProp(rawPlace, 'approvedPhotoCount');
  if (!googlePlaceIdProp.ok || !storedCountProp.ok || !approvedCountProp.ok) {
    return null;
  }
  if (
    !googlePlaceIdProp.present ||
    !storedCountProp.present ||
    !approvedCountProp.present
  ) {
    return null;
  }
  const rawGoogleId = googlePlaceIdProp.value;
  let googlePlaceId: string | null;
  if (rawGoogleId === null) {
    googlePlaceId = null;
  } else if (
    typeof rawGoogleId === 'string' &&
    !HAS_CONTROL_CHAR_RE.test(rawGoogleId) &&
    !HAS_LONE_SURROGATE_RE.test(rawGoogleId)
  ) {
    googlePlaceId = rawGoogleId;
  } else {
    return null;
  }
  const storedPhotoCount = storedCountProp.value;
  const approvedPhotoCount = approvedCountProp.value;
  if (
    typeof storedPhotoCount !== 'number' ||
    Object.is(storedPhotoCount, -0) ||
    !Number.isSafeInteger(storedPhotoCount) ||
    storedPhotoCount < 0 ||
    typeof approvedPhotoCount !== 'number' ||
    Object.is(approvedPhotoCount, -0) ||
    !Number.isSafeInteger(approvedPhotoCount) ||
    approvedPhotoCount < 0
  ) {
    return null;
  }
  return {
    googlePlaceId,
    storedPhotoCount,
    approvedPhotoCount,
  };
}

function readSafePhotoAttribution(
  raw: unknown
): Record<string, unknown> | null {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return null;
  }
  const nameProp = safeReadOwnProp(raw, 'name');
  const urlProp = safeReadOwnProp(raw, 'url');
  if (
    !nameProp.ok ||
    !urlProp.ok ||
    !nameProp.present ||
    typeof nameProp.value !== 'string' ||
    nameProp.value.length > MAX_ATTRIBUTION_NAME_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(nameProp.value) ||
    HAS_LONE_SURROGATE_RE.test(nameProp.value)
  ) {
    return null;
  }
  let url: string | null = null;
  if (
    urlProp.present &&
    urlProp.value !== null &&
    urlProp.value !== undefined
  ) {
    if (
      typeof urlProp.value !== 'string' ||
      urlProp.value.length > MAX_MAPS_URI_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(urlProp.value) ||
      HAS_LONE_SURROGATE_RE.test(urlProp.value)
    ) {
      return null;
    }
    url = urlProp.value;
  }
  const out = Object.create(null) as Record<string, unknown>;
  setOwnProperty(out, 'name', nameProp.value);
  setOwnProperty(out, 'url', url);
  return out;
}

function readSafePhotoEntry(raw: unknown): Record<string, unknown> | null {
  if (!safeIsAccessiblePlainRecord(raw)) {
    return null;
  }
  const uriProp = safeReadOwnProp(raw, 'uri');
  const widthProp = safeReadOwnProp(raw, 'width');
  const heightProp = safeReadOwnProp(raw, 'height');
  const attributionsProp = safeReadOwnProp(raw, 'attributions');
  if (
    !uriProp.ok ||
    !widthProp.ok ||
    !heightProp.ok ||
    !attributionsProp.ok ||
    !uriProp.present ||
    typeof uriProp.value !== 'string' ||
    uriProp.value.length === 0 ||
    uriProp.value.length > MAX_MAPS_URI_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(uriProp.value) ||
    HAS_LONE_SURROGATE_RE.test(uriProp.value)
  ) {
    return null;
  }
  let width: number | null = null;
  if (
    widthProp.present &&
    widthProp.value !== null &&
    widthProp.value !== undefined
  ) {
    if (
      typeof widthProp.value !== 'number' ||
      !Number.isFinite(widthProp.value) ||
      Object.is(widthProp.value, -0)
    ) {
      return null;
    }
    width = widthProp.value;
  }
  let height: number | null = null;
  if (
    heightProp.present &&
    heightProp.value !== null &&
    heightProp.value !== undefined
  ) {
    if (
      typeof heightProp.value !== 'number' ||
      !Number.isFinite(heightProp.value) ||
      Object.is(heightProp.value, -0)
    ) {
      return null;
    }
    height = heightProp.value;
  }

  const safeAttributions: unknown[] = [];
  if (
    attributionsProp.present &&
    attributionsProp.value !== null &&
    attributionsProp.value !== undefined
  ) {
    if (!safeIsArray(attributionsProp.value)) {
      return null;
    }
    const rawAttributions = attributionsProp.value;
    let attrLen: number;
    try {
      attrLen = rawAttributions.length;
    } catch {
      return null;
    }
    if (
      typeof attrLen !== 'number' ||
      !Number.isSafeInteger(attrLen) ||
      attrLen < 0
    ) {
      return null;
    }
    const boundedAttrLen = Math.min(attrLen, MAX_PHOTO_ATTRIBUTIONS);
    for (let i = 0; i < boundedAttrLen; i += 1) {
      const key = String(i);
      let entry: unknown;
      try {
        if (!Object.hasOwn(rawAttributions, key)) continue;
        entry = rawAttributions[i];
      } catch {
        return null;
      }
      const cleanAttr = readSafePhotoAttribution(entry);
      if (cleanAttr === null) {
        return null;
      }
      appendItem(safeAttributions, cleanAttr);
    }
  }

  const out = Object.create(null) as Record<string, unknown>;
  setOwnProperty(out, 'uri', uriProp.value);
  setOwnProperty(out, 'width', width);
  setOwnProperty(out, 'height', height);
  setOwnProperty(out, 'attributions', safeAttributions);
  return out;
}

function readSafePhotoSet(
  rawSet: unknown,
  googlePlaceId: string
): { readonly photos: unknown[]; readonly mapsUri: string | null } {
  const fallbackMapsUri = googleMapsPlaceUrl(googlePlaceId);
  if (rawSet === null || rawSet === undefined) {
    return { photos: [], mapsUri: fallbackMapsUri };
  }
  if (!safeIsAccessiblePlainRecord(rawSet)) {
    log.warn('gallery photos fetch returned malformed photo set');
    return { photos: [], mapsUri: fallbackMapsUri };
  }
  const photosProp = safeReadOwnProp(rawSet, 'photos');
  const mapsUriProp = safeReadOwnProp(rawSet, 'mapsUri');
  if (!photosProp.ok || !mapsUriProp.ok) {
    log.warn('gallery photos fetch returned unreadable photo set');
    return { photos: [], mapsUri: fallbackMapsUri };
  }

  let safePhotos: unknown[] = [];
  if (
    photosProp.present &&
    photosProp.value !== null &&
    photosProp.value !== undefined
  ) {
    if (safeIsArray(photosProp.value)) {
      const rawPhotos = photosProp.value;
      try {
        const len = rawPhotos.length;
        if (typeof len === 'number' && Number.isSafeInteger(len) && len >= 0) {
          const boundedLen = Math.min(len, MAX_GALLERY_PHOTOS);
          const copied: unknown[] = [];
          let valid = true;
          for (let i = 0; i < boundedLen; i += 1) {
            const key = String(i);
            if (!Object.hasOwn(rawPhotos, key)) continue;
            const cleanPhoto = readSafePhotoEntry(rawPhotos[i]);
            if (cleanPhoto === null) {
              valid = false;
              break;
            }
            appendItem(copied, cleanPhoto);
          }
          if (valid) {
            safePhotos = copied;
          }
        }
      } catch {
        safePhotos = [];
      }
    }
  }

  let safeMapsUri: string | null = fallbackMapsUri;
  if (
    mapsUriProp.present &&
    typeof mapsUriProp.value === 'string' &&
    mapsUriProp.value.length > 0 &&
    mapsUriProp.value.length <= MAX_MAPS_URI_LENGTH &&
    !HAS_CONTROL_CHAR_RE.test(mapsUriProp.value) &&
    !HAS_LONE_SURROGATE_RE.test(mapsUriProp.value)
  ) {
    safeMapsUri = mapsUriProp.value;
  }

  return { photos: safePhotos, mapsUri: safeMapsUri };
}

/**
 * `GET .../places/<id>/google-photos?skip=0|1`: `skip=1` when the cover on the page is already
 * a Google photo. Always 200 with `photos: []` when there is nothing to show (no key, cap used up,
 * breaker open, own photos enough): the gallery then simply stays empty.
 */
export async function handleGooglePhotosRequest(
  request: Request,
  masterId: string,
  deps: GalleryDeps = defaultDeps
): Promise<NextResponse> {
  // Validate bounded URL and query constraints BEFORE calling the rate limiter.
  const searchParamsResult = safeGetSearchParams(request);
  if (searchParamsResult.kind === 'invalid_url') {
    return buildInvalidQueryResponse();
  }

  let skip: 0 | 1 = 0;
  try {
    const skipParam = URLSearchParams.prototype.get.call(
      searchParamsResult.params,
      'skip'
    );
    skip = skipParam === '1' ? 1 : 0;
  } catch (err) {
    log.warn('gallery request skip param read failed', {
      message: sanitizeErrorMessage(err),
    });
    return buildInvalidQueryResponse();
  }

  const resolvedDeps = resolveGalleryDeps(deps);
  if (!resolvedDeps) {
    return buildGalleryResponse([], null);
  }

  let rateLimited = false;
  let rateLimitLimit = GOOGLE_GALLERY_MAX_REQUESTS;
  let rateLimitResetSeconds = GOOGLE_GALLERY_WINDOW_SECONDS;
  try {
    const headers = safeRequestHeaders(request);
    const clientKey = extractClientRateLimitKey(headers);
    if (resolvedDeps.checkRateLimit) {
      const checkResult = parseSafeRateLimitCheckResult(
        resolvedDeps.checkRateLimit(clientKey)
      );
      if (!checkResult) {
        log.warn('gallery rate limit check returned malformed result');
        return buildGalleryResponse([], null);
      }
      rateLimited = !checkResult.allowed;
      rateLimitLimit = checkResult.limit;
      rateLimitResetSeconds = checkResult.resetSeconds;
    } else if (resolvedDeps.allow) {
      const allowed = resolvedDeps.allow(clientKey);
      if (typeof allowed !== 'boolean') {
        log.warn('gallery rate limit allow returned non-boolean');
        return buildGalleryResponse([], null);
      }
      rateLimited = !allowed;
    }
  } catch (err) {
    log.warn('gallery rate limit check failed', {
      message: sanitizeErrorMessage(err),
    });
    return buildGalleryResponse([], null);
  }
  if (rateLimited) {
    return buildGalleryRateLimitResponse({
      limit: rateLimitLimit,
      resetSeconds: rateLimitResetSeconds,
    });
  }

  if (
    typeof masterId !== 'string' ||
    HAS_CONTROL_CHAR_RE.test(masterId) ||
    HAS_LONE_SURROGATE_RE.test(masterId) ||
    !UUID_RE.test(masterId)
  ) {
    return buildNotFoundResponse();
  }

  let rawPlace: unknown;
  try {
    rawPlace = await resolvedDeps.loadPlace(masterId);
  } catch (err) {
    log.warn('gallery place load failed', {
      message: sanitizeErrorMessage(err),
    });
    return buildGalleryResponse([], null);
  }
  if (rawPlace === null) return buildNotFoundResponse();

  const place = parseSafeGalleryPlace(rawPlace);
  if (!place) {
    log.warn('gallery place load returned malformed place record');
    return buildGalleryResponse([], null);
  }

  // The page's rule, not a copy of it: a gallery the page would not offer is not served here either.
  let plan: { readonly gallery: boolean };
  try {
    plan = planGoogleBridgeForCounts({
      googlePlaceId: place.googlePlaceId,
      storedPhotoCount: place.storedPhotoCount,
      approvedPhotoCount: place.approvedPhotoCount,
    });
  } catch (err) {
    log.warn('gallery bridge plan failed', {
      message: sanitizeErrorMessage(err),
    });
    return buildGalleryResponse([], null);
  }
  if (!plan.gallery || !place.googlePlaceId) {
    return buildGalleryResponse([], null);
  }

  let set: unknown;
  try {
    set = await resolvedDeps.fetchPhotos(place.googlePlaceId, {
      skip,
      count: GALLERY_PHOTO_COUNT,
    });
  } catch (err) {
    log.warn('gallery photos fetch failed', {
      message: sanitizeErrorMessage(err),
    });
    set = null;
  }

  const safeSet = readSafePhotoSet(set, place.googlePlaceId);
  return buildGalleryResponse(safeSet.photos, safeSet.mapsUri);
}
