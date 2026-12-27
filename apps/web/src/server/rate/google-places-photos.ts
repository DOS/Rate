/**
 * Live Google Places photos for a place page (DOS/Rate#3575, JOY's decisions on #3555).
 *
 * Google's terms forbid keeping Places photos, so nothing here is stored: the only thing that
 * persists anywhere is the place id, in `rate.place_details.google_place_id`. A photo is a short
 * lived `photoUri` that is fetched while a page renders or while a user opens the gallery, shown with
 * Google's attribution and never written to the database, to storage or to a cache that outlives the
 * request (identical requests that are in flight at the same moment share one answer, nothing more).
 *
 * Spend is capped on four levels, and every one of them answers "no photo", never an error:
 * - the key lives in `GOOGLE_PLACES_SERVER_KEY` and without it the bridge is off;
 * - an app-level daily cap of Google calls, `GOOGLE_PLACES_DAILY_CALL_CAP` (a whole number of calls
 *   per UTC day and per server instance; unset, zero or malformed turns the bridge off);
 * - gallery opens (a click anyone can repeat) may spend only a quarter of that cap, so covers keep theirs;
 * - a circuit breaker per instance that opens on a quota stop (429, RESOURCE_EXHAUSTED), on a key or
 *   permission refusal and on outages, and closes again by time.
 * The page then falls back to the chain logo or the category icon, with a normal 200.
 */
import './server-only';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  appendItem,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
  sliceUtf16Safe,
  stripLoneSurrogates,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import { sanitizeGooglePlaceId } from '@/lib/place-photo-bridge';

export const GOOGLE_PLACES_KEY_ENV = 'GOOGLE_PLACES_SERVER_KEY';
export const GOOGLE_PLACES_DAILY_CAP_ENV = 'GOOGLE_PLACES_DAILY_CALL_CAP';

const PLACES_BASE = 'https://places.googleapis.com/v1';
const PHOTO_NAME_RE =
  /^places\/[A-Za-z0-9_-]{10,300}\/photos\/[A-Za-z0-9_-]{10,1000}$/;
const MAX_PHOTOS = 5;
/** Google calls one gallery open costs: the details call plus a photo call per gallery photo. */
export const GALLERY_PHOTO_COUNT = 4;
export const GALLERY_CALLS_PER_OPEN = 1 + GALLERY_PHOTO_COUNT;
/**
 * Gallery opens may spend at most this share of the daily cap. A click is cheap for anyone to repeat
 * from many addresses; the cover (one pair of calls per place and revalidation) must not starve.
 */
export const GALLERY_CAP_SHARE = 0.25;
const MAX_NAME_LENGTH = 120;
/** Hosts a `photoUri` may point at; anything else is dropped before it reaches a page. */
const PHOTO_HOSTS = ['googleusercontent.com', 'ggpht.com'] as const;
const ATTRIBUTION_HOSTS = [
  'google.com',
  'goo.gl',
  'googleusercontent.com',
] as const;

const BREAKER_QUOTA_MS = 30 * 60_000;
const BREAKER_REFUSED_MS = 15 * 60_000;
const BREAKER_OUTAGE_MS = 60_000;
const MAX_API_KEY_LENGTH = 512;
const MAX_PHOTOS_ARRAY_LENGTH = 512;
const MAX_ATTRIBUTIONS_ARRAY_LENGTH = 64;
const MAX_VALID_DATE_MS = 8_640_000_000_000_000;
const FETCH_TIMED_OUT = Symbol('google_places_fetch_timed_out');

export const MAX_PLACES_JSON_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = MAX_PLACES_JSON_BYTES;

class GooglePlacesResponseTooLargeError extends Error {
  constructor() {
    super('Google response too large');
    this.name = 'GooglePlacesResponseTooLargeError';
  }
}

function noop(): void {}

function isResponseTooLargeError(err: unknown): boolean {
  try {
    return err instanceof GooglePlacesResponseTooLargeError;
  } catch {
    return false;
  }
}

type ParsedContentLength =
  | { readonly kind: 'none' }
  | { readonly kind: 'valid'; readonly length: number }
  | { readonly kind: 'oversized' }
  | { readonly kind: 'invalid' };

function parseStrictContentLength(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  rawHeaders?: readonly string[]
): ParsedContentLength {
  const entries: unknown[] = [];
  if (Array.isArray(rawHeaders)) {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const name = rawHeaders[i];
      if (typeof name === 'string' && name.toLowerCase() === 'content-length') {
        entries.push(rawHeaders[i + 1]);
      }
    }
  }
  if (entries.length === 0 && headers['content-length'] !== undefined) {
    const raw = headers['content-length'];
    if (Array.isArray(raw)) {
      if (raw.length === 0) return { kind: 'invalid' };
      entries.push(...raw);
    } else {
      entries.push(raw);
    }
  }
  if (entries.length === 0) {
    return { kind: 'none' };
  }

  let canonicalNormalized: string | null = null;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (typeof entry !== 'string') return { kind: 'invalid' };
    const parts = entry.split(',');
    for (let j = 0; j < parts.length; j += 1) {
      const token = parts[j]!.replace(/^[ \t]+|[ \t]+$/g, '');
      if (!/^\d+$/.test(token)) {
        return { kind: 'invalid' };
      }
      const normalized = token.replace(/^0+(?=\d)/, '');
      if (canonicalNormalized === null) {
        canonicalNormalized = normalized;
      } else if (canonicalNormalized !== normalized) {
        return { kind: 'invalid' };
      }
    }
  }

  if (canonicalNormalized === null) {
    return { kind: 'invalid' };
  }
  if (canonicalNormalized.length > 15) {
    return { kind: 'oversized' };
  }
  const parsed = Number(canonicalNormalized);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { kind: 'oversized' };
  }
  if (parsed > MAX_RESPONSE_BYTES) {
    return { kind: 'oversized' };
  }
  return { kind: 'valid', length: parsed };
}

/**
 * Plain Node HTTP, not the global `fetch`. Next patches `fetch` and treats a `no-store` (or any
 * uncached) call made while a page renders as "this route is dynamic": on the place page, which is
 * cached and revalidated every 300 s, that would either throw out of the render or turn every place
 * with a place id into a per-request render. This transport is invisible to that bookkeeping, and it
 * also guarantees Next's data cache never holds a Google answer (a photo name or a `photoUri`).
 * `http:` exists only so the test can talk to a local server; every real URL is https.
 */
export function createNodeFetch(): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init?.signal ?? undefined;
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('The operation was aborted'));
        return;
      }
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        reject(new TypeError(`Unsupported protocol: ${url.protocol}`));
        return;
      }
      const method = init?.method ?? 'GET';
      const isHead = method.toUpperCase() === 'HEAD';
      const send = url.protocol === 'http:' ? httpRequest : httpsRequest;
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, name) => {
        headers[name] = value;
      });
      let settled = false;
      let onSignalAbort: (() => void) | null = null;
      let errorStatusFallback: (() => void) | null = null;
      const cleanupSignal = (): void => {
        if (signal && onSignalAbort) {
          signal.removeEventListener('abort', onSignalAbort);
          onSignalAbort = null;
        }
      };
      const settleResolve = (response: Response): void => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        resolve(response);
      };
      const settleReject = (err: unknown): void => {
        if (settled) return;
        settled = true;
        cleanupSignal();
        reject(err);
      };
      const req = send(
        url,
        {
          method,
          headers,
          signal,
        },
        (res) => {
          const rawStatus = res.statusCode ?? 502;
          // Node http never follows a redirect; `redirect: 'error'` makes that a failure, as fetch does.
          if (
            rawStatus >= 300 &&
            rawStatus < 400 &&
            init?.redirect === 'error'
          ) {
            res.on('error', () => {});
            settleReject(new TypeError('redirect mode is set to error'));
            res.destroy();
            req.destroy();
            return;
          }
          const clampedStatus =
            Number.isInteger(rawStatus) && rawStatus >= 200 && rawStatus <= 599
              ? rawStatus
              : 502;
          const isErrorStatus = clampedStatus >= 400;
          const parsedContentLength = parseStrictContentLength(
            res.headers,
            res.rawHeaders
          );
          if (parsedContentLength.kind === 'invalid') {
            res.on('error', () => {});
            settleReject(new Error('Invalid Content-Length header'));
            res.destroy();
            req.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          const settleErrorStatus = (): void => {
            if (settled) return;
            chunks.length = 0;
            settleResolve(new Response(null, { status: clampedStatus }));
            res.destroy();
            req.destroy();
          };
          res.on('error', (err) => {
            if (isErrorStatus) {
              settleErrorStatus();
              return;
            }
            settleReject(err);
          });
          if (isErrorStatus) {
            errorStatusFallback = settleErrorStatus;
            if (signal?.aborted) {
              settleErrorStatus();
              return;
            }
            if (signal) {
              onSignalAbort = settleErrorStatus;
              signal.addEventListener('abort', onSignalAbort, { once: true });
            }
          }
          const handleOversized = (): void => {
            if (settled) return;
            if (isErrorStatus) {
              settleErrorStatus();
              return;
            }
            chunks.length = 0;
            settleReject(new GooglePlacesResponseTooLargeError());
            res.destroy();
            req.destroy();
          };
          if (parsedContentLength.kind === 'oversized') {
            handleOversized();
            return;
          }
          const declaredLength =
            parsedContentLength.kind === 'valid'
              ? parsedContentLength.length
              : null;
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) {
              handleOversized();
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            if (settled) return;
            const bodyless =
              clampedStatus === 204 ||
              clampedStatus === 205 ||
              clampedStatus === 304;
            const truncated =
              !res.complete ||
              (!isHead &&
                !bodyless &&
                declaredLength !== null &&
                size < declaredLength);
            if (truncated) {
              if (isErrorStatus) {
                settleErrorStatus();
                return;
              }
              chunks.length = 0;
              settleReject(new Error('Upstream response truncated'));
              res.destroy();
              req.destroy();
              return;
            }
            settleResolve(
              new Response(bodyless ? null : Buffer.concat(chunks), {
                status: clampedStatus,
              })
            );
          });
          res.on('close', () => {
            if (!settled && !res.complete) {
              if (isErrorStatus) {
                settleErrorStatus();
                return;
              }
              chunks.length = 0;
              settleReject(new Error('Upstream response closed prematurely'));
              res.destroy();
              req.destroy();
            }
          });
        }
      );
      req.on('error', (err) => {
        if (errorStatusFallback) {
          errorStatusFallback();
          return;
        }
        settleReject(err);
      });
      req.end();
    })) as typeof fetch;
}

export interface GooglePhotoAttribution {
  readonly name: string;
  readonly url: string | null;
}

export interface GooglePlacePhoto {
  readonly uri: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly attributions: readonly GooglePhotoAttribution[];
}

export interface GooglePlacePhotoSet {
  /** The place's Google Maps page; Google requires a link to it next to its photos. */
  readonly mapsUri: string | null;
  readonly photos: readonly GooglePlacePhoto[];
}

export type GoogleBudget = 'cover' | 'gallery';

export interface GooglePlacesPhotoOptions {
  /** Which part of the daily cap the call spends from; the gallery has a smaller share. */
  readonly budget?: GoogleBudget;
  /** Photos to skip from the start: the gallery skips the cover that is already on the page. */
  readonly skip?: number;
  /** Photos to return, 1 to 5. */
  readonly count?: number;
  /** Milliseconds the whole load (details plus photos together) may take before it gives up. */
  readonly timeoutMs?: number;
}

export interface GooglePlacesPhotoClientDeps {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

type StrictOwnPropRead =
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: false };

function safeHasOwnProto(value: object): boolean {
  try {
    return Object.hasOwn(value, '__proto__');
  } catch {
    return true;
  }
}

function isWriteOnlyDescriptor(descriptor: PropertyDescriptor): boolean {
  const hasOwnValue = Object.hasOwn(descriptor, 'value');
  const hasOwnGetter =
    Object.hasOwn(descriptor, 'get') && typeof descriptor.get === 'function';
  return !hasOwnValue && !hasOwnGetter;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  return !safeHasOwnProto(value);
}

function readStrictOwnProperty(
  target: Record<string, unknown>,
  key: string
): StrictOwnPropRead {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return { ok: false };
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (desc === undefined) {
      return { ok: true, present: false, value: undefined };
    }
    if (isWriteOnlyDescriptor(desc)) {
      return { ok: false };
    }
    const value = Object.hasOwn(desc, 'value')
      ? desc.value
      : desc.get!.call(target);
    return { ok: true, present: true, value };
  } catch {
    return { ok: false };
  }
}

function isStrictPlainArray(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) return false;
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return false;
    }
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function readDensePlainArray(
  value: unknown,
  maxLength: number
): unknown[] | null {
  if (!isStrictPlainArray(value)) return null;
  let len: number;
  try {
    const rawLen = value.length;
    if (
      typeof rawLen !== 'number' ||
      Object.is(rawLen, -0) ||
      !Number.isSafeInteger(rawLen) ||
      rawLen < 0 ||
      rawLen > maxLength
    ) {
      return null;
    }
    len = rawLen;
  } catch {
    return null;
  }
  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    try {
      const desc = Object.getOwnPropertyDescriptor(value, String(i));
      if (desc === undefined || isWriteOnlyDescriptor(desc)) {
        return null;
      }
      const entry = Object.hasOwn(desc, 'value')
        ? desc.value
        : desc.get!.call(value);
      appendItem(out, entry);
    } catch {
      return null;
    }
  }
  return out;
}

function safeIsResponse(value: unknown): value is Response {
  if (typeof Response !== 'function') return false;
  try {
    return value instanceof Response;
  } catch {
    return false;
  }
}

function readResponseField(
  res: object,
  key: 'ok' | 'status'
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    if (Object.hasOwn(res, '__proto__')) {
      return { ok: false };
    }
    const ownDesc = Object.getOwnPropertyDescriptor(res, key);
    if (ownDesc !== undefined) {
      if (isWriteOnlyDescriptor(ownDesc)) {
        return { ok: false };
      }
      const value = Object.hasOwn(ownDesc, 'value')
        ? ownDesc.value
        : ownDesc.get!.call(res);
      return { ok: true, value };
    }
    if (!safeIsResponse(res)) {
      return { ok: false };
    }
    return { ok: true, value: res[key] };
  } catch {
    return { ok: false };
  }
}

function isValidHttpStatus(status: unknown): status is number {
  return (
    typeof status === 'number' &&
    !Object.is(status, -0) &&
    Number.isSafeInteger(status) &&
    status >= 100 &&
    status <= 599
  );
}

function isSignalAbortedSafe(signal: AbortSignal): boolean {
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

function abortControllerBestEffort(controller: AbortController): void {
  try {
    if (typeof DOMException === 'function') {
      controller.abort(
        new DOMException('Google Places request timed out', 'TimeoutError')
      );
    } else {
      controller.abort();
    }
  } catch {
    try {
      controller.abort();
    } catch {
      // Ignore abort errors on custom or already-aborted controllers.
    }
  }
}

function hostMatches(host: string, domains: readonly string[]): boolean {
  const h = host.toLowerCase();
  return domains.some((d) => h === d || h.endsWith(`.${d}`));
}

function safeHttpsUrl(raw: unknown, domains: readonly string[]): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > 2048 ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const absolute = raw.startsWith('//') ? `https:${raw}` : raw;
  let url: URL;
  try {
    url = new URL(absolute);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (!hostMatches(url.hostname, domains)) return null;
  const normalized = url.toString();
  return normalized.length <= 2048 ? normalized : null;
}

function cleanName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const bounded = sliceUtf16Safe(raw, MAX_NAME_LENGTH * 8);
  const text = sliceUtf16Safe(
    stripLoneSurrogates(bounded)
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    MAX_NAME_LENGTH
  ).trim();
  return text === '' ? null : text;
}

function positiveInt(raw: unknown): number | null {
  return typeof raw === 'number' &&
    !Object.is(raw, -0) &&
    Number.isSafeInteger(raw) &&
    raw > 0
    ? raw
    : null;
}

function parseDailyCap(raw: string | undefined): number {
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (
    HAS_CONTROL_CHAR_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    !/^\d{1,9}$/.test(trimmed)
  ) {
    return 0;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function parseAttributions(raw: unknown): GooglePhotoAttribution[] {
  if (raw === undefined) return [];
  const dense = readDensePlainArray(raw, MAX_ATTRIBUTIONS_ARRAY_LENGTH);
  if (dense === null) return [];
  const out: GooglePhotoAttribution[] = [];
  const limit = Math.min(dense.length, 4);
  for (let i = 0; i < limit; i += 1) {
    const entry = dense[i];
    if (!isRecord(entry)) continue;
    const displayNameProp = readStrictOwnProperty(entry, 'displayName');
    const uriProp = readStrictOwnProperty(entry, 'uri');
    if (!displayNameProp.ok || !uriProp.ok) continue;
    const name = cleanName(displayNameProp.value);
    if (!name) continue;
    appendItem(out, {
      name,
      url: safeHttpsUrl(uriProp.value, ATTRIBUTION_HOSTS),
    });
  }
  return out;
}

function isSafeNonNegativeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isSafePositiveInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value >= 1
  );
}

function isGoogleBudget(value: unknown): value is GoogleBudget {
  return value === 'cover' || value === 'gallery';
}

interface PickedPhoto {
  readonly name: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly attributions: readonly GooglePhotoAttribution[];
}

type CallOutcome =
  | { readonly kind: 'ok'; readonly body: unknown }
  | { readonly kind: 'skip' }
  | { readonly kind: 'fail' };

export function createGooglePlacesPhotoClient(
  deps: GooglePlacesPhotoClientDeps = {}
) {
  const fetchImpl = deps.fetchImpl ?? createNodeFetch();
  const now = deps.now ?? Date.now;
  const readEnv = (name: string): string | undefined => {
    let envSource: unknown;
    try {
      envSource = deps.env;
    } catch {
      return undefined;
    }
    if (envSource === undefined) {
      try {
        const val = process.env[name];
        return typeof val === 'string' ? val : undefined;
      } catch {
        return undefined;
      }
    }
    if (!isRecord(envSource)) return undefined;
    const prop = readStrictOwnProperty(envSource, name);
    if (!prop.ok || !prop.present || typeof prop.value !== 'string') {
      return undefined;
    }
    return prop.value;
  };

  function readApiKey(): string | null {
    const raw = readEnv(GOOGLE_PLACES_KEY_ENV);
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (
      trimmed === '' ||
      trimmed.length > MAX_API_KEY_LENGTH ||
      HAS_CONTROL_CHAR_RE.test(trimmed) ||
      HAS_LONE_SURROGATE_RE.test(trimmed)
    ) {
      return null;
    }
    return trimmed;
  }

  let breakerOpenUntil = 0;
  let lastValidNowMs: number | null = null;
  let spendDay = '';
  let spentToday = 0;
  let galleryToday = 0;
  const inFlight = new Map<string, Promise<GooglePlacePhotoSet | null>>();

  function readNowMs(): number | null {
    let value: unknown;
    try {
      value = now();
    } catch {
      return null;
    }
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      Math.abs(value) > MAX_VALID_DATE_MS
    ) {
      return null;
    }
    lastValidNowMs = value;
    return value;
  }

  function utcDayFromMs(ms: number): string | null {
    if (!Number.isFinite(ms) || Math.abs(ms) > MAX_VALID_DATE_MS) {
      return null;
    }
    try {
      return new Date(ms).toISOString().slice(0, 10);
    } catch {
      return null;
    }
  }

  function openBreaker(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    const baseMs = readNowMs() ?? lastValidNowMs;
    if (baseMs === null) return;
    const nextUntil = baseMs + ms;
    if (Number.isFinite(nextUntil)) {
      breakerOpenUntil = Math.max(breakerOpenUntil, nextUntil);
    }
  }

  function rollDay(nowMs: number | null = readNowMs()): string | null {
    const day = nowMs === null ? null : utcDayFromMs(nowMs);
    if (day === null) return null;
    if (day !== spendDay) {
      spendDay = day;
      spentToday = 0;
      galleryToday = 0;
    }
    return day;
  }

  const galleryCap = (cap: number): number =>
    Math.floor(cap * GALLERY_CAP_SHARE);

  /** Whether `calls` more Google calls fit in today's cap (and, for the gallery, its share). */
  function fits(
    calls: number,
    cap: number,
    budget: GoogleBudget,
    nowMs: number | null = readNowMs()
  ): boolean {
    if (
      !isSafePositiveInt(calls) ||
      !isSafePositiveInt(cap) ||
      !isGoogleBudget(budget)
    ) {
      return false;
    }
    if (rollDay(nowMs) === null) return false;
    if (spentToday + calls > cap) return false;
    return budget !== 'gallery' || galleryToday + calls <= galleryCap(cap);
  }

  /** Counts `calls` Google calls against today's cap; null when they do not fit, else the day counted. */
  function reserve(
    calls: number,
    cap: number,
    budget: GoogleBudget,
    nowMs: number | null = readNowMs()
  ): string | null {
    if (!fits(calls, cap, budget, nowMs)) return null;
    spentToday += calls;
    if (budget === 'gallery') galleryToday += calls;
    return spendDay;
  }

  /**
   * Gives back reserved calls that never went out (fewer photos than asked for, a deadline or the
   * breaker cutting the photo calls). A reservation of a day that has since rolled is not refunded:
   * its counters are already gone.
   */
  function refund(day: string, calls: number, budget: GoogleBudget): void {
    if (
      typeof day !== 'string' ||
      day === '' ||
      !isSafePositiveInt(calls) ||
      !isGoogleBudget(budget)
    ) {
      return;
    }
    const currentDay = rollDay();
    const effectiveDay = currentDay ?? spendDay;
    if (day !== effectiveDay) return;
    spentToday = Math.max(0, spentToday - calls);
    if (budget === 'gallery') galleryToday = Math.max(0, galleryToday - calls);
  }

  async function call(
    url: string,
    key: string,
    fieldMask: string | null,
    timeoutMs: number
  ): Promise<CallOutcome> {
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0
    ) {
      return { kind: 'fail' };
    }
    const boundedTimeoutMs = Math.min(
      2_147_483_647,
      Math.max(1, Math.floor(timeoutMs))
    );
    const controller = new AbortController();
    let timedOut = false;
    let resolveTimeout!: (value: typeof FETCH_TIMED_OUT) => void;
    const timeoutPromise = new Promise<typeof FETCH_TIMED_OUT>((resolve) => {
      resolveTimeout = resolve;
    });

    let timerId: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timerId = null;
      timedOut = true;
      abortControllerBestEffort(controller);
      queueMicrotask(() => {
        resolveTimeout(FETCH_TIMED_OUT);
      });
    }, boundedTimeoutMs);

    let fetchHandled = false;
    try {
      let fetchPromise: Promise<Response>;
      try {
        fetchPromise = Promise.resolve(
          fetchImpl(url, {
            method: 'GET',
            headers: {
              'X-Goog-Api-Key': key,
              ...(fieldMask ? { 'X-Goog-FieldMask': fieldMask } : {}),
            },
            redirect: 'error',
            signal: controller.signal,
          })
        );
      } catch (err) {
        if (!isResponseTooLargeError(err)) {
          openBreaker(BREAKER_OUTAGE_MS);
        }
        return { kind: 'fail' };
      }

      fetchPromise.then((lateRes) => {
        if (
          !fetchHandled &&
          timedOut &&
          lateRes !== null &&
          typeof lateRes === 'object' &&
          !safeIsArray(lateRes)
        ) {
          cancelUnreadResponseBody(lateRes as Response);
        }
      }, noop);

      let raced: Response | typeof FETCH_TIMED_OUT;
      try {
        raced = await Promise.race([fetchPromise, timeoutPromise]);
      } catch (err) {
        fetchHandled = true;
        if (!isResponseTooLargeError(err)) {
          openBreaker(BREAKER_OUTAGE_MS);
        }
        return { kind: 'fail' };
      }

      if (raced === FETCH_TIMED_OUT) {
        openBreaker(BREAKER_OUTAGE_MS);
        return { kind: 'fail' };
      }
      fetchHandled = true;

      if (raced === null || typeof raced !== 'object' || safeIsArray(raced)) {
        openBreaker(BREAKER_OUTAGE_MS);
        return { kind: 'fail' };
      }
      const response = raced as Response;

      const okField = readResponseField(response, 'ok');
      const statusField = readResponseField(response, 'status');
      if (
        !okField.ok ||
        !statusField.ok ||
        typeof okField.value !== 'boolean' ||
        !isValidHttpStatus(statusField.value)
      ) {
        cancelUnreadResponseBody(response);
        openBreaker(BREAKER_OUTAGE_MS);
        return { kind: 'fail' };
      }

      const status = statusField.value;
      const expectedOk = status >= 200 && status <= 299;
      if (okField.value !== expectedOk) {
        cancelUnreadResponseBody(response);
        openBreaker(BREAKER_OUTAGE_MS);
        return { kind: 'fail' };
      }

      if (status < 200 || (status >= 300 && status < 400)) {
        cancelUnreadResponseBody(response);
        openBreaker(BREAKER_OUTAGE_MS);
        return { kind: 'fail' };
      }

      if (status === 204) {
        cancelUnreadResponseBody(response);
        return { kind: 'fail' };
      }

      if (status === 205) {
        cancelUnreadResponseBody(response);
        openBreaker(BREAKER_OUTAGE_MS);
        return { kind: 'fail' };
      }

      if (okField.value === true) {
        if (timedOut || isSignalAbortedSafe(controller.signal)) {
          cancelUnreadResponseBody(response);
          openBreaker(BREAKER_OUTAGE_MS);
          return { kind: 'fail' };
        }
        const bodyRead = await readBoundedJsonResponse(
          response,
          MAX_PLACES_JSON_BYTES,
          controller.signal
        );
        if (!bodyRead.ok) {
          if (bodyRead.aborted || bodyRead.reason === 'stream_error') {
            openBreaker(BREAKER_OUTAGE_MS);
          }
          return { kind: 'fail' };
        }
        return { kind: 'ok', body: bodyRead.value };
      }

      if (status === 404) {
        cancelUnreadResponseBody(response);
        return { kind: 'skip' };
      }

      let errorStatus = '';
      const errRead = await readBoundedJsonResponse(
        response,
        MAX_PLACES_JSON_BYTES,
        controller.signal
      );
      if (errRead.ok && isRecord(errRead.value)) {
        const errorProp = readStrictOwnProperty(errRead.value, 'error');
        if (errorProp.ok && errorProp.present && isRecord(errorProp.value)) {
          const errStatusProp = readStrictOwnProperty(
            errorProp.value,
            'status'
          );
          if (
            errStatusProp.ok &&
            errStatusProp.present &&
            typeof errStatusProp.value === 'string'
          ) {
            errorStatus = errStatusProp.value;
          }
        }
      }

      if (status === 429 || errorStatus === 'RESOURCE_EXHAUSTED') {
        openBreaker(BREAKER_QUOTA_MS);
      } else if (status === 401 || status === 403) {
        openBreaker(BREAKER_REFUSED_MS);
      } else if (
        status >= 500 ||
        (!errRead.ok && (errRead.aborted || errRead.reason === 'stream_error'))
      ) {
        openBreaker(BREAKER_OUTAGE_MS);
      }
      return { kind: 'fail' };
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    }
  }

  async function load(
    placeId: string,
    skip: number,
    count: number,
    timeoutMs: number,
    budget: GoogleBudget
  ): Promise<GooglePlacePhotoSet | null> {
    const key = readApiKey();
    const cap = parseDailyCap(readEnv(GOOGLE_PLACES_DAILY_CAP_ENV));
    if (!key || cap <= 0) return null;
    const startMs = readNowMs();
    if (startMs === null || startMs < breakerOpenUntil) return null;
    // The details call plus one photo call per photo: reserved together, so a set is never cut short
    // by the cap half way. Calls that turn out not to be needed are refunded below.
    const reservedDay = reserve(1 + count, cap, budget, startMs);
    if (!reservedDay) return null;

    let unissuedCalls = 1 + count;
    const releaseUnused = (calls: number): void => {
      if (calls <= 0) return;
      const toRefund = Math.min(unissuedCalls, calls);
      if (toRefund <= 0) return;
      unissuedCalls -= toRefund;
      refund(reservedDay, toRefund, budget);
    };

    try {
      // One deadline for the whole load: the photo calls get what the details call left.
      const deadlineAt = startMs + timeoutMs;
      if (!Number.isFinite(deadlineAt)) {
        return null;
      }
      const remaining = (): number => {
        const currentMs = readNowMs();
        if (currentMs === null) return 0;
        return deadlineAt - currentMs;
      };

      const initialRemaining = remaining();
      if (!Number.isFinite(initialRemaining) || initialRemaining <= 0) {
        return null;
      }

      unissuedCalls -= 1;
      const details = await call(
        `${PLACES_BASE}/places/${encodeURIComponent(placeId)}`,
        key,
        'photos,googleMapsUri',
        initialRemaining
      );
      if (details.kind !== 'ok' || !isRecord(details.body)) {
        return null;
      }
      const mapsUriProp = readStrictOwnProperty(details.body, 'googleMapsUri');
      const photosProp = readStrictOwnProperty(details.body, 'photos');
      if (!mapsUriProp.ok || !photosProp.ok) {
        return null;
      }
      const rawPhotos =
        photosProp.present && photosProp.value !== undefined
          ? readDensePlainArray(photosProp.value, MAX_PHOTOS_ARRAY_LENGTH)
          : [];
      if (rawPhotos === null) {
        return null;
      }

      const candidates: PickedPhoto[] = [];
      for (let i = 0; i < rawPhotos.length; i += 1) {
        const p = rawPhotos[i];
        if (!isRecord(p)) continue;
        const nameProp = readStrictOwnProperty(p, 'name');
        const widthProp = readStrictOwnProperty(p, 'widthPx');
        const heightProp = readStrictOwnProperty(p, 'heightPx');
        const attrProp = readStrictOwnProperty(p, 'authorAttributions');
        if (!nameProp.ok || !widthProp.ok || !heightProp.ok || !attrProp.ok) {
          continue;
        }
        if (
          typeof nameProp.value !== 'string' ||
          !PHOTO_NAME_RE.test(nameProp.value)
        ) {
          continue;
        }
        appendItem(candidates, {
          name: nameProp.value,
          width: positiveInt(widthProp.value),
          height: positiveInt(heightProp.value),
          attributions: parseAttributions(attrProp.value),
        });
      }

      const picked = candidates.slice(skip, skip + count);
      releaseUnused(count - picked.length);
      if (picked.length === 0) return null;

      const mapsUri = safeHttpsUrl(mapsUriProp.value, ATTRIBUTION_HOSTS);

      const photos = await Promise.all(
        picked.map(async (p): Promise<GooglePlacePhoto | null> => {
          const photoNowMs = readNowMs();
          const photoRemaining =
            photoNowMs === null ? 0 : deadlineAt - photoNowMs;
          if (
            photoNowMs === null ||
            photoNowMs < breakerOpenUntil ||
            !Number.isFinite(photoRemaining) ||
            photoRemaining <= 0
          ) {
            releaseUnused(1);
            return null;
          }
          unissuedCalls -= 1;
          const media = await call(
            `${PLACES_BASE}/${p.name}/media?maxHeightPx=900&maxWidthPx=1200&skipHttpRedirect=true`,
            key,
            null,
            photoRemaining
          );
          if (media.kind !== 'ok' || !isRecord(media.body)) return null;
          const photoUriProp = readStrictOwnProperty(media.body, 'photoUri');
          if (!photoUriProp.ok) return null;
          const uri = safeHttpsUrl(photoUriProp.value, PHOTO_HOSTS);
          if (!uri) return null;
          return {
            uri,
            width: p.width,
            height: p.height,
            attributions: p.attributions,
          };
        })
      );
      const shown = photos.filter((p): p is GooglePlacePhoto => p !== null);
      if (shown.length === 0) return null;
      return {
        mapsUri,
        photos: shown,
      };
    } finally {
      if (unissuedCalls > 0) {
        releaseUnused(unissuedCalls);
      }
    }
  }

  /**
   * Cheap "could a call go out right now": the key and the cap are set, the breaker is closed and
   * today's cap (for the gallery, its share) holds a whole cover (two calls) or gallery open (five).
   * The page uses it to skip the place id read and to hide the gallery button while the bridge is
   * off, so a stop never shows a button that would open empty.
   */
  function available(budget: GoogleBudget = 'cover'): boolean {
    if (!isGoogleBudget(budget)) return false;
    const key = readApiKey();
    const cap = parseDailyCap(readEnv(GOOGLE_PLACES_DAILY_CAP_ENV));
    const nowMs = readNowMs();
    if (!key || cap <= 0 || nowMs === null || nowMs < breakerOpenUntil) {
      return false;
    }
    return fits(
      budget === 'gallery' ? GALLERY_CALLS_PER_OPEN : 2,
      cap,
      budget,
      nowMs
    );
  }

  /**
   * The photos of one place, or null for every reason there is none: no key, no cap, the cap used up,
   * the breaker open, an unknown place id, a Google error or a timeout. Never throws.
   */
  function fetchPlacePhotos(
    googlePlaceId: unknown,
    options: GooglePlacesPhotoOptions = {}
  ): Promise<GooglePlacePhotoSet | null> {
    const placeId = sanitizeGooglePlaceId(googlePlaceId);
    if (!placeId) return Promise.resolve(null);

    let skip = 0;
    let count = 1;
    let timeoutMs = 3_000;
    let budget: GoogleBudget = 'cover';

    if (options !== undefined) {
      if (!isRecord(options)) return Promise.resolve(null);
      const skipProp = readStrictOwnProperty(options, 'skip');
      const countProp = readStrictOwnProperty(options, 'count');
      const timeoutProp = readStrictOwnProperty(options, 'timeoutMs');
      const budgetProp = readStrictOwnProperty(options, 'budget');
      if (!skipProp.ok || !countProp.ok || !timeoutProp.ok || !budgetProp.ok) {
        return Promise.resolve(null);
      }

      if (skipProp.present && skipProp.value !== undefined) {
        if (!isSafeNonNegativeInt(skipProp.value)) return Promise.resolve(null);
        skip = Math.min(MAX_PHOTOS - 1, skipProp.value);
      }
      if (countProp.present && countProp.value !== undefined) {
        if (!isSafePositiveInt(countProp.value)) return Promise.resolve(null);
        count = Math.min(MAX_PHOTOS, countProp.value);
      }
      if (timeoutProp.present && timeoutProp.value !== undefined) {
        if (!isSafePositiveInt(timeoutProp.value)) return Promise.resolve(null);
        timeoutMs = Math.min(10_000, Math.max(500, timeoutProp.value));
      }
      if (budgetProp.present && budgetProp.value !== undefined) {
        if (!isGoogleBudget(budgetProp.value)) return Promise.resolve(null);
        budget = budgetProp.value;
      }
    }

    const coalesceKey = `${placeId}|${skip}|${count}|${budget}`;
    const running = inFlight.get(coalesceKey);
    if (running) return running;
    const promise = load(placeId, skip, count, timeoutMs, budget)
      .catch(() => null)
      .finally(() => {
        inFlight.delete(coalesceKey);
      });
    inFlight.set(coalesceKey, promise);
    return promise;
  }

  return {
    fetchPlacePhotos,
    available,
    /** For tests and diagnostics: today's reserved calls and whether the breaker is open. */
    state: () => {
      const nowMs = readNowMs();
      const day = nowMs === null ? null : utcDayFromMs(nowMs);
      return {
        spentToday: day !== null && day === spendDay ? spentToday : 0,
        galleryToday: day !== null && day === spendDay ? galleryToday : 0,
        breakerOpen:
          nowMs === null ? breakerOpenUntil > 0 : nowMs < breakerOpenUntil,
      };
    },
  };
}

/** The instance-wide client the page and the gallery route share (one cap, one breaker). */
export const googlePlacesPhotos = createGooglePlacesPhotoClient();
